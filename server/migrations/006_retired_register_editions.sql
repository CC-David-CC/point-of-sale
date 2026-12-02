BEGIN;

-- Standalone trading history also has durable value. Carts, held orders
-- and product photos alone do not pin an edition of a private register.
CREATE FUNCTION webos_pos.trading_evidence(who text,file_id uuid,edition bigint) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog SET jit=off AS $$
    WITH facts AS MATERIALIZED (
        SELECT f.path,f.slot,f.kind,f.value,f.minor,
               CASE WHEN f.path[1]='k:backup' THEN 1 ELSE 4 END AS prefix
        FROM webos_pos.field_fact f
        WHERE (f.subject,f.item)=(who,file_id) AND f.since<=edition AND (f.until IS NULL OR edition<f.until)
          AND (f.path[1]='k:backup' OR (f.path[1]='k:shops' AND f.path[3:4]=ARRAY['k:document','k:backup']))
    ), drawers AS (
        SELECT DISTINCT f.path[1:f.prefix+3] AS path FROM facts f
        WHERE f.path[f.prefix+1]='k:drawers'
          AND ((f.path[f.prefix+4]='k:close' AND f.kind='object')
            OR (f.path[f.prefix+4]='k:movements' AND cardinality(f.path)>f.prefix+4))
    ), history AS (
        SELECT f.path,f.slot,f.kind,f.value,f.minor,f.prefix
        FROM facts f
        WHERE (f.path[f.prefix+1] IN ('k:sales','k:stockMovements','k:stocktakes')
                 AND cardinality(f.path)>=f.prefix+3)
           OR EXISTS(SELECT FROM drawers d WHERE d.path=f.path[1:f.prefix+3])
    ), evidence AS (
        SELECT h.path,h.slot,h.kind,h.value,h.minor FROM history h
        UNION ALL
        SELECT f.path,f.slot,f.kind,f.value,f.minor FROM facts f
        WHERE f.path[f.prefix+1:f.prefix+2]=ARRAY['k:settings','k:currency']
          AND EXISTS(SELECT FROM history h WHERE h.path[1:h.prefix]=f.path[1:f.prefix])
    )
    SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(path,slot,kind,value,minor) ORDER BY path)::text,'UTF8')),'hex')
    FROM evidence
$$;
REVOKE ALL ON FUNCTION webos_pos.trading_evidence(text,uuid,bigint) FROM PUBLIC;

CREATE VIEW webos_pos.receipt_editions AS
WITH boundaries AS (
    SELECT r.subject,r.id AS item,r.ordinal,webos_pos.trading_evidence(r.subject,r.id,r.ordinal) AS evidence,
           lag(webos_pos.trading_evidence(r.subject,r.id,r.ordinal)) OVER (
               PARTITION BY r.subject,r.id ORDER BY r.ordinal) AS previous
    FROM webos_files.revision r
    WHERE r.codec='point-of-sale/1-json-1'
      -- Work in a cashier copy becomes durable through its submission receipt.
      AND NOT EXISTS(SELECT FROM webos_teams.working_copy w WHERE (w.worker,w.item)=(r.subject,r.id))
)
SELECT subject,item,ordinal FROM boundaries WHERE evidence IS DISTINCT FROM previous
UNION
SELECT i.subject,i.id,i.ordinal
FROM webos_pos.acceptance a JOIN webos_exchange.revision_info i ON i.revision=a.revision;
REVOKE ALL ON webos_pos.receipt_editions FROM PUBLIC;

CREATE FUNCTION webos_pos.release_unused_till() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE routes uuid[];
BEGIN
    IF NOT EXISTS(SELECT FROM webos_files.retired_home h WHERE h.subject=OLD.owner_subject) THEN RETURN OLD; END IF;
    SELECT array_agg(t.route) INTO routes FROM webos_pos.till t
    WHERE (t.business,t.project)=(OLD.business,OLD.project)
      AND NOT EXISTS(SELECT FROM webos_pos.acceptance a WHERE a.route=t.route)
      AND NOT EXISTS(SELECT FROM webos_accounting.event e WHERE e.route=t.route)
      AND NOT EXISTS(SELECT FROM webos_accounting.source_decision d WHERE d.route=t.route);
    DELETE FROM webos_pos.stock_mapping WHERE route=ANY(routes);
    DELETE FROM webos_pos.till WHERE route=ANY(routes);
    DELETE FROM webos_accounting.account_mapping WHERE route=ANY(routes);
    DELETE FROM webos_accounting.route WHERE route=ANY(routes);
    RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION webos_pos.release_unused_till() FROM PUBLIC;
CREATE TRIGGER release_unused_pos_till BEFORE DELETE ON webos_teams.project
FOR EACH ROW WHEN (OLD.kind='point-of-sale') EXECUTE FUNCTION webos_pos.release_unused_till();

CREATE FUNCTION webos_pos.purge_unreferenced_editions(who text,file_id uuid,protected bigint[])
RETURNS TABLE(ordinals bigint[],attachments text[],pending boolean)
LANGUAGE plpgsql SET search_path=pg_catalog SET jit=off AS $$
DECLARE previous_digests text[];
BEGIN
    IF NOT EXISTS(SELECT FROM webos_files.retired_home h WHERE h.subject=who) THEN
        RAISE EXCEPTION 'Point of Sale cleanup requires a retired Files home' USING ERRCODE='42501';
    END IF;
    SELECT array_agg(r.ordinal ORDER BY r.ordinal) INTO ordinals FROM webos_files.revision r
    WHERE (r.subject,r.id)=(who,file_id) AND NOT r.ordinal=ANY(protected);
    pending:=false;
    IF ordinals IS NULL THEN RETURN NEXT; RETURN; END IF;

    SELECT array_agg(DISTINCT a.digest) INTO previous_digests
    FROM webos_pos.asset_fact a WHERE (a.subject,a.item)=(who,file_id);
    PERFORM webos_files.prune_temporal_periods('webos_pos.field_fact',who,file_id,protected);
    PERFORM webos_files.prune_temporal_periods('webos_pos.asset_fact',who,file_id,protected);
    SELECT array_agg(candidate) INTO attachments FROM unnest(previous_digests) d(candidate)
    WHERE NOT EXISTS(SELECT FROM webos_pos.asset_fact a WHERE (a.subject,a.item,a.digest)=(who,file_id,candidate));
    RETURN NEXT;
END;
$$;

CREATE FUNCTION webos_pos.purge_private_project(who text,file_id uuid) RETURNS text[]
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF EXISTS(SELECT FROM webos_pos.receipt_editions d WHERE (d.subject,d.item)=(who,file_id)) THEN
        RAISE EXCEPTION 'Accepted register evidence must be retained' USING ERRCODE='23503';
    END IF;
    RETURN (SELECT r.attachments FROM webos_pos.purge_unreferenced_editions(who,file_id,'{}') r);
END;
$$;
REVOKE ALL ON FUNCTION webos_pos.purge_unreferenced_editions(text,uuid,bigint[]),
    webos_pos.purge_private_project(text,uuid) FROM PUBLIC;
INSERT INTO webos_files.private_project_cleanup(app,function_schema,function_name,edition_function,receipt_editions,capture_full_project)
VALUES('point-of-sale','webos_pos','purge_private_project','purge_unreferenced_editions','webos_pos.receipt_editions',false);

COMMIT;
