BEGIN;

-- Each member of an accepted register has one scoped value and, for an
-- array element, one position. Unchanged values remain effective across
-- revisions. Amounts in trading records are stored as exact hundredths.
CREATE TABLE webos_pos.field_fact (
    subject text, item uuid, path text[] CHECK(cardinality(path)<=32 AND octet_length(path::text)<=1000),
    since bigint, until bigint, slot integer CHECK(slot>0),
    kind text NOT NULL CHECK(kind IN ('object','array','value','money')),
    value jsonb, minor bigint CHECK(abs(minor)<=9007199254740991),
    PRIMARY KEY(subject,item,path,since), FOREIGN KEY(subject,item) REFERENCES webos_files.item,
    FOREIGN KEY(subject,item,since) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(subject,item,until) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    CHECK(until>since), CHECK((kind='money')=(minor IS NOT NULL)),
    CHECK(CASE WHEN kind='value' THEN value IS NOT NULL AND jsonb_typeof(value) IN ('string','number','boolean','null')
               ELSE value IS NULL END)
);
CREATE UNIQUE INDEX pos_current_field ON webos_pos.field_fact(subject,item,path) WHERE until IS NULL;

-- A shop's original photo or explicit restore point references immutable
-- bytes. If the shop replaces a photo, each edition still opens its own bytes.
CREATE TABLE webos_pos.asset_fact (
    subject text, item uuid, shop_slot integer CHECK(shop_slot>=0), path text CHECK(octet_length(path)<=220),
    since bigint, until bigint, position integer NOT NULL CHECK(position>0), mime text NOT NULL,
    digest text NOT NULL REFERENCES webos_files.content, attributes jsonb NOT NULL,
    PRIMARY KEY(subject,item,shop_slot,path,since), FOREIGN KEY(subject,item) REFERENCES webos_files.item,
    FOREIGN KEY(subject,item,since) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(subject,item,until) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    CHECK(until>since)
);
CREATE UNIQUE INDEX pos_current_asset ON webos_pos.asset_fact(subject,item,shop_slot,path) WHERE until IS NULL;
ALTER TABLE webos_pos.field_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE webos_pos.asset_fact ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION webos_pos.minor_units(raw jsonb) RETURNS bigint
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE scaled numeric;
BEGIN
    IF jsonb_typeof(raw) IS DISTINCT FROM 'number' THEN
        RAISE EXCEPTION 'Point of Sale amount must be numeric' USING ERRCODE='22023';
    END IF;
    scaled:=(raw#>>'{}')::numeric*100;
    IF scaled<>trunc(scaled) OR abs(scaled)>9007199254740991 THEN
        RAISE EXCEPTION 'Point of Sale amounts require exact supported hundredths' USING ERRCODE='22023';
    END IF;
    RETURN scaled::bigint;
END
$$;

CREATE FUNCTION webos_pos.field_rows(doc jsonb)
RETURNS TABLE(path text[],slot integer,kind text,value jsonb,minor bigint)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog SET jit=off AS $$
    WITH RECURSIVE nodes(path,slot,body) AS (
        SELECT ARRAY[]::text[],NULL::integer,doc
        UNION ALL
        SELECT n.path||c.key,c.slot,c.body FROM nodes n
        CROSS JOIN LATERAL (
            SELECT 'k:'||j.key AS key,NULL::integer AS slot,j.value AS body
                FROM jsonb_each(CASE WHEN jsonb_typeof(n.body)='object' THEN n.body ELSE '{}' END) j
            UNION ALL
            SELECT CASE WHEN a.id ~ '^[A-Za-z0-9_-]{1,128}$' AND a.peers=1 THEN 'i:'||a.id ELSE 'n:'||a.n::text END,
                a.n::integer,a.value
            FROM (SELECT v.value,v.n,v.value->>'id' AS id,count(*) OVER(PARTITION BY v.value->>'id') peers
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(n.body)='array' THEN n.body ELSE '[]' END)
                WITH ORDINALITY v(value,n)) a
        ) c
        WHERE cardinality(n.path)<33
    ), typed AS (
        SELECT n.*,CASE WHEN jsonb_typeof(n.body) IN ('object','array') THEN jsonb_typeof(n.body)
            WHEN jsonb_typeof(n.body)='number' AND 'k:backup'=ANY(n.path) AND n.path[cardinality(n.path)]=ANY(ARRAY[
                'k:total','k:subtotal','k:discountAmount','k:discountTotal','k:tax','k:taxTotal','k:taxable','k:unitPrice',
                'k:unitCost','k:price','k:cost','k:amount','k:tendered','k:change','k:tip','k:creditIssued',
                'k:creditSpent','k:creditBalance','k:float','k:counted','k:expected','k:diff','k:paidIn','k:paidOut',
                'k:cashSales','k:cashRefunds','k:cashTips','k:tipTotal']) THEN 'money'
            ELSE 'value' END AS kind FROM nodes n
    )
    SELECT t.path,t.slot,t.kind,CASE WHEN t.kind='value' THEN t.body END,
        CASE WHEN t.kind='money' THEN webos_pos.minor_units(t.body) END FROM typed t
