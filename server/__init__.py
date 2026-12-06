"""Point of Sale uses the existing signed WebOS Files and team commands."""
import base64
import http.client
import json
import os
from pathlib import Path
import re
from uuid import UUID

from webos_storage.policy import Denied, exact, parts
from webos_storage.team_projects import TEAM_CATALOG_FIELDS, TEAM_FIELDS, dispatch_project


MAX_PROJECT_BYTES = 32 * 1024 * 1024
PROJECT_FIELDS = {
    'project-list': ('after',),
    'project-open': ('project', 'expectedRevision'),
    'project-save': ('project', 'title', 'expectedRevision', 'data'),
}
CHECKOUT_FIELDS = {
    'self-checkout-status': ('project',),
    'self-checkout-enable': ('project',),
    'self-checkout-pay': ('project', 'checkout', 'items', 'token'),
    'self-checkout-quote': ('project', 'items'),
    'self-checkout-recover': ('project', 'checkout'),
    'self-checkout-request-removal': ('project', 'removal', 'product', 'items'),
    'self-checkout-approve-removal': ('project', 'removal'),
    'self-checkout-cancel-removal': ('project', 'removal'),
    'self-checkout-promotion': ('project', 'product'),
}
ATTEND_ACTIONS = {
    'self-checkout-request-removal': 'request',
    'self-checkout-approve-removal': 'approve',
    'self-checkout-cancel-removal': 'cancel',
    'self-checkout-promotion': 'promotion',
}


def identifier(value):
    try:
        if isinstance(value, str) and str(UUID(value)) == value:
            return value
    except ValueError:
        pass
    raise Denied('Expected an immutable project or business ID')


def project_revision(project, value):
    if not isinstance(value, str) or not re.fullmatch(re.escape(project) + r'\.[1-9][0-9]{0,18}', value):
        raise Denied('Expected the accepted project revision')


def receipt(row):
    item, title, revision, digest, size = row[:5]
    return {'id':str(item), 'title':title, 'acceptedRevision':revision, 'sha256':digest, 'bytes':size}


def notify(store, principal):
    if store.on_project_activity:
        store.on_project_activity(principal)


