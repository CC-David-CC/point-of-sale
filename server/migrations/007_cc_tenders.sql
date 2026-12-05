BEGIN;

CREATE TABLE webos_pos.cc_tender (
    operation bigint PRIMARY KEY REFERENCES webos_ledger.operations,
    route uuid NOT NULL,
    source_key text NOT NULL,
    UNIQUE(route,source_key),
    FOREIGN KEY(route,source_key) REFERENCES webos_pos.acceptance
);
ALTER TABLE webos_pos.cc_tender ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON webos_pos.cc_tender FROM PUBLIC;

CREATE FUNCTION webos_pos.incoming_cc(team uuid,ref text,principal numeric,through bigint)
RETURNS webos_ledger.operations
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE incoming webos_ledger.operations; received numeric;
BEGIN
    SELECT * INTO incoming FROM webos_ledger.operations o
        WHERE o.reference=ref AND o.kind='transfer' AND o.status='posted';
    SELECT sum(m.amount) INTO received FROM webos_ledger.movements m
        WHERE m.operation=incoming.seq AND m.destination='regular:party:'||team;
    IF received IS NULL OR received<>incoming.amount OR received<>principal OR incoming.finished_at>through
        OR EXISTS(SELECT FROM webos_ledger.operations o WHERE o.related=incoming.reference
            AND o.kind='reversal' AND o.status='posted') THEN
        RAISE EXCEPTION 'Use a confirmed transfer of the agreed principal into this shop wallet' USING ERRCODE='WF409';
    END IF;
    IF EXISTS(SELECT FROM webos_pos.cc_tender WHERE operation=incoming.seq)
        OR EXISTS(SELECT FROM webos_invoice.cc_allocation WHERE operation=incoming.seq) THEN
        RAISE EXCEPTION 'This CodiCoin transfer is already applied' USING ERRCODE='WF409';
    END IF;
    RETURN incoming;
END
$$;

CREATE FUNCTION webos_pos.review_cc(item_id uuid,expected text,ref text,principal numeric) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE who text:=webos_teams.document_actor('point-of-sale','replace');
    link webos_pos.till; incoming webos_ledger.operations; head bigint;
BEGIN
    SELECT max(r.ordinal) INTO head FROM webos_files.revision r
        WHERE (r.subject,r.id,r.codec)=(who,item_id,'point-of-sale/1-json-1');
    IF head IS NULL OR expected IS DISTINCT FROM item_id::text||'.'||head::text THEN
        RAISE EXCEPTION 'Reopen the accepted register before taking CodiCoin' USING ERRCODE='WF409';
    END IF;
    SELECT t.* INTO link FROM webos_teams.project p JOIN webos_pos.till t USING(business,project)
        WHERE (p.owner_subject,p.item)=(who,item_id);
    IF FOUND THEN
        PERFORM webos_teams.manager(link.business);
    ELSE
        SELECT t.* INTO link FROM webos_teams.working_copy c JOIN webos_pos.till t USING(business,project)
            WHERE (c.worker,c.item)=(who,item_id);
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Open a connected till or your assigned working copy' USING ERRCODE='42501';
        END IF;
        PERFORM webos_teams.assigned_project(link.business,link.project,'point-of-sale',
            'point-of-sale.edit-project','replace');
    END IF;
    IF NOT EXISTS(SELECT FROM webos_accounting.account_mapping WHERE route=link.route AND source_account='other') THEN
        RAISE EXCEPTION 'Connect an Other tender account before taking CodiCoin' USING ERRCODE='WF409';
    END IF;
    incoming:=webos_pos.incoming_cc(link.business,ref,principal,floor(extract(epoch FROM clock_timestamp()))::bigint);
    RETURN jsonb_build_object('reference',incoming.reference,'principal',incoming.amount::text,'fee',incoming.transfer_fee::text);
EXCEPTION WHEN SQLSTATE 'WF409' THEN
    RETURN jsonb_build_object('issue',SQLERRM);
END
$$;

-- Run after zz_pos_postings. If the transfer cannot be claimed, the native
-- receipt, its accounting journal and its stock event all roll back together.
CREATE FUNCTION webos_pos.capture_cc_tender() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE link webos_pos.till; doc jsonb; item record; proof jsonb;
    incoming webos_ledger.operations;