$$;

CREATE FUNCTION webos_pos.shop_documents(doc jsonb) RETURNS TABLE(slot integer,body jsonb)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT 0,doc UNION ALL
    SELECT a.n::integer,a.v->'document' FROM jsonb_array_elements(doc->'shops') WITH ORDINALITY a(v,n)
$$;

CREATE FUNCTION webos_pos.without_assets(doc jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT CASE WHEN doc?'shops' THEN jsonb_set(doc-ARRAY['assets','files'],'{shops}',
        (SELECT coalesce(jsonb_agg(jsonb_set(s.v,'{document}',(s.v->'document')-ARRAY['assets','files']) ORDER BY s.n),'[]')
         FROM jsonb_array_elements(doc->'shops') WITH ORDINALITY s(v,n))) ELSE doc-ARRAY['assets','files'] END
$$;

CREATE FUNCTION webos_pos.store_assets(who text,file_id uuid,edition bigint,doc jsonb) RETURNS void
LANGUAGE sql SET search_path=pg_catalog SET jit=off AS $$
    WITH submitted AS MATERIALIZED (
        SELECT s.slot AS shop_slot,r.ref->>'path' AS path,r.n::integer AS position,r.ref->>'type' AS mime,
            decode(s.body->'files'->>(r.ref->>'path'),'base64') AS bytes,r.ref-ARRAY['path','type','size'] AS attributes
        FROM webos_pos.shop_documents(doc) s CROSS JOIN LATERAL jsonb_array_elements(s.body->'assets') WITH ORDINALITY r(ref,n)
    ), incoming AS MATERIALIZED (
        SELECT s.*,encode(sha256(s.bytes),'hex') AS digest FROM submitted s
    ), originals AS (
        INSERT INTO webos_files.content(bytes) SELECT DISTINCT bytes FROM incoming ON CONFLICT(digest) DO NOTHING RETURNING digest
    ), ended AS (
        UPDATE webos_pos.asset_fact a SET until=edition
        WHERE (a.subject,a.item)=(who,file_id) AND a.until IS NULL AND NOT EXISTS(
            SELECT FROM incoming n WHERE (n.shop_slot,n.path,n.position,n.mime,n.attributes,n.digest)=
                (a.shop_slot,a.path,a.position,a.mime,a.attributes,a.digest))
        RETURNING a.shop_slot,a.path
    )
    INSERT INTO webos_pos.asset_fact(subject,item,shop_slot,path,since,position,mime,digest,attributes)
    SELECT who,file_id,n.shop_slot,n.path,edition,n.position,n.mime,n.digest,n.attributes
    FROM incoming n LEFT JOIN ended e USING(shop_slot,path) WHERE e.path IS NOT NULL OR NOT EXISTS(
        SELECT FROM webos_pos.asset_fact a WHERE (a.subject,a.item,a.shop_slot,a.path)=(who,file_id,n.shop_slot,n.path) AND a.until IS NULL)
$$;

CREATE FUNCTION webos_pos.render_assets(who text,file_id uuid,edition bigint,shop_slot integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog SET jit=off AS $$
    SELECT jsonb_build_object('assets',coalesce(jsonb_agg(a.attributes||jsonb_build_object('path',a.path,'type',a.mime,
        'size',octet_length(c.bytes)) ORDER BY a.position),'[]'),
        'files',coalesce(jsonb_object_agg(a.path,replace(encode(c.bytes,'base64'),chr(10),'')),'{}'))
    FROM webos_pos.asset_fact a JOIN webos_files.content c USING(digest)
    WHERE (a.subject,a.item,a.shop_slot)=(who,file_id,render_assets.shop_slot)
      AND a.since<=edition AND (a.until IS NULL OR a.until>edition)
$$;

CREATE FUNCTION webos_pos.read_native(who text,file_id uuid,edition bigint) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET jit=off AS $$
DECLARE rows jsonb; layer jsonb:='{}'; depth integer; height integer; doc jsonb;
BEGIN
    SELECT max(cardinality(n.path)),jsonb_agg(jsonb_build_object('path',n.path,'slot',n.slot,'kind',n.kind,
        'value',CASE n.kind WHEN 'money' THEN to_jsonb(trim_scale(n.minor::numeric/100)) ELSE n.value END))
    INTO height,rows FROM webos_pos.field_fact n
    WHERE (n.subject,n.item)=(who,file_id) AND n.since<=edition AND (n.until IS NULL OR n.until>edition);
    IF height IS NULL THEN RAISE EXCEPTION 'Missing accepted Point of Sale edition' USING ERRCODE='WF404'; END IF;
    FOR depth IN REVERSE height..0 LOOP
        WITH nodes AS MATERIALIZED (SELECT * FROM jsonb_to_recordset(rows) AS n(path text[],slot integer,kind text,value jsonb)),
        children AS (
            SELECT n.path[1:depth] AS parent,
                jsonb_object_agg(substr(n.path[depth+1],3),layer->n.path::text) FILTER(WHERE n.slot IS NULL) AS object_members,
                jsonb_agg(layer->n.path::text ORDER BY n.slot) FILTER(WHERE n.slot IS NOT NULL) AS array_members
            FROM nodes n WHERE cardinality(n.path)=depth+1 GROUP BY 1
        )
        SELECT coalesce(jsonb_object_agg(n.path::text,CASE n.kind WHEN 'object' THEN coalesce(c.object_members,'{}')
                 WHEN 'array' THEN coalesce(c.array_members,'[]') ELSE coalesce(n.value,'null') END),'{}')
        INTO layer FROM nodes n LEFT JOIN children c ON c.parent=n.path WHERE cardinality(n.path)=depth;
    END LOOP;
    doc:=(layer->'{}')||webos_pos.render_assets(who,file_id,edition,0);
    IF doc?'shops' THEN
        doc:=jsonb_set(doc,'{shops}',(SELECT coalesce(jsonb_agg(jsonb_set(s.v,'{document}',
            (s.v->'document')||webos_pos.render_assets(who,file_id,edition,s.n::integer)) ORDER BY s.n),'[]')
            FROM jsonb_array_elements(doc->'shops') WITH ORDINALITY s(v,n)));
    END IF;
    RETURN doc;
END
$$;

CREATE FUNCTION webos_pos.write_native(who text,file_id uuid,edition bigint,doc jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog SET jit=off AS $$
BEGIN
    IF EXISTS(SELECT FROM webos_pos.field_fact n WHERE (n.subject,n.item,n.path)=(who,file_id,ARRAY['k:projectId'])
              AND n.until IS NULL AND n.value IS DISTINCT FROM doc->'projectId') THEN
        RAISE EXCEPTION 'Point of Sale project identity cannot change' USING ERRCODE='WF409';
    END IF;
    WITH incoming AS MATERIALIZED (SELECT * FROM webos_pos.field_rows(webos_pos.without_assets(doc))), ended AS (
        UPDATE webos_pos.field_fact n SET until=edition
        WHERE (n.subject,n.item)=(who,file_id) AND n.until IS NULL AND NOT EXISTS(
            SELECT FROM incoming p WHERE p.path=n.path AND (n.slot,n.kind,n.value,n.minor)
                IS NOT DISTINCT FROM (p.slot,p.kind,p.value,p.minor))
        RETURNING n.path
    )
    INSERT INTO webos_pos.field_fact(subject,item,path,since,slot,kind,value,minor)
    SELECT who,file_id,p.path,edition,p.slot,p.kind,p.value,p.minor
    FROM incoming p LEFT JOIN ended e USING(path) WHERE e.path IS NOT NULL OR NOT EXISTS(
        SELECT FROM webos_pos.field_fact n WHERE (n.subject,n.item,n.path)=(who,file_id,p.path) AND n.until IS NULL);
    PERFORM webos_pos.store_assets(who,file_id,edition,doc);
END
$$;

INSERT INTO webos_files.project_codec VALUES('point-of-sale/1-json-1','point-of-sale','webos_pos',
    'write_native','read_native','canonical_register');
INSERT INTO webos_files.project_extension VALUES('.posregister','point-of-sale/1-json-1');
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA webos_pos FROM PUBLIC;
COMMIT;
