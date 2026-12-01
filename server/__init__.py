"""Point of Sale uses the existing signed WebOS Files and team commands."""
import json
from uuid import UUID

from webos_storage.policy import Denied, exact, parts
from webos_storage.team_projects import TEAM_FIELDS, dispatch_project


def dispatch(store, principal, request):
    if principal.kind != 'registered':
        raise Denied('Sign in for managed till posting')
    operation = request.get('operation')
    if isinstance(operation, str) and operation in TEAM_FIELDS:
        return dispatch_project(store, principal, request, app='point-of-sale')
    fields = ('resource', 'operation', 'business', 'path')
    if operation == 'till-connect':
        fields += ('revision', 'destination', 'destinationRevision', 'destinationBook', 'accounts', 'products')
    elif operation != 'till-status':
        raise Denied('Unknown Point of Sale command')
    exact(request, fields)
    business = request['business']
    try:
        if not isinstance(business, str) or str(UUID(business)) != business:
            raise ValueError
    except ValueError as error:
        raise Denied('Expected a business ID') from error
    source = list(parts(request['path']))
    if operation == 'till-status':
        with store.tree(principal) as db:
            status, = db.execute('SELECT webos_pos.till_status(%s,%s)', (business, source)).fetchone()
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
    destination = list(parts(request['destination']))
    with store.tree(principal) as db:
        route, = db.execute('SELECT webos_pos.connect_till(%s,%s,%s,%s,%s,%s,%s,%s)', (
            business, source, request['revision'], destination, request['destinationRevision'],
            request['destinationBook'], json.dumps(accounts), json.dumps(products),
        )).fetchone()
    return {'route': str(route)}