BEGIN
    SELECT t.* INTO link FROM webos_teams.project p JOIN webos_pos.till t USING(business,project)
    WHERE (p.owner_subject,p.item)=(NEW.subject,NEW.id);
    IF NOT FOUND THEN RETURN NEW; END IF;
    doc:=webos_pos.read_native(NEW.subject,NEW.id,NEW.ordinal);
    FOR item IN SELECT f.* FROM webos_pos.posting_facts(doc,link.zone) f
        JOIN webos_pos.acceptance a ON (a.route,a.source_key)=(link.route,f.source_key)
        JOIN webos_exchange.file_revision r ON r.revision=a.revision
        WHERE (r.owner_subject,r.item,r.ordinal)=(NEW.subject,NEW.id,NEW.ordinal)
    LOOP
        IF item.phase<>'void' AND item.event_day IS DISTINCT FROM
            (to_timestamp((item.receipt->>'at')::double precision/1000) AT TIME ZONE link.zone)::date THEN
            RAISE EXCEPTION 'The receipt must use the connected till local day' USING ERRCODE='WF409';
        END IF;
        IF item.phase IN ('refund','void') AND EXISTS(
            SELECT FROM webos_pos.receipt_rows(doc->'backup') prior
            WHERE prior.id=coalesce(item.receipt->>'refundOf',item.receipt->>'id') AND prior.body?'ccSettlement'
        ) THEN
            RAISE EXCEPTION 'A CodiCoin return requires a separately confirmed outgoing payment' USING ERRCODE='WF409';
        END IF;
        IF NOT item.receipt?'ccSettlement' THEN CONTINUE; END IF;
        proof:=item.receipt->'ccSettlement';
        IF item.phase<>'sale' OR item.receipt?'voidedAt'
            OR jsonb_typeof(proof) IS DISTINCT FROM 'object'
            OR proof-ARRAY['reference','principal']<>'{}'
            OR jsonb_typeof(proof->'reference') IS DISTINCT FROM 'string'
            OR jsonb_typeof(proof->'principal') IS DISTINCT FROM 'string'
            OR coalesce(proof->>'reference','') !~ '^transfer:[a-f0-9]{64}$'
            OR coalesce(proof->>'principal','') !~ '^[1-9][0-9]{0,18}$'
            OR webos_pos.tenders(item.receipt)<>jsonb_build_array(
                jsonb_build_object('method','other','amount',item.receipt->'total'))
            OR webos_pos.minor_units(item.receipt->'total')<=0 THEN
            RAISE EXCEPTION 'Record the agreed CodiCoin principal for one full sale' USING ERRCODE='22023';
        END IF;
        -- This lock also serializes allocations in Invoicing.
        PERFORM pg_advisory_xact_lock(4831,0);
        incoming:=webos_pos.incoming_cc(link.business,proof->>'reference',(proof->>'principal')::numeric,
            floor((item.receipt->>'at')::numeric/1000)::bigint);
        INSERT INTO webos_pos.cc_tender VALUES(incoming.seq,link.route,item.source_key);
    END LOOP;
    RETURN NEW;
END
$$;
CREATE TRIGGER zzz_pos_cc_tender AFTER INSERT ON webos_files.revision
FOR EACH ROW WHEN (NEW.codec='point-of-sale/1-json-1') EXECUTE FUNCTION webos_pos.capture_cc_tender();

CREATE FUNCTION webos_pos.prevent_cc_invoice_reuse() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(4831,0);
    IF EXISTS(SELECT FROM webos_pos.cc_tender WHERE operation=NEW.operation) THEN
        RAISE EXCEPTION 'This CodiCoin transfer paid a register sale' USING ERRCODE='WF409';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER prevent_pos_cc_invoice_reuse BEFORE INSERT ON webos_invoice.cc_allocation
FOR EACH ROW EXECUTE FUNCTION webos_pos.prevent_cc_invoice_reuse();
REVOKE ALL ON FUNCTION webos_pos.incoming_cc(uuid,text,numeric,bigint),webos_pos.review_cc(uuid,text,text,numeric),
    webos_pos.capture_cc_tender(),webos_pos.prevent_cc_invoice_reuse() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION webos_pos.review_cc(uuid,text,text,numeric) TO :"files_role";

COMMIT;