def project_request(store, principal, request):
    operation = request['operation']
    exact(request, ('resource', 'operation', *PROJECT_FIELDS[operation]))
    if operation == 'project-list':
        after = request['after']
        with store.tree(principal) as db:
            rows = db.execute('SELECT * FROM webos_pos.list_projects(%s)',
                              (None if after is None else identifier(after),)).fetchall()
        return {'projects':[receipt(row) for row in rows[:64]], 'next':str(rows[63][0]) if len(rows)>64 else None}
    project = identifier(request['project'])
    expected = request['expectedRevision']
    if expected is not None:
        project_revision(project, expected)
    if operation == 'project-open':
        with store.tree(principal) as db:
            row = db.execute('SELECT * FROM webos_pos.open_project(%s,%s)', (project,expected)).fetchone()
        return {**receipt(row), 'data':base64.b64encode(row[5]).decode('ascii')}

    title, encoded = request['title'], request['data']
    if not isinstance(title,str) or title != title.strip() or not 1 <= len(title) <= 120:
        raise Denied('Expected a register name')
    if not isinstance(encoded,str) or not 0 < len(encoded) <= 4*((MAX_PROJECT_BYTES+2)//3):
        raise Denied('Expected a bounded register')
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError:
        raise Denied('Invalid register encoding') from None
    with store.mutation(principal) as db:
        row = db.execute('SELECT * FROM webos_pos.save_project(%s,%s,%s,%s)',(project,title,expected,data)).fetchone()
    notify(store,principal)
    return receipt(row)


def test_processor_configuration():
    port = os.environ.get('WEBOS_POS_TEST_PROCESSOR_PORT', '')
    credential = os.environ.get('WEBOS_POS_TEST_PROCESSOR_CREDENTIAL', '')
    if not re.fullmatch(r'[0-9]{1,5}', port) or not 1024 <= int(port) <= 65535 or not credential:
        return None
    try:
        secret = Path(credential).read_text(encoding='ascii').strip()
    except (OSError, ValueError):
        return None
    if not re.fullmatch(r'[A-Za-z0-9_-]{32,128}', secret):
        return None
    return int(port), secret


def capture_test_payment(config, attempt):
    port, secret = config
    body = json.dumps({k: attempt[k] for k in ('id', 'cents', 'currency', 'token')}).encode('ascii')
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=4)
    try:
        connection.request('POST', '/test/captures', body, {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + secret,
            'Idempotency-Key': attempt['id'],
        })
        response = connection.getresponse()
        if response.status != 200:
            return None
        raw = response.read(4097)
        if len(raw) > 4096:
            return None
        result = json.loads(raw)
        if (not isinstance(result, dict) or set(result) != {'id', 'state', 'cents', 'currency', 'reference'}
            or type(result['cents']) is not int
            or (result['id'], result['currency'], result['cents']) != (attempt['id'], attempt['currency'], attempt['cents'])
            or result['state'] not in ('declined', 'captured')
            or not isinstance(result['reference'], str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', result['reference'])):
            return None
        return result
    except (OSError, http.client.HTTPException, ValueError):
        return None
    finally:
        connection.close()


def checkout_items(items):
    if (not isinstance(items, dict) or not 1 <= len(items) <= 80
        or any(not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', key)
               or type(qty) is not int or not 1 <= qty <= 999 for key, qty in items.items())):
        raise Denied('Expected whole catalog units')
    return json.dumps(items)


def self_checkout(store, principal, request):
    operation = request['operation']
    fields = CHECKOUT_FIELDS[operation]
    if operation == 'self-checkout-pay' and 'cents' in request:
        fields += ('cents',)
    exact(request, ('resource', 'operation', *fields))
    project = identifier(request['project'])
    config = test_processor_configuration()
    if config is None:
        return {'issue': 'The test card processor is unavailable.'}
    if operation in ('self-checkout-status', 'self-checkout-enable'):
        with store.tree(principal) as db:
            state, = db.execute('SELECT webos_pos.checkout_panel(%s,%s)',
                                (project, operation == 'self-checkout-enable')).fetchone()
        return state
    if operation in ATTEND_ACTIONS:
        action = ATTEND_ACTIONS[operation]
        removal = identifier(request['removal']) if 'removal' in request else None
        product = request.get('product')
        if (product is not None and
            (not isinstance(product, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', product))):
            raise Denied('Expected a catalog item or saved promotion')
        if action == 'request' and product is None:
            raise Denied('Choose a scanned item')
        items = checkout_items(request['items']) if action == 'request' else None
        with store.tree(principal) as db:
            state, = db.execute('SELECT webos_pos.checkout_attend(%s,%s,%s,%s,%s::jsonb)',
                                (project, action, removal, product, items)).fetchone()
        return state
    if operation == 'self-checkout-quote':
        with store.tree(principal) as db:
            state, = db.execute('SELECT webos_pos.card_checkout_prepare(%s,NULL,%s::jsonb,%s,0)',
                                (project, checkout_items(request['items']), 'tok_test_approve')).fetchone()
        return state
    checkout = identifier(request['checkout'])
    items, token = request.get('items'), request.get('token')
    cents = request.get('cents')
    if operation == 'self-checkout-pay':
        if token not in ('tok_test_approve', 'tok_test_decline'):
            raise Denied('Choose a test payment method')
        if 'cents' in request and (type(cents) is not int or not 1 <= cents <= 100000000):
            raise Denied('Confirm the quoted amount before paying')
        items = checkout_items(items)
    with store.tree(principal) as db:
        attempt, = db.execute('SELECT webos_pos.card_checkout_prepare(%s,%s,%s::jsonb,%s,%s)',
                              (project, checkout, items, token, cents)).fetchone()
    if 'issue' in attempt:
        return attempt
    if attempt['state'] != 'pending':
        if attempt['state'] == 'captured':
            notify(store, principal)
        return {k:v for k,v in attempt.items() if k not in ('currency', 'token')}
    outcome = capture_test_payment(config, attempt)
    if outcome is None:
        return {'id': checkout, 'state': 'pending', 'issue': 'Payment outcome pending. Recover this same checkout.'}
    with store.mutation(principal) as db:
        accepted, = db.execute('SELECT webos_pos.card_checkout_finish(%s,%s,%s::jsonb)',
                               (project, checkout, json.dumps(outcome))).fetchone()
    if accepted['state'] == 'captured':
        notify(store, principal)
    return accepted


def dispatch(store, principal, request):
    if principal.kind != 'registered' or request.get('resource') != 'point-of-sale':
        raise Denied('Sign in for managed till posting')
    operation = request.get('operation')
    if not isinstance(operation,str):
        raise Denied('Unknown Point of Sale command')
    if operation in PROJECT_FIELDS:
        return project_request(store,principal,request)
    if operation in CHECKOUT_FIELDS:
        return self_checkout(store,principal,request)
    if operation == 'shelf-availability':
        exact(request, ('resource', 'operation', 'project'))
        with store.tree(principal) as db:
            return db.execute('SELECT webos_pos.shelf_availability(%s)',
                              (identifier(request['project']),)).fetchone()[0]
    if operation == 'till-review-cc':
        exact(request, ('resource','operation','project','revision','reference','principal'))
        project = identifier(request['project'])
        project_revision(project,request['revision'])
        reference, amount = request['reference'], request['principal']
        if (not isinstance(reference,str) or not re.fullmatch(r'transfer:[a-f0-9]{64}',reference)
            or not isinstance(amount,str) or not re.fullmatch(r'[1-9][0-9]{0,18}',amount)):
            raise Denied('Enter the transfer reference and agreed whole CC amount')
        with store.tree(principal) as db:
            result, = db.execute('SELECT webos_pos.review_cc(%s,%s,%s,%s)',
                                 (project,request['revision'],reference,amount)).fetchone()
        return result
    if operation in TEAM_FIELDS or operation in TEAM_CATALOG_FIELDS:
        result = dispatch_project(store,principal,request,app='point-of-sale',catalog_projects=True)
        if operation == 'team-app-submit':
            notify(store,principal)
        return result
    source_field = 'project' if 'project' in request else 'path'
    destination_field = 'destinationProject' if 'destinationProject' in request else 'destination'
    fields = ('resource', 'operation', 'business', source_field)
    if operation == 'till-connect':
        fields += ('revision', destination_field, 'destinationRevision', 'destinationBook', 'accounts', 'products')
    elif operation != 'till-status':
        raise Denied('Unknown Point of Sale command')
    exact(request, fields)
    business = identifier(request['business'])
    source = list(parts(request['path'])) if source_field == 'path' else None
    source_item = identifier(request['project']) if source is None else None
    if operation == 'till-status':
        with store.tree(principal) as db:
            if source_item is None:
                status, = db.execute('SELECT webos_pos.till_status(%s,%s)', (business,source)).fetchone()
            else:
                status, = db.execute('SELECT webos_pos.catalog_till_status(%s,%s)', (business,source_item)).fetchone()
        return {'status': status}
    if any(not isinstance(request[key], str) or not 1 <= len(request[key]) <= 128
           for key in ('revision', 'destinationRevision', 'destinationBook')):
        raise Denied('Expected both accepted revisions and an Accounting book')
    accounts, products = request['accounts'], request['products']
    if (not isinstance(accounts, dict) or not {'cash','sales'} <= accounts.keys()
        or not accounts.keys() <= {'cash','card','other','credit','sales','tax','tips'}
        or not isinstance(products, dict) or len(products)>4000
        or any(not isinstance(value, str) or not 1 <= len(value) <= 128 for value in (*accounts.values(), *products.values()))):
        raise Denied('Expected Accounting accounts and inventory SKUs')
    destination = list(parts(request['destination'])) if destination_field == 'destination' else None
    destination_item = identifier(request['destinationProject']) if destination is None else None
    if source_item is not None:
        project_revision(source_item, request['revision'])
    if destination_item is not None:
        project_revision(destination_item, request['destinationRevision'])
    with store.tree(principal) as db:
        settings = (request['destinationBook'],json.dumps(accounts),json.dumps(products))
        if source_item is None and destination_item is None:
            route, = db.execute('SELECT webos_pos.connect_till(%s,%s,%s,%s,%s,%s,%s,%s)', (
                business,source,request['revision'],destination,request['destinationRevision'],*settings,
            )).fetchone()
        else:
            route, = db.execute('SELECT webos_pos.connect_catalog_till(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)', (
                business,source,source_item,request['revision'],destination,destination_item,
                request['destinationRevision'],*settings,
            )).fetchone()
    return {'route': str(route)}
