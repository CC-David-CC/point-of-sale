"""Rehearse both tills, payment corrections and a destination retry on a disposable database."""
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import base64
import json
from pathlib import Path
import secrets
import sys
import time
from uuid import uuid4

import psycopg


def verify(database, fixtures, *, catalog=False, retirement=False, migrations=()):
    if retirement:
        expected,count = (('webos_qa_retired_expenses_package01',237) if migrations else
                          ('webos_qa_retired_pos_package01',239))
        if database != expected:
            raise ValueError('Use the isolated till retirement restore')
    elif not database.startswith('webos_qa_'):
        raise ValueError('Expected a disposable WebOS database')
    with psycopg.connect(dbname=database) as db:
        sql = db.execute
        sql("SET LOCAL statement_timeout='65s'")
        if retirement:
            assert sql('SELECT count(*) FROM webos_release.migration').fetchone()==(count,)
            sql('SET LOCAL ROLE webos_live_migrator')
            for migration in migrations:
                sql(migration)
            sql('RESET ROLE')
        def one(query,*args):
            return sql(query,args).fetchone()[0]

        epochs = sql('SELECT t.epoch::text,a.epoch::text FROM webos_files.tree_authority t '
                     'CROSS JOIN webos_files.admission_authority a').fetchone()
        checks = []

        def principal():
            subject, sid = 'user:'+str(uuid4()), str(uuid4())
            x,y = secrets.token_urlsafe(32),secrets.token_urlsafe(32)
            sql('INSERT INTO webos_identity.account(subject,username,password_hash,created) VALUES(%s,%s,%s,1)',
                (subject,'qatill'+uuid4().hex[:12],'unusable'))
            sql('INSERT INTO webos_identity.registered_session VALUES(%s,%s,%s,0,%s,%s,%s)',
                (secrets.token_urlsafe(32),sid,subject,int(time.time())+900,x,y))
            if not retirement:
                sql('INSERT INTO webos_teams.enrolled VALUES(%s)',(subject,))
                sql("INSERT INTO webos_files.app_preview VALUES('point-of-sale',%s),('accounting',%s)",(subject,subject))
            return subject,sid,x,y,*epochs

        @contextmanager
        def signed(actor, ready=True):
            with db.transaction():
                sql('SET LOCAL ROLE webos_live_files')
                assert sql('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user').fetchone()==(False,False)
                for name,value in zip(('subject','session','key_x','key_y','tree_epoch','admission_epoch'),actor,strict=True):
                    sql('SELECT set_config(%s,%s,true)',('webos_files.'+name,value))
                if ready and sql('SELECT webos_files.open_home()').fetchone()==('pending',):
                    sql("SELECT webos_files.finish_tree_home(ARRAY['Documents'])")
                yield
                sql('RESET ROLE')

        def denied(label,state,action):
            try:
                with db.transaction():
                    action()
            except psycopg.Error as exc:
                assert exc.sqlstate==state, (label,exc.sqlstate,str(exc))
            else:
                raise AssertionError(label)
            checks.append(label)

        def fixture(name):
            return fixtures[name] if isinstance(fixtures,dict) else json.loads((fixtures/name).read_bytes())

        def token(row):
            return f'{row[0]}.{row[1]}'

        catalog_ids = {}

        def catalog_item(name):
            return catalog_ids.setdefault(name, uuid4())

        def schema(name):
            if name==book_path:
                return 'webos_accounting'
            return 'webos_inventory' if name.endswith('.stockroom') else 'webos_pos'

        def files_info(name):
            if catalog:
                project, title, revision, digest, size, body = sql(
                    f'SELECT * FROM {schema(name)}.open_project(%s,NULL)',(catalog_item(name),)).fetchone()
                return project,int(revision.rsplit('.',1)[1]),digest,size
            return sql('SELECT * FROM webos_files.file_info(%s)',([name],)).fetchone()

        def read(name,row):
            if catalog:
                return json.loads(sql(f'SELECT body FROM {schema(name)}.open_project(%s,%s)',
                                      (catalog_item(name),token(row))).fetchone()[0])
            return json.loads(sql('SELECT webos_files.open_generated(%s,%s,%s)',([name],*row[:2])).fetchone()[0])

        def save(name,doc,old=None):
            payload = json.dumps(doc).encode()
            if catalog:
                project, title, revision, digest, size = sql(
                    f'SELECT * FROM {schema(name)}.save_project(%s,%s,%s,%s)',
                    (catalog_item(name),name,token(old) if old else None,payload)).fetchone()
                return project,int(revision.rsplit('.',1)[1]),digest,size
            return sql('SELECT * FROM webos_files.accept_transfer(%s,%s,%s,%s,%s)',
                       ([name],old[2] if old else None,payload,sha256(payload).hexdigest(),token(old) if old else None)).fetchone()

        manager, cashier_a, cashier_b, visitor = [principal() for _ in range(4)]
        business = uuid4()
        source_a, source_b, book_path = 'Till A.posregister','Till B.posregister','Market ledger.accountingbook'
        opening_a = fixture('Shop - Opening shelf.posregister')
        opening_b = fixture('Till B - Start.posregister')
        reference_a = fixture('Shop - Reference.posregister')
        reference_b = fixture('Till B - Reference.posregister')
        trading_day = '2026-11-30'
        second_day = '2026-12-01'
        collections = {k:[] for k in sql('SELECT webos_accounting.collections()').fetchone()[0]}
        collections['accounts'] = [{'id':'cash','type':'bank'},{'id':'revenue','type':'income'}]
        book = {'app':'accounting','version':1,'projectId':str(uuid4()),'backup':{'format':'puter-bookkeeping-backup',
                'version':1,'settings':{'currency':'USD','closeDate':trading_day},'collections':collections}}
        mapped_accounts = json.dumps({'cash':'cash','sales':'revenue'})
        split = {'total':12,'taxTotal':2,'payments':[{'method':'cash','amount':7,'tip':1},{'method':'card','amount':5}]}
        split_map = {'cash':'cash','sales':'revenue','card':'clearing','tax':'taxpay','tips':'tipspay'}
        assert sql('SELECT webos_pos.journal_lines(%s::jsonb,%s::jsonb,%s)',
                   (json.dumps(split),json.dumps(split_map),'USD')).fetchone()[0]==[
                   ['clearing',500,'card'],['cash',800,'cash'],['revenue',-1000,'sales'],
                   ['taxpay',-200,'tax'],['tipspay',-100,'tips']]

        def sku_map(source):
            return json.dumps({source['backup']['products'][0]['id']:'NOTEBOOK'})

        def connect(name,row,to_row,source):
            if catalog:
                return sql('SELECT webos_pos.connect_catalog_till(%s,NULL,%s,%s,NULL,%s,%s,%s,%s::jsonb,%s::jsonb)',
                           (business,catalog_item(name),token(row),catalog_item(book_path),token(to_row),
                            '@primary',mapped_accounts,sku_map(source))).fetchone()[0]
            return sql('SELECT webos_pos.connect_till(%s,%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb)',
                       (business,[name],token(row),[book_path],token(to_row),'@primary',mapped_accounts,sku_map(source))).fetchone()[0]

        def share(name,row,worker):
            if catalog:
                return sql("SELECT webos_teams.share_app_document('point-of-sale',%s,%s,%s,%s,'edit')",
                           (business,catalog_item(name),token(row),worker[0])).fetchone()[0]
            return sql("SELECT webos_teams.share_document('point-of-sale',%s,%s,%s,%s,'edit')",
                       (business,[name],token(row),worker[0])).fetchone()[0]

        def take(project,name):
            if catalog:
                item = sql("SELECT webos_teams.take_app_document('point-of-sale',%s,%s,%s,%s)",
                           (business,project,name,uuid4())).fetchone()[0]
                catalog_ids[name]=item
                return item
            return sql("SELECT webos_teams.take_document('point-of-sale',%s,%s,%s,%s)",
                       (business,project,name,uuid4())).fetchone()[0]

        def submit(project,name,local,expected):
            if catalog:
                return sql("SELECT webos_teams.submit_app_document('point-of-sale',%s,%s,%s,%s,%s)",
                           (business,project,catalog_item(name),token(local),expected)).fetchone()[0]
            return sql("SELECT webos_teams.submit_document('point-of-sale',%s,%s,%s,%s,%s)",
                       (business,project,[name],token(local),expected)).fetchone()[0]

        def advance():
            return sql('SELECT webos_accounting.advance()').fetchone()[0]

        def status(name):
            if catalog:
                return sql('SELECT webos_pos.catalog_till_status(%s,%s)',(business,catalog_item(name))).fetchone()[0]
            return sql('SELECT webos_pos.till_status(%s,%s)',(business,[name],)).fetchone()[0]

        def ledger_line(event_id):
            return 'webos-'+str(event_id)

        with signed(manager):
            sql('SELECT webos_teams.create_business(%s,%s)',(business,'Fictional Page Street'))
            for worker in (cashier_a,cashier_b):
                sql('SELECT webos_teams.set_worker(%s,%s,true)',(business,worker[0]))
            till_a,till_b,accounting = save(source_a,opening_a),save(source_b,opening_b),save(book_path,book)
            if catalog:
                assert {row[0] for row in sql('SELECT * FROM webos_pos.list_projects(NULL)')} == {till_a[0],till_b[0]}
                wrong_revision = (till_a[0],99,*till_a[2:])
                denied('A stale catalog register cannot establish a route','WF409',
                       lambda:connect(source_a,wrong_revision,accounting,opening_a))
                denied('A stale catalog ledger cannot establish a route','WF409',
                       lambda:connect(source_a,till_a,(accounting[0],99,*accounting[2:]),opening_a))
                denied('The wrong app cannot open a known catalog ID','WF404',
                       lambda:sql('SELECT * FROM webos_pos.open_project(%s,NULL)',(accounting[0],)))
            route_a=connect(source_a,till_a,accounting,opening_a)
            route_b=connect(source_b,till_b,accounting,opening_b)
            assert route_a!=route_b and connect(source_a,till_a,accounting,opening_a)==route_a
            a,b=share(source_a,till_a,cashier_a),share(source_b,till_b,cashier_b)
            historic = deepcopy(reference_a)
            historic['projectId'] = str(uuid4())
            historic['shop'].update(id='retired-till',name='Retired historical till')
            historic_path='Historic till.posregister'
            historic_row=save(historic_path,historic)
            historic_route=connect(historic_path,historic_row,accounting,historic)
            assert status(historic_path)=={'route':str(historic_route),'decisions':[]}
            copy = save('Another Till A.posregister',opening_a)
            denied('Copied till cannot be bound to the same business','WF409',lambda:connect(
                'Another Till A.posregister',copy,accounting,opening_a))
        with signed(visitor):
            denied('Unassigned account cannot take a till','42501',lambda:take(a,'Unauthorised.posregister'))
            if catalog:
                denied('A second signed account cannot open the known catalog register','WF404',lambda:files_info(source_a))
                assert not sql('SELECT * FROM webos_pos.list_projects(NULL)').fetchall()

        def record_sale(project,source,opening,ref,worker,filename):
            with signed(worker):
                denied('Cashier cannot connect a ledger or move the route','42501',lambda:connect(source,opening,accounting,ref))
                take(project,filename)
                base = files_info(filename)
                draft = read(filename,base)
                sale = deepcopy(next(r for rows in ref['backup']['sales'].values() for r in rows if r['type']=='sale'))
                sale.pop('refunds',None)
                for line in sale['lines']:
                    line.pop('refundedQty',None)
                draft['backup']['sales'][sale['date'][:7]] = [sale]
                draft['backup']['settings']['nextReceipt'] = sale['number']+1
                if filename==local_a:
                    wrong_unit=deepcopy(draft)
                    weighed=wrong_unit['backup']['sales'][sale['date'][:7]][0]
                    weighed['lines'][0]['unit']='kg'
                    weighed['itemCount']=1
                    base=save(filename,wrong_unit,base)
                    denied('A mismatched stock quantity unit rolls back the signed decision','22023',
                           lambda:submit(project,filename,base,token(opening)))
                local = save(filename,draft,base)
                receipt = submit(project,filename,local,token(opening))
                assert submit(project,filename,local,token(opening))==receipt
                return sale,local,receipt

        local_a,local_b='Cashier A.posregister','Cashier B.posregister'
        with signed(cashier_a):
            denied('Till A cashier cannot open Till B','42501',lambda:take(b,'Wrong till.posregister'))
        sale_a,draft_a,accepted_a=record_sale(a,source_a,till_a,reference_a,cashier_a,local_a)
        sale_b,draft_b,accepted_b=record_sale(b,source_b,till_b,reference_b,cashier_b,local_b)
        assert sale_a['number']==sale_b['number']==1001
        with signed(manager):
            assert status(source_a)['decisions'][0]['actor']==cashier_a[0]
            assert status(source_b)['decisions'][0]['actor']==cashier_b[0]
            assert advance()==0 and advance()==0
            failed = [status(path)['decisions'][0] for path in (source_a,source_b)]
            assert all(r['accountingRevision'] is None and r['issue']=='Destination period is closed' for r in failed)
            assert all(r['stockEvent'] for r in failed)
            assert files_info(book_path)==accounting[:4]
            book['backup']['settings'].pop('closeDate')
            opened=save(book_path,book,accounting)
        sql('UPDATE webos_accounting.retry SET retry_after=clock_timestamp() WHERE event IN (%s,%s)',
            tuple(r['journal'] for r in failed))
        with signed(manager):
            assert advance()==0 and advance()==0 and advance() is None
            posted=[status(path)['decisions'][0] for path in (source_a,source_b)]
            assert all(r['accountingRevision'] for r in posted)
            journal_a,journal_b=[ledger_line(r['journal']) for r in posted]
            current=files_info(book_path)
            assert current[1]==opened[1]+2
            book=read(book_path,current)
            statement={'id':'independent-opening-close','accountId':'cash','status':'done','statementDate':trading_day,
                       'beginningBalance':0,'endingBalance':5000,'amounts':{journal_a:3750,journal_b:1250},
                       'clearedIds':[journal_a,journal_b],'finishedAt':1796083199000}
            book['backup']['collections']['recons']=[statement]
            closed=save(book_path,book,current)

        def draft_return(doc,number,day,restock):
            draft=deepcopy(doc)
            receipts=draft['backup']['sales']
            original=next(r for rows in receipts.values() for r in rows if r['type']=='sale')
            refund=deepcopy(next(r for rows in reference_a['backup']['sales'].values() for r in rows if r['number']==number))
            refund.update(date=day,at=int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp()*1000)+number,
                          restock=restock)
            if day==trading_day:
                refund['at']=original['at']+number
            receipts.setdefault(day[:7],[]).insert(0,refund)
            original.setdefault('refunds',[]).append({k:refund[k] for k in ('id','number','date','total')})
            original['lines'][0]['refundedQty']=len(original['refunds'])
            draft['backup']['settings']['nextReceipt']=number+1
            return draft

        with signed(cashier_a):
            base=read(local_a,draft_a)
            bad=save(local_a,draft_return(base,1002,trading_day,True),draft_a)
            denied('Refund dated on a completed statement cannot change the till or queue a return','WF409',
                   lambda:submit(a,local_a,bad,accepted_a))
            current=save(local_a,draft_return(base,1002,second_day,True),bad)
            returned=submit(a,local_a,current,accepted_a)
            assert submit(a,local_a,current,accepted_a)==returned
            second=save(local_a,draft_return(read(local_a,current),1003,second_day,False),current)
            final_a=submit(a,local_a,second,returned)

        latest_at=int(datetime.fromisoformat(second_day).replace(tzinfo=timezone.utc).timestamp()*1000)+1100
        with signed(cashier_b):
            voided=read(local_b,draft_b)
            voided['backup']['sales'][trading_day[:7]][0]['voidedAt']=latest_at
            local_void=save(local_b,voided,draft_b)
            denied('Cashier cannot void a manager-owned signed receipt','42501',
                   lambda:submit(b,local_b,local_void,accepted_b))
        with signed(manager):
            assert advance()==0 and advance()==0 and advance() is None
            latest=files_info(book_path)
            closed_and_refunds=read(book_path,latest)
            assert closed_and_refunds['backup']['collections']['recons']==[statement]
            assert latest[1]==closed[1]+2
            assert sum(l['debit']-l['credit'] for j in closed_and_refunds['backup']['collections']['txns']
                       for l in j['lines'] if l['accountId']=='cash')==2500
            a_receipts=status(source_a)['decisions']
            assert len(a_receipts)==3 and len(status(source_b)['decisions'])==1
            assert all(r['actor']==cashier_a[0] and r['accountingRevision'] for r in a_receipts)
            assert a_receipts[1]['stockEvent'] and a_receipts[2]['stockEvent'] is None
            assert files_info(source_a)[0:2]==(till_a[0],int(final_a.split('.')[-1]))
            sql('SELECT webos_teams.set_worker(%s,%s,false)',(business,cashier_a[0]))
        with signed(cashier_a):
            denied('Revoked cashier cannot retry a previously accepted submission','42501',
                   lambda:submit(a,local_a,second,returned))

        class KeepOriginal(Exception):
            pass

        try:
            with db.transaction():
                with signed(manager):
                    owner_b=files_info(source_b)
                    owner_void=read(source_b,owner_b)
                    owner_void['backup']['sales'][trading_day[:7]][0]['voidedAt']=latest_at
                    save(source_b,owner_void,owner_b)
                    assert advance()==0 and advance() is None
                    changed=read(book_path,files_info(book_path))
                    assert changed['backup']['collections']['recons']==[statement]
                    assert changed['backup']['collections']['txns'][-1]['reversalOf']==journal_b
                    void_stock=status(source_b)['decisions'][-1]['stockEvent']
                assert sql('SELECT quantity,original::text FROM webos_pos.stock_line l JOIN webos_pos.stock_event s ON s.id=l.event '
                           'WHERE l.event=%s',(void_stock,)).fetchone()==(1,posted[1]['stockEvent'])
                raise KeepOriginal
        except KeepOriginal:
            checks.append('Manager void posted a linked reversal and compensating stock quantity')

        stock = sql("""SELECT e.source_key,l.sku,l.quantity,e.original::text FROM webos_pos.stock_event e
                        JOIN webos_pos.stock_line l ON l.event=e.id WHERE e.route=ANY(%s)
                        ORDER BY l.quantity""",([route_a,route_b],)).fetchall()
        assert [row[2] for row in stock]==[-3,-1,1] and all(row[1]=='NOTEBOOK' for row in stock)
        assert stock[-1][-1]==posted[0]['stockEvent']
        prerequisites=sql("""SELECT count(*) FROM webos_accounting.prerequisite p JOIN webos_accounting.event e ON e.event=p.event
                             WHERE e.route=%s AND p.required=%s AND p.guard_reconciliation""",
                          (route_a,posted[0]['journal'])).fetchone()[0]
        assert prerequisites==2
        assert sql('SELECT count(*) FROM webos_accounting.event WHERE route=ANY(%s)',([route_a,route_b,historic_route],)).fetchone()==(4,)
        if catalog:
            known = list(catalog_ids.values())
            assert sql('SELECT count(*) FROM webos_files.location WHERE id=ANY(%s)',(known,)).fetchone()==(0,)
            assert sql('SELECT count(*) FROM webos_files.revision WHERE id=ANY(%s) AND opaque_digest IS NOT NULL',
                       (known,)).fetchone()==(0,)
        retirement_checks=[]
        if retirement:
            def check(label,result):
                assert result,label
                retirement_checks.append(label)

            def renewal(query,*args):
                with db.transaction():
                    sql('SET LOCAL ROLE webos_live_renewal')
                    assert sql('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user').fetchone()==(False,False)
                    result=one(query,*args)
                    sql('RESET ROLE')
                    return result

            def make_due(actor):
                one('SELECT webos_credit.finish_signup(%s)',actor)
                charge=str(uuid4())
                one("SELECT webos_ledger.reserve_charge(%s,%s,9801,'Synthetic prior charge')",charge,actor)
                one("SELECT webos_ledger.finish_charge(%s,%s,'posted')",charge,actor)
                return one('UPDATE webos_credit.account_lifetime SET paid_through='
                           'floor(extract(epoch FROM clock_timestamp()))-60 WHERE subject=%s RETURNING paid_through',actor)

            def expire(actor,due):
                return renewal('SELECT webos_credit.process_due(%s,%s)',actor,due)

            def purge(actor):
                return renewal('SELECT webos_credit.purge_retired_files(%s)',actor)

            def surviving(actor,row):
                return [r[0] for r in sql('SELECT ordinal FROM webos_files.revision WHERE (subject,id)=(%s,%s) ORDER BY ordinal',
                                           (actor,row[0]))]

            def exact(actor,row):
                body=one('SELECT webos_files.revision_bytes(%s,%s,%s)',actor,*row[:2])
                return sha256(body).hexdigest()==row[2]

            with signed(manager):
                unused=deepcopy(opening_a)
                unused['projectId']=str(uuid4())
                unused['shop'].update(id='unused-till',name='Unused retirement till')
                unused_path='Unused till.posregister'
                unused_row=save(unused_path,unused)
                unused_route=connect(unused_path,unused_row,files_info(book_path),unused)
                solo_path='Manual receipts.posregister'
                solo=deepcopy(reference_a)
                solo['projectId']=str(uuid4())
                solo_row=save(solo_path,solo)
                photo=read(solo_path,solo_row)
                image='pos-data/product-images/'+photo['backup']['products'][0]['id']+'.jpg'
                raw=('Synthetic unused product photo '+uuid4().hex).encode()
                photo['assets'].append(dict(path=image,type='image/jpeg',size=len(raw)))
                photo['files'][image]=base64.b64encode(raw).decode()
                photo['backup']['products'][0]['photo']=True
                draft_only=save(solo_path,photo,solo_row)

                stock_path='Register stockroom.stockroom'
                initial_stock=save(stock_path,fixture('Stock - Start.stockroom'))
                stockroom=read(stock_path,initial_stock)
                products=stockroom['backup']['data']['products']
                first_shelf,second_shelf=[shelf['id'] for shelf in stockroom['backup']['data']['locations']]
                notebook=dict(deepcopy(products[0]),id='notebook-for-pos',name='Pocket notebook',sku='NOTEBOOK',
                              unit='each',trackExpiry=False,stock={first_shelf:10,second_shelf:2},quantity=12,locationId=first_shelf)
                products.append(notebook)
                ready_stock=save(stock_path,stockroom,initial_stock)
                for route,shelf in ((route_a,first_shelf),(route_b,second_shelf),(unused_route,first_shelf)):
                    connector='connect_catalog_till' if catalog else 'connect_till'
                    assert one(f'SELECT webos_inventory.{connector}(%s,%s,%s,%s,%s)',business,
                               ready_stock[0] if catalog else [stock_path],token(ready_stock),route,shelf)==route
                retained_a,retained_b=files_info(source_a),files_info(source_b)

            manager_due=make_due(manager[0])
            cashier_due=make_due(cashier_a[0])
            check('Pending stock alone defers retirement of the stockroom owner',
                  expire(manager[0],manager_due)=='deferred'
                  and one('SELECT count(*) FROM webos_inventory.till_route r JOIN webos_pos.stock_event e USING(route) '
                          'WHERE r.business=%s AND NOT EXISTS(SELECT FROM webos_inventory.delivery d WHERE d.event=e.id)',business)==3)
            check('An expired cashier can retire while the manager still holds their stock movements',
                  expire(cashier_a[0],cashier_due)=='retiring' and purge(cashier_a[0])['deferred']==0)
            check('Only submitted editions of the cashier’s working copy remain',
                  surviving(cashier_a[0],draft_a)==[draft_a[1],current[1],second[1]]
                  and all(exact(cashier_a[0],row) for row in (draft_a,current,second)))
            with signed(manager):
                for _ in range(3):
                    assert one('SELECT webos_inventory.advance()')==0
                assert one('SELECT webos_inventory.advance()') is None
                final_stock_row=files_info(stock_path)
                received=read(stock_path,final_stock_row)
                received_notebook=next(p for p in received['backup']['data']['products'] if p['id']==notebook['id'])
                check('The active manager receives both sales and the return after the cashier retires',
                      received_notebook['stock']=={first_shelf:8,second_shelf:1} and received_notebook['quantity']==9)
                denied('Files cannot call the internal Inventory deliver function','42501',lambda:one(
                    'SELECT webos_inventory.deliver(%s,%s)',business,posted[0]['stockEvent']))
                check('Stock retries retain the same three receipts and the accepted edition',
                      one('SELECT webos_inventory.advance()') is None and files_info(stock_path)==final_stock_row)
            check('Manager retirement becomes eligible after stock delivery and skips on retry',
                  expire(manager[0],manager_due)=='retiring' and expire(manager[0],manager_due)=='skipped')
            denied('New stock events cannot commit against the retired stockroom','WF409',lambda:sql(
                "INSERT INTO webos_pos.stock_event(route,source_key,day) VALUES(%s,'post-expiry',date '2026-12-02')",(route_a,)))
            swept=purge(manager[0])
            assert swept['deferred']==0,swept
            check('Manual receipts and drawer close keep their exact accepted edition',
                  surviving(manager[0],solo_row)==[solo_row[1]] and draft_only[1]!=solo_row[1] and exact(manager[0],solo_row))
            check('The private photo, unused till mapping and dormant stock route are removed',
                  not one('SELECT EXISTS(SELECT FROM webos_files.content WHERE digest=%s)',sha256(raw).hexdigest())
                  and not one('SELECT EXISTS(SELECT FROM webos_pos.till WHERE route=%s)',unused_route)
                  and not one('SELECT EXISTS(SELECT FROM webos_inventory.till_route WHERE route=%s)',unused_route))
            check('The signed till history, historical import and stockroom edition still match their accepted digests',
                  all(exact(manager[0],row) for row in (retained_a,retained_b,historic_row,final_stock_row)))
            check('The accepted actor, accounting and stock receipts all survive owner retirement',
                  one('SELECT count(*) FROM webos_pos.acceptance a JOIN webos_inventory.delivery d '
                      'ON d.event IN (SELECT id FROM webos_pos.stock_event e WHERE (e.route,e.source_key)=(a.route,a.source_key)) '
                      'WHERE a.route=ANY(%s)',[route_a,route_b])==3
                  and one('SELECT count(*) FROM webos_accounting.event e JOIN webos_accounting.delivery d USING(event) '
                          'WHERE e.route=ANY(%s)',[route_a,route_b])==4
                  and one('SELECT count(*) FROM webos_pos.acceptance WHERE route=%s AND actor=%s',route_a,cashier_a[0])==3)
            with signed(manager, ready=False):
                denied('Retired manager cannot reopen their register','42501',lambda:read(source_a,retained_a))
            with signed(cashier_b):
                check('The remaining cashier sees only their own read-only archived till',sql(
                    "SELECT project,permission FROM webos_teams.document_sources('point-of-sale')").fetchall()==[(b,'read')])
                copied=take(b,'Restored Till B.posregister')
                copy_row=files_info('Restored Till B.posregister')
                check('The active cashier reopens the exact accepted receipt at their own till',
                      copied==copy_row[0] and copy_row[2]==retained_b[2])
                denied('A prior edit grant cannot submit to a retired till','42501',
                       lambda:submit(b,'Restored Till B.posregister',copy_row,token(retained_b)))
            with signed(visitor):
                denied('An unrelated account cannot take either archived till','42501',lambda:take(b,'Guessed till.posregister'))
            check('Another sweep leaves the retained register history intact',purge(manager[0])==dict(
                removed=0,directories=0,content=0,preserved=swept['preserved'],deferred=0))
        sql('SET CONSTRAINTS ALL IMMEDIATE')
        db.rollback()
        return {'catalog':catalog,'signedTillSales':[3750,1250],'signedRefunds':[-1250,-1250],
                'cashAfterReturns':2500,'pendingStockDeltas':[int(r[2]) for r in stock],
                'closedStatementPreserved':True,'automaticDestinationRetry':True,'duplicateSubmissionNoEffects':True,
                'historicalImportsNeverEmitted':True,'splitTenderTaxAndTipsBalanced':True,
                'roleAndDecisionChecks':checks,'retirementChecks':retirement_checks,'testDataRolledBack':True}


if __name__ == '__main__':
    print(json.dumps(verify(sys.argv[1],Path(sys.argv[2]),catalog='--catalog' in sys.argv[3:]),indent=2))
