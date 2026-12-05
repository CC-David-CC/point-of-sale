"""Point of Sale uses the existing signed WebOS Files and team commands."""
import base64
import json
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


def dispatch(store, principal, request):
    if principal.kind != 'registered' or request.get('resource') != 'point-of-sale':
        raise Denied('Sign in for managed till posting')
    operation = request.get('operation')
    if not isinstance(operation,str):
        raise Denied('Unknown Point of Sale command')
    if operation in PROJECT_FIELDS:
        return project_request(store,principal,request)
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
