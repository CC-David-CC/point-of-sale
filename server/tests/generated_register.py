"""Save and reopen synthetic registers under the actual PostgreSQL Files role."""
from contextlib import contextmanager
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import secrets
import sys
import time
from uuid import uuid4

import psycopg


def verify(database, fixtures):
    if not database.startswith('webos_qa_'):
        raise ValueError('Expected a disposable WebOS database')
    with psycopg.connect(dbname=database) as db:
        sql = db.execute
        tree, admission = sql('SELECT t.epoch::text,a.epoch::text FROM webos_files.tree_authority t '
                             'CROSS JOIN webos_files.admission_authority a').fetchone()

        def account(enrolled):
            owner, sid = 'user:'+str(uuid4()), str(uuid4())
            x, y = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
            sql('INSERT INTO webos_identity.account(subject,username,password_hash,created) VALUES(%s,%s,%s,1)',
                (owner,'qapos'+uuid4().hex[:12],'unusable'))
            sql('INSERT INTO webos_identity.registered_session VALUES(%s,%s,%s,0,%s,%s,%s)',
                (secrets.token_urlsafe(32),sid,owner,int(time.time())+300,x,y))
            if enrolled:
                sql("INSERT INTO webos_files.app_preview VALUES('point-of-sale',%s)",(owner,))
            return owner,sid,x,y,tree,admission

        @contextmanager
        def signed(actor):
            with db.transaction():
                sql('SET LOCAL ROLE webos_live_files')
                assert sql('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user').fetchone()==(False,False)
                names = ('subject','session','key_x','key_y','tree_epoch','admission_epoch')
                for key,value in zip(names,actor,strict=True):
                    sql('SELECT set_config(%s,%s,true)',('webos_files.'+key,value))
                if sql('SELECT webos_files.open_home()').fetchone()==('pending',):
                    sql("SELECT webos_files.finish_tree_home(ARRAY['Documents'])")
                yield
                sql('RESET ROLE')

        name = ['Register.posregister']
        def save(body, previous=None, path=name):
            token = f'{previous[0]}.{previous[1]}' if previous else None
            return sql('SELECT * FROM webos_files.accept_transfer(%s,%s,%s,%s,%s)',
                       (path,previous[2] if previous else None,body,sha256(body).hexdigest(),token)).fetchone()

        def read(row, path=name):
            return sql('SELECT webos_files.open_generated(%s,%s,%s)',(path,*row[:2])).fetchone()[0]

        def refused(state, operation):
            try:
                with db.transaction():
                    operation()
            except psycopg.Error as error:
                assert error.sqlstate == state, str(error)
            else:
                raise AssertionError('Invalid Files operation was accepted')

        fixture = fixtures/'Shop - Reference.posregister'
        original = fixture.read_bytes()
        owner, second, ordinary = account(True),account(True),account(False)
        with signed(owner):
            first = save(original)
            first_bytes = read(first)
            assert first[1:] == (1,sha256(first_bytes).hexdigest(),len(first_bytes),True,False)
            canon = json.loads(first_bytes)
            assert canon['backup']==json.loads(original)['backup'] and canon['layout']=='generated'
            assert save(first_bytes,first)==first
            candidate = deepcopy(canon)
            candidate['backup']['products'][0]['price'] = 12.51
            second_body = json.dumps(candidate).encode()
            later = save(second_body,first)
            later_bytes = read(later)
            assert later[0]==first[0] and later[1]==2 and later[2]!=first[2]
            assert json.loads(later_bytes)==candidate
            refused('WF409',lambda:save(second_body,first))
            broken = deepcopy(candidate)
            broken['backup']['products'][0]['price'] = 12.511
            refused('22023',lambda:save(json.dumps(broken).encode(),later))
            for field, value in [('number',1001),('date','2026-11-29'),('refundOf','unrelated')]:
                broken = deepcopy(candidate)
                earliest_refund = next(r for month in broken['backup']['sales'].values() for r in month if r['number']==1002)
                earliest_refund[field] = value
                refused('22023',lambda:save(json.dumps(broken).encode(),later))
            broken = deepcopy(candidate)
            posted = next(r for month in broken['backup']['sales'].values() for r in month if r['number']==1001)
            posted['payments'][0]['amount'] -= 0.01
            refused('22023',lambda:save(json.dumps(broken).encode(),later))
            broken = deepcopy(candidate)
            posted = next(r for month in broken['backup']['sales'].values() for r in month if r['number']==1001)
            posted['lines'][0]['refundedQty'] = 1
            refused('22023',lambda:save(json.dumps(broken).encode(),later))
            assert read(later)==later_bytes
            refused('42501',lambda:sql('SELECT 1 FROM webos_pos.field_fact LIMIT 1'))
            refused('42501',lambda:sql('SELECT 1 FROM webos_pos.asset_fact LIMIT 1'))
        with signed(ordinary):
            refused('42501',lambda:save(original))
        with signed(second):
            refused('WF409',lambda:read(later))
            copied = save(first_bytes)
            assert copied[0]!=first[0] and read(copied)==first_bytes

        history = sql('SELECT ordinal,codec,opaque_digest,webos_files.revision_bytes(subject,id,ordinal) '
                      'FROM webos_files.revision WHERE (subject,id)=(%s,%s) ORDER BY ordinal',(owner[0],first[0])).fetchall()
        assert history == [(1,'point-of-sale/1-json-1',None,first_bytes),(2,'point-of-sale/1-json-1',None,later_bytes)]
        received = sql("""SELECT since,minor FROM webos_pos.field_fact WHERE (subject,item)=(%s,%s)
                           AND path[1:2]=ARRAY['k:backup','k:products'] AND path[cardinality(path)]='k:price' ORDER BY since""",
                       (owner[0],first[0])).fetchall()
        assert received == [(1,1250),(2,1251)], received
        close = sql("""SELECT minor FROM webos_pos.field_fact WHERE (subject,item)=(%s,%s)
                        AND path[1:2]=ARRAY['k:backup','k:drawers'] AND path[cardinality(path)]='k:expected'""",
                    (owner[0],first[0])).fetchall()
        assert close==[(3250,)], close
        assert sql("""SELECT count(*) FROM webos_pos.field_fact WHERE (subject,item)=(%s,%s) AND path &&
                    ARRAY['k:refunds','k:refundedQty','k:refundOfDate','k:refundOfNumber']""",
                   (owner[0],first[0])).fetchone()==(0,)
        assert sql('SELECT count(*) FROM webos_files.content WHERE digest=ANY(%s)',
                   ([sha256(b).hexdigest() for b in (original,first_bytes,second_body,later_bytes)],)).fetchone()==(0,)
        originals = sql('SELECT count(*),count(*) FILTER(WHERE digest=encode(sha256(bytes),\'hex\')) '
                        'FROM webos_pos.asset_fact JOIN webos_files.content USING(digest) WHERE (subject,item)=(%s,%s)',
                        (owner[0],first[0])).fetchone()
        assert originals==(1,1)
        sql('SET CONSTRAINTS ALL IMMEDIATE')
        db.rollback()
        return {'acceptedEditions':len(history),'normalizedProductPrices':received,'drawerHundredths':close[0][0],
                'serializedRegisterBlobs':0,'originalAssets':originals[0],'staleAndMalformedSaveRejected':True,
                'invalidReceiptRejected':['duplicate number','wrong local date','unrelated original','wrong tender','stale returned quantity'],
                'returnProjectionStoredOnce':True,'crossAccountReadDenied':True,'unenrolledWriteDenied':True,'testDataRolledBack':True}


if __name__ == '__main__':
    print(json.dumps(verify(sys.argv[1],Path(sys.argv[2])),indent=2))
