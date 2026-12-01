BEGIN;
CREATE SCHEMA webos_pos;

CREATE FUNCTION webos_pos.monthly_collections()
RETURNS TABLE(collection text,entry_key text,filename text)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    VALUES ('sales','pos:months:v1','sales'),('drawers','pos:drawers:v1','drawer'),
        ('stockMovements','pos:stock-months:v1','stock'),('stocktakes','pos:stocktake-months:v1','stocktake')
$$;

CREATE FUNCTION webos_pos.legacy_json(raw text) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
BEGIN
    IF raw IS NULL OR NOT (raw IS JSON WITH UNIQUE KEYS) THEN
        RAISE EXCEPTION 'Register storage must contain valid JSON with unique keys' USING ERRCODE='22023';
    END IF;
    RETURN raw::jsonb;
END
$$;

-- The hosted register used to serialize both the backup and its temporary
-- in-memory files. Verify the duplicate values, then retain the backup and
-- the genuinely separate records such as open carts and uploaded photos.
CREATE FUNCTION webos_pos.canonical_shop(doc jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE b jsonb:=doc->'backup'; generated boolean:=coalesce(doc->>'layout'='generated',false);
    entry record; v jsonb; key_field text; month_data record; months jsonb;
    ref jsonb; path text; raw bytea; encoded text; tracked record;
    records jsonb:='[]'; retained_assets jsonb:='[]'; attachments jsonb:='{}';
BEGIN
    IF jsonb_typeof(doc) IS DISTINCT FROM 'object' OR (doc?'layout' AND NOT generated)
       OR b->'app' IS DISTINCT FROM '"point-of-sale"' OR b->'version' IS DISTINCT FROM '1'
       OR jsonb_typeof(b->'settings') IS DISTINCT FROM 'object'
       OR jsonb_typeof(doc->'entries') IS DISTINCT FROM 'array'
       OR jsonb_typeof(doc->'assets') IS DISTINCT FROM 'array'
       OR jsonb_typeof(doc->'files') IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'Invalid local Point of Sale register' USING ERRCODE='22023';
    END IF;
    IF coalesce(b#>>'{settings,currency}','')<>ALL(ARRAY['USD','EUR','GBP','JPY','CAD','AUD','NZD','CHF','SEK','NOK','DKK',
        'PLN','CZK','INR','CNY','KRW','SGD','HKD','AED','SAR','BRL','MXN','ZAR','TRY'])
       OR EXISTS(SELECT FROM unnest(ARRAY['products','categories','taxes','discounts','customers','credit']) k
                 WHERE jsonb_typeof(b->k) IS DISTINCT FROM 'array')
       OR jsonb_array_length(b->'products')>4000 THEN
        RAISE EXCEPTION 'Invalid Point of Sale currency or catalog' USING ERRCODE='22023';
    END IF;
    FOR month_data IN SELECT * FROM webos_pos.monthly_collections() LOOP
        IF jsonb_typeof(b->month_data.collection) IS DISTINCT FROM 'object'
           OR EXISTS(SELECT FROM jsonb_each(b->month_data.collection) m
                     WHERE m.key !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' OR left(m.key,4)='0000' OR jsonb_typeof(m.value)<>'array') THEN
            RAISE EXCEPTION 'Invalid Point of Sale calendar archive' USING ERRCODE='22023';
        END IF;
    END LOOP;
    IF jsonb_array_length(doc->'entries')>40
       OR EXISTS(SELECT FROM jsonb_array_elements(doc->'entries') e WHERE jsonb_typeof(e) IS DISTINCT FROM 'array'
          OR jsonb_array_length(e)<>2 OR jsonb_typeof(e->0) IS DISTINCT FROM 'string'
          OR e->>0 !~ '^pos:[a-z-]+:v1$' OR length(e->>0)>50)
       OR EXISTS(SELECT FROM jsonb_array_elements(doc->'entries') e GROUP BY e->>0 HAVING count(*)>1) THEN
        RAISE EXCEPTION 'Invalid Point of Sale storage keys' USING ERRCODE='22023';
    END IF;
    FOR entry IN SELECT e->>0 AS key,e->1 AS value FROM jsonb_array_elements(doc->'entries') WITH ORDINALITY a(e,n) ORDER BY n LOOP
        IF NOT generated AND jsonb_typeof(entry.value) IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'Legacy register entries must contain JSON strings' USING ERRCODE='22023';
        END IF;
        v:=CASE WHEN generated THEN entry.value ELSE webos_pos.legacy_json(entry.value#>>'{}') END;
        key_field:=split_part(entry.key,':',2);
        SELECT * INTO month_data FROM webos_pos.monthly_collections() m WHERE m.entry_key=entry.key;
        IF FOUND THEN
            SELECT coalesce(jsonb_agg(k ORDER BY k DESC),'[]') INTO months FROM jsonb_object_keys(b->month_data.collection) k;
            IF generated OR v IS DISTINCT FROM months THEN
                RAISE EXCEPTION 'Point of Sale month index differs from its backup' USING ERRCODE='22023';
            END IF;
        ELSIF key_field='settings' THEN
            IF jsonb_typeof(v) IS DISTINCT FROM 'object'
               OR (generated AND v-'pin'<>'{}') OR (NOT generated AND v-'pin' IS DISTINCT FROM b->'settings') THEN
                RAISE EXCEPTION 'Point of Sale settings differ from their backup' USING ERRCODE='22023';
            END IF;
            IF v?'pin' THEN records:=records||jsonb_build_array(jsonb_build_array(entry.key,jsonb_build_object('pin',v->'pin'))); END IF;
        ELSIF key_field=ANY(ARRAY['products','categories','taxes','discounts','customers','credit']) THEN
            IF generated OR v IS DISTINCT FROM b->key_field THEN
                RAISE EXCEPTION 'Point of Sale catalog entry differs from its backup' USING ERRCODE='22023';
            END IF;
        ELSIF key_field=ANY(ARRAY['holds','draft','stocktake','snapshots']) THEN
            records:=records||jsonb_build_array(jsonb_build_array(entry.key,v));
        ELSE
            RAISE EXCEPTION 'Unsupported Point of Sale storage key' USING ERRCODE='22023';
        END IF;
    END LOOP;

    IF EXISTS(SELECT FROM jsonb_array_elements(doc->'assets') a GROUP BY a->>'path' HAVING count(*)>1)
       OR (SELECT count(*) FROM jsonb_object_keys(doc->'files'))<>jsonb_array_length(doc->'assets') THEN
        RAISE EXCEPTION 'Missing or repeated Point of Sale attachment' USING ERRCODE='22023';
    END IF;
    FOR ref IN SELECT a FROM jsonb_array_elements(doc->'assets') WITH ORDINALITY refs(a,n) ORDER BY n LOOP
        path:=ref->>'path';
        IF jsonb_typeof(ref) IS DISTINCT FROM 'object' OR jsonb_typeof(ref->'path') IS DISTINCT FROM 'string'
           OR jsonb_typeof(ref->'size') IS DISTINCT FROM 'number' OR jsonb_typeof(ref->'type') IS DISTINCT FROM 'string'
           OR jsonb_typeof(doc->'files'->path) IS DISTINCT FROM 'string' OR octet_length(path)>220 THEN
            RAISE EXCEPTION 'Invalid Point of Sale attachment reference' USING ERRCODE='22023';
        END IF;
        encoded:=doc->'files'->>path;
        raw:=decode(encoded,'base64');
        IF to_jsonb(octet_length(raw)) IS DISTINCT FROM ref->'size' OR replace(encode(raw,'base64'),chr(10),'')<>encoded THEN
            RAISE EXCEPTION 'Point of Sale attachment differs from its specified bytes' USING ERRCODE='22023';
        END IF;
        SELECT m.collection,parts[2] AS month_key INTO tracked
        FROM regexp_match(path,'^pos-data/(sales|drawer|stock|stocktake)-([0-9]{4}-[0-9]{2})[.]json$') parts
        JOIN webos_pos.monthly_collections() m ON m.filename=parts[1];
        IF FOUND THEN
            IF generated OR webos_pos.legacy_json(convert_from(raw,'UTF8')) IS DISTINCT FROM b->tracked.collection->tracked.month_key THEN
                RAISE EXCEPTION 'Point of Sale monthly file differs from its backup' USING ERRCODE='22023';
            END IF;
        ELSIF path ~ '^pos-data/(product-images/[A-Za-z0-9_-]{1,64}[.]jpg|snapshots/snapshot-[A-Za-z0-9_-]+[.]json)$' THEN
            retained_assets:=retained_assets||jsonb_build_array(ref);
            attachments:=attachments||jsonb_build_object(path,encoded);
        ELSE
            RAISE EXCEPTION 'Unsupported Point of Sale attachment path' USING ERRCODE='22023';
        END IF;
    END LOOP;
    IF NOT generated AND EXISTS(
        SELECT FROM webos_pos.monthly_collections() m CROSS JOIN LATERAL jsonb_each(b->m.collection) j
        WHERE j.value<>'[]' AND NOT (doc->'files')?('pos-data/'||m.filename||'-'||j.key||'.json')) THEN
        RAISE EXCEPTION 'Point of Sale backup has no corresponding monthly file' USING ERRCODE='22023';
    END IF;
    IF EXISTS(SELECT FROM jsonb_array_elements(b->'products') p
              WHERE p->'photo' IS NOT NULL AND p->'photo' NOT IN ('null','false','0','""')
                AND NOT attachments?('pos-data/product-images/'||(p->>'id')||'.jpg')) THEN
        RAISE EXCEPTION 'Missing Point of Sale product photo' USING ERRCODE='22023';
    END IF;
    RETURN doc||jsonb_build_object('layout','generated','entries',records,'assets',retained_assets,'files',attachments);
EXCEPTION WHEN data_exception THEN
    RAISE EXCEPTION 'Invalid Point of Sale register: %',SQLERRM USING ERRCODE='22023';
END
$$;

CREATE FUNCTION webos_pos.canonical_register(doc jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE nested jsonb:=coalesce(doc->'shops','[]'); branch jsonb; profile jsonb; results jsonb:='[]'; root jsonb;
    shop_ids text[]:='{}'; shop_names text[]:='{}'; shop_key text; label text;
BEGIN
    IF doc->'app' IS DISTINCT FROM '"point-of-sale"' OR doc->'version' IS DISTINCT FROM '1'
       OR (doc?'projectId' AND coalesce(doc->>'projectId','') !~ '^[A-Za-z0-9_-]{1,128}$')
       OR jsonb_typeof(nested) IS DISTINCT FROM 'array' OR jsonb_array_length(nested)>100
       OR (nested<>'[]' AND NOT doc?'shop') THEN
        RAISE EXCEPTION 'Invalid Point of Sale project or shop list' USING ERRCODE='22023';
    END IF;
    root:=webos_pos.canonical_shop(doc);
    FOR branch IN SELECT jsonb_build_object('shop',doc->'shop','document',doc) WHERE doc?'shop'
                  UNION ALL SELECT b FROM jsonb_array_elements(nested) b LOOP
        profile:=branch->'shop';
        shop_key:=profile->>'id';
        label:=profile->>'name';
        IF jsonb_typeof(profile) IS DISTINCT FROM 'object' OR coalesce(shop_key,'') !~ '^[A-Za-z0-9_-]{1,128}$'
           OR jsonb_typeof(profile->'name') IS DISTINCT FROM 'string' OR length(btrim(label)) NOT BETWEEN 1 AND 80
           OR label<>btrim(label) OR NOT EXISTS(SELECT FROM pg_timezone_names WHERE name=profile->>'zone')
           OR profile->'currency' IS DISTINCT FROM branch#>'{document,backup,settings,currency}'
           OR shop_key=ANY(shop_ids) OR lower(label)=ANY(shop_names) THEN
            RAISE EXCEPTION 'Invalid or duplicated Point of Sale shop' USING ERRCODE='22023';
        END IF;
        IF cardinality(shop_ids)>0 THEN
            IF jsonb_typeof(branch->'document') IS DISTINCT FROM 'object' OR (branch->'document')?|ARRAY['shop','shops'] THEN
                RAISE EXCEPTION 'Invalid nested Point of Sale register' USING ERRCODE='22023';
            END IF;
            results:=results||jsonb_build_array(jsonb_set(branch,'{document}',webos_pos.canonical_shop(branch->'document')));
        END IF;
        shop_ids:=array_append(shop_ids,shop_key);
        shop_names:=array_append(shop_names,lower(label));
    END LOOP;
    IF doc?'shops' THEN root:=jsonb_set(root,'{shops}',results); END IF;
    RETURN root;
END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA webos_pos FROM PUBLIC;
COMMIT;
