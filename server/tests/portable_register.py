"""Qualify legacy and canonical register documents from synthetic story fixtures."""
from base64 import b64decode, b64encode
from copy import deepcopy
import json
from pathlib import Path
import re
import sys

import psycopg
from psycopg.types.json import Jsonb


def verify(database, fixtures):
    if not database.startswith('webos_qa_'):
        raise ValueError('Expected a disposable WebOS database')
    with psycopg.connect(dbname=database) as db:
        def normalize(doc):
            return db.execute('SELECT webos_pos.canonical_register(%s)', (Jsonb(doc),)).fetchone()[0]

        def rejected(doc):
            try:
                with db.transaction():
                    normalize(doc)
            except psycopg.Error as error:
                assert error.sqlstate == '22023', str(error)
            else:
                raise AssertionError('Invalid document was accepted')

        copies, originals = {}, 0
        for fixture in fixtures:
            original = json.loads(fixture.read_bytes())
            copies[fixture.name] = original
            accepted = normalize(original)
            assert accepted['backup'] == original['backup'] and accepted['layout'] == 'generated'
            assert normalize(accepted) == accepted
            keep = {a['path'] for a in original['assets'] if not re.fullmatch(
                r'pos-data/(?:sales|drawer|stock|stocktake)-[0-9]{4}-[0-9]{2}\.json', a['path'])}
            assert set(accepted['files']) == keep
            assert all(accepted['files'][path] == original['files'][path] for path in keep)
            originals += len(keep)

        primary = copies['Shop - Reference.posregister']
        second = copies['Till B - Reference.posregister']
        combined = deepcopy(primary)
        combined['shops'] = [{'shop': second['shop'], 'document': {k:v for k,v in second.items()
                              if k in ('backup','entries','assets','files')}}]
        accepted = normalize(combined)
        assert accepted['shops'][0]['document']['backup'] == second['backup']
        assert normalize(accepted) == accepted
        bad = deepcopy(combined)
        bad['shops'][0]['shop']['id'] = primary['shop']['id']
        rejected(bad)

        bad = deepcopy(primary)
        path = next(path for path in bad['files'] if '/sales-' in path)
        rows = json.loads(b64decode(bad['files'][path]))
        rows[0]['total'] += 0.01
        raw = json.dumps(rows).encode()
        bad['files'][path] = b64encode(raw).decode()
        next(ref for ref in bad['assets'] if ref['path']==path)['size'] = len(raw)
        rejected(bad)

        bad = deepcopy(primary)
        entry = next(entry for entry in bad['entries'] if entry[0]=='pos:settings:v1')
        settings = json.loads(entry[1])
        settings['nextReceipt'] += 1
        entry[1] = json.dumps(settings)
        rejected(bad)

        bad = deepcopy(accepted)
        bad['files']['pos-data/product-images/unreferenced.jpg'] = b64encode(b'fixture').decode()
        rejected(bad)
        bad = deepcopy(primary)
        bad['app'] = 'inventory'
        rejected(bad)
        db.rollback()
        return {'legacyFixtures': len(fixtures), 'twoShops': True, 'canonicalIsIdempotent': True,
                'originalAttachmentsPreserved': originals, 'rejected': ['duplicate shop', 'divergent month',
                'divergent settings', 'unreferenced attachment', 'wrong app']}


if __name__ == '__main__':
    print(json.dumps(verify(sys.argv[1], sorted(Path(sys.argv[2]).glob('*.posregister'))), indent=2))
