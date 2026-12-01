BEGIN;

CREATE FUNCTION webos_pos.receipt_rows(backup jsonb)
RETURNS TABLE(month_key text,slot integer,id text,body jsonb)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT m.key,a.n::integer,a.v->>'id',a.v FROM jsonb_each(backup->'sales') m
    CROSS JOIN LATERAL jsonb_array_elements(m.value) WITH ORDINALITY a(v,n)
$$;

CREATE FUNCTION webos_pos.tenders(receipt jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT CASE WHEN (receipt->'payments' IS NULL OR receipt->'payments'='[]') AND jsonb_typeof(receipt->'payment')='object'
        THEN jsonb_build_array((receipt->'payment')||jsonb_build_object('amount',receipt->'total'))
        ELSE receipt->'payments' END
$$;

CREATE FUNCTION webos_pos.receipt_integer(raw jsonb,limit_value bigint) RETURNS bigint
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE n numeric;
BEGIN
    IF jsonb_typeof(raw) IS DISTINCT FROM 'number' THEN
        RAISE EXCEPTION 'Expected an exact Point of Sale integer' USING ERRCODE='22023';
    END IF;
    n:=(raw#>>'{}')::numeric;
    IF n<0 OR n>limit_value OR n<>trunc(n) THEN
        RAISE EXCEPTION 'Invalid Point of Sale integer' USING ERRCODE='22023';
    END IF;
    RETURN n::bigint;
END
$$;

CREATE FUNCTION webos_pos.receipt_quantity(line jsonb) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE qty numeric;
BEGIN
    IF jsonb_typeof(line->'qty') IS DISTINCT FROM 'number'
       OR (line?'unit' AND jsonb_typeof(line->'unit') IS DISTINCT FROM 'string') THEN
        RAISE EXCEPTION 'Expected a Point of Sale quantity and unit' USING ERRCODE='22023';
    END IF;
    qty:=(line->>'qty')::numeric;
    IF qty=0 OR abs(qty)>9007199254740 OR qty<>trunc(qty,CASE WHEN nullif(line->>'unit','') IS NULL THEN 0 ELSE 3 END) THEN
        RAISE EXCEPTION 'Point of Sale quantity is outside its unit precision' USING ERRCODE='22023';
    END IF;
    RETURN qty;
END
$$;

CREATE FUNCTION webos_pos.validate_receipt(r jsonb,month_key text,book_currency text,shop_currency text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE entry jsonb; payments jsonb:=webos_pos.tenders(r); qty numeric; paid numeric:=0; sub_sum numeric:=0;
    discount_sum numeric:=0; tax_sum numeric:=0; total_sum numeric:=0; items numeric:=0;
    amt bigint; sub bigint; disc bigint; tax bigint; tip bigint; price bigint; rate numeric;
    refund boolean:=r->>'type'='refund'; at_ms bigint; direction integer; inclusive boolean;
    date_label text:=r->>'date'; zone text:=r->>'timeZone'; code text:=coalesce(r->>'currency',book_currency);
BEGIN
    IF jsonb_typeof(r) IS DISTINCT FROM 'object' OR jsonb_typeof(r->'id') IS DISTINCT FROM 'string'
       OR r->>'id' !~ '^[A-Za-z0-9_-]{1,128}$' OR coalesce(r->>'type','') NOT IN ('sale','refund')
       OR jsonb_typeof(r->'pricesIncludeTax') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(r->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(r->'lines')=0
       OR jsonb_typeof(r->'taxes') IS DISTINCT FROM 'array'
       OR jsonb_typeof(payments) IS DISTINCT FROM 'array' OR jsonb_array_length(payments)=0
       OR coalesce(date_label,'') !~ '^[0-9]{4}-(0[1-9]|1[0-2])-[0-9]{2}$'
       OR left(date_label,7)<>month_key OR to_char(date_label::date,'YYYY-MM-DD')<>date_label
       OR code<>ALL(ARRAY['USD','EUR','GBP','JPY','CAD','AUD','NZD','CHF','SEK','NOK','DKK','PLN','CZK','INR',
                          'CNY','KRW','SGD','HKD','AED','SAR','BRL','MXN','ZAR','TRY'])
       OR (shop_currency IS NOT NULL AND code<>shop_currency)
       OR (r?'restock' AND (NOT refund OR jsonb_typeof(r->'restock') IS DISTINCT FROM 'boolean'))
       OR (refund AND (NOT r?'refundOf' OR r?'voidedAt' OR r?'refunds'))
       OR (NOT refund AND r?|ARRAY['refundOf','refundOfDate','refundOfNumber']) THEN
        RAISE EXCEPTION 'Invalid Point of Sale receipt, currency or date' USING ERRCODE='22023';
    END IF;
    IF webos_pos.receipt_integer(r->'number',9007199254740991)=0 THEN
        RAISE EXCEPTION 'Point of Sale receipt number must be positive' USING ERRCODE='22023';
    END IF;
    at_ms:=webos_pos.receipt_integer(r->'at',253402300799999);
    IF r?'timeZone' AND (coalesce(zone,'') !~ '^(UTC|[A-Za-z_]+(/[A-Za-z0-9_+.-]+)+)$'
       OR (to_timestamp(at_ms::double precision/1000) AT TIME ZONE zone)::date<>date_label::date) THEN
        RAISE EXCEPTION 'Point of Sale receipt does not match its local day' USING ERRCODE='22023';
    END IF;
    IF r?'voidedAt' AND webos_pos.receipt_integer(r->'voidedAt',253402300799999)<at_ms THEN
        RAISE EXCEPTION 'Point of Sale void precedes the sale' USING ERRCODE='22023';
    END IF;
    direction:=CASE WHEN refund THEN -1 ELSE 1 END;
    inclusive:=(r->>'pricesIncludeTax')::boolean;
    FOR entry IN SELECT value FROM jsonb_array_elements(r->'lines') LOOP
        qty:=webos_pos.receipt_quantity(entry);
        price:=webos_pos.minor_units(entry->'unitPrice');
        sub:=webos_pos.minor_units(entry->'subtotal');
        disc:=webos_pos.minor_units(entry->'discountAmount');
        tax:=webos_pos.minor_units(entry->'tax');
        amt:=webos_pos.minor_units(entry->'total');
        IF jsonb_typeof(entry->'taxRate') IS DISTINCT FROM 'number' THEN
            RAISE EXCEPTION 'Expected the Point of Sale line tax rate' USING ERRCODE='22023';
        END IF;
        rate:=(entry->>'taxRate')::numeric;
        IF jsonb_typeof(entry->'name') IS DISTINCT FROM 'string' OR qty*direction<=0 OR rate<0 OR price<0
           OR least(sub,disc,tax,amt)<0 AND direction=1 OR greatest(sub,disc,tax,amt)>0 AND direction=-1
           OR abs(disc)>abs(sub) OR amt::numeric<>sub::numeric-disc+(CASE WHEN inclusive THEN 0 ELSE tax END)
           OR (inclusive AND abs(tax)>abs(amt))
           OR (NOT refund AND (entry?'refundOfLine' OR round(price*qty)<>sub))
           OR (refund AND entry?'refundedQty') THEN
            RAISE EXCEPTION 'Invalid Point of Sale line price or quantity' USING ERRCODE='22023';
        END IF;
        IF NOT refund AND tax<>(CASE WHEN inclusive THEN sub-disc-round((sub-disc)/(1+rate/100))
                                    ELSE round((sub-disc)*rate/100) END) THEN
            RAISE EXCEPTION 'Point of Sale line tax does not match the taxable amount' USING ERRCODE='22023';
        END IF;
        sub_sum:=sub_sum+sub; discount_sum:=discount_sum+disc; tax_sum:=tax_sum+tax; total_sum:=total_sum+amt;
        items:=items+CASE WHEN nullif(entry->>'unit','') IS NULL THEN qty ELSE direction END;
    END LOOP;
    FOR entry IN SELECT value FROM jsonb_array_elements(payments) LOOP
        amt:=webos_pos.minor_units(entry->'amount');
        tip:=CASE WHEN entry?'tip' THEN webos_pos.minor_units(entry->'tip') ELSE 0 END;
        IF coalesce(entry->>'method','') NOT IN ('cash','card','other','credit') OR amt*direction<0 OR tip<0
           OR (refund AND (tip<>0 OR entry?|ARRAY['tendered','change']))
           OR (entry?'tendered')<>(entry?'change') THEN
            RAISE EXCEPTION 'Invalid Point of Sale tender' USING ERRCODE='22023';
        END IF;
        IF entry?'tendered' AND (entry->>'method'<>'cash' OR webos_pos.minor_units(entry->'change')<0
            OR webos_pos.minor_units(entry->'tendered')::numeric<>amt::numeric+tip+webos_pos.minor_units(entry->'change')) THEN
            RAISE EXCEPTION 'Cash handed over does not balance with change' USING ERRCODE='22023';
        END IF;
        paid:=paid+amt;
    END LOOP;
    IF (sub_sum,discount_sum,tax_sum,total_sum,items,paid) IS DISTINCT FROM (
        webos_pos.minor_units(r->'subtotal')::numeric,webos_pos.minor_units(r->'discountTotal')::numeric,
        webos_pos.minor_units(r->'taxTotal')::numeric,webos_pos.minor_units(r->'total')::numeric,
        CASE WHEN jsonb_typeof(r->'itemCount')='number' THEN (r->>'itemCount')::numeric END,total_sum) THEN
        RAISE EXCEPTION 'Point of Sale receipt totals do not balance with lines and tenders' USING ERRCODE='22023';
    END IF;
EXCEPTION WHEN data_exception THEN
    RAISE EXCEPTION 'Invalid Point of Sale receipt: %',SQLERRM USING ERRCODE='22023';
END
$$;

-- Monetary shares are differences between successive cumulative allocations.
-- div() uses the exact rational amount and rounds half up without float math.
CREATE FUNCTION webos_pos.return_share(cents bigint,prior numeric,current_qty numeric,sold numeric) RETURNS numeric
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT div(2*cents::numeric*current_qty+sold,2*sold)-div(2*cents::numeric*prior+sold,2*sold)
$$;

CREATE FUNCTION webos_pos.validate_returns(backup jsonb) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog SET jit=off AS $$
BEGIN
    IF EXISTS(
        WITH receipts AS MATERIALIZED (SELECT * FROM webos_pos.receipt_rows(backup)), lines AS (
            SELECT r.id AS exchange_id,r.body AS receipt,s.body AS sale,l.entry,
                CASE WHEN jsonb_typeof(l.entry->'refundOfLine')='number' THEN
                    webos_pos.receipt_integer(l.entry->'refundOfLine',2147483647)::integer END AS original_slot
            FROM receipts r LEFT JOIN receipts s ON s.id=r.body->>'refundOf'
            CROSS JOIN LATERAL jsonb_array_elements(r.body->'lines') l(entry) WHERE r.body->>'type'='refund'
        ), offsets AS (
            SELECT l.*,sale->'lines'->original_slot AS original,
                sum(-(entry->>'qty')::numeric) OVER(PARTITION BY sale->>'id',original_slot
                    ORDER BY (receipt->>'number')::bigint ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS returned,
                count(*) OVER(PARTITION BY exchange_id,original_slot) AS peers FROM lines l
        )
        SELECT FROM offsets o WHERE sale IS NULL OR sale->>'type'<>'sale' OR sale?'voidedAt' OR original IS NULL OR peers<>1
           OR (sale->>'number')::bigint>=(receipt->>'number')::bigint OR (sale->>'at')::bigint>(receipt->>'at')::bigint
           OR sale->>'date'>receipt->>'date' OR sale->'number' IS DISTINCT FROM receipt->'refundOfNumber'
           OR sale->'date' IS DISTINCT FROM receipt->'refundOfDate'
           OR coalesce(sale->>'currency',backup#>>'{settings,currency}')<>
              coalesce(receipt->>'currency',backup#>>'{settings,currency}')
           OR sale->'pricesIncludeTax' IS DISTINCT FROM receipt->'pricesIncludeTax'
           OR (entry-ARRAY['qty','subtotal','discountAmount','tax','total','refundOfLine']) IS DISTINCT FROM
              (original-ARRAY['qty','subtotal','discountAmount','tax','total','refundedQty'])
           OR returned>(original->>'qty')::numeric
           OR EXISTS(SELECT FROM unnest(ARRAY['subtotal','discountAmount','tax']) f
                WHERE -webos_pos.minor_units(entry->f)<>webos_pos.return_share(webos_pos.minor_units(original->f),
                    returned+(entry->>'qty')::numeric,returned,(original->>'qty')::numeric))
    ) THEN
        RAISE EXCEPTION 'Point of Sale return differs from its original receipt or remaining amount' USING ERRCODE='22023';
    END IF;
END
$$;

-- Keep one direction of the return relationship. The sale's returned count,
-- reverse references and the refund's original date/number are projections.
CREATE FUNCTION webos_pos.project_receipts(backup jsonb,expand boolean) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog SET jit=off AS $$
    WITH receipts AS MATERIALIZED (SELECT * FROM webos_pos.receipt_rows(backup)), refunds AS MATERIALIZED (
        SELECT body->>'refundOf' AS sale,id,body FROM receipts WHERE body->>'type'='refund'
    ), links AS (
        SELECT sale,jsonb_agg(jsonb_build_object('id',id,'date',body->'date','number',body->'number','total',body->'total')
            ORDER BY (body->>'number')::bigint) AS rows FROM refunds GROUP BY sale
    ), quantities AS (
        SELECT sale,(l->>'refundOfLine')::integer AS line_slot,sum(-(l->>'qty')::numeric) qty
        FROM refunds CROSS JOIN LATERAL jsonb_array_elements(body->'lines') l GROUP BY sale,line_slot
    ), projected AS (
        SELECT r.month_key,r.slot,CASE WHEN r.body->>'type'='refund' THEN
            CASE WHEN expand THEN r.body||jsonb_build_object('refundOfDate',original.body->'date','refundOfNumber',original.body->'number')
                 ELSE r.body-ARRAY['refundOfDate','refundOfNumber'] END
            ELSE (r.body-'refunds')||jsonb_build_object('lines',(
                SELECT jsonb_agg((l.value-'refundedQty')||CASE WHEN expand AND q.qty IS NOT NULL
                    THEN jsonb_build_object('refundedQty',trim_scale(q.qty)) ELSE '{}' END ORDER BY l.n)
                FROM jsonb_array_elements(r.body->'lines') WITH ORDINALITY l(value,n)
                LEFT JOIN quantities q ON (q.sale,q.line_slot)=(r.id,l.n-1)))||
            CASE WHEN expand AND x.rows IS NOT NULL THEN jsonb_build_object('refunds',x.rows) ELSE '{}' END END AS body
        FROM receipts r LEFT JOIN receipts original ON original.id=r.body->>'refundOf'
        LEFT JOIN links x ON x.sale=r.id
    ), months AS (
        SELECT month_key,jsonb_agg(body ORDER BY slot) AS bodies FROM projected GROUP BY month_key
    )
    SELECT jsonb_set(backup,'{sales}',coalesce(jsonb_object_agg(m.key,coalesce(x.bodies,'[]')),'{}'))
    FROM jsonb_object_keys(backup->'sales') m(key) LEFT JOIN months x ON x.month_key=m.key
$$;

CREATE FUNCTION webos_pos.validate_ledger(backup jsonb,shop_currency text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET jit=off AS $$
DECLARE r record; expected jsonb;
BEGIN
    FOR r IN SELECT * FROM webos_pos.receipt_rows(backup) LOOP
        PERFORM webos_pos.validate_receipt(r.body,r.month_key,backup#>>'{settings,currency}',shop_currency);
    END LOOP;
    IF EXISTS(SELECT FROM webos_pos.receipt_rows(backup) GROUP BY id HAVING count(*)>1)
       OR EXISTS(SELECT FROM webos_pos.receipt_rows(backup) GROUP BY body->'number' HAVING count(*)>1)
       OR webos_pos.receipt_integer(backup#>'{settings,nextReceipt}',9007199254740991)<=coalesce(
            (SELECT max((body->>'number')::bigint) FROM webos_pos.receipt_rows(backup)),0) THEN
        RAISE EXCEPTION 'Point of Sale receipt numbers are repeated or out of sequence' USING ERRCODE='22023';
    END IF;
    PERFORM webos_pos.validate_returns(backup);
    expected:=webos_pos.project_receipts(backup,true);
    IF expected IS DISTINCT FROM backup THEN
        RAISE EXCEPTION 'Point of Sale receipt links or returned quantities do not match' USING ERRCODE='22023';
    END IF;
END
$$;

CREATE FUNCTION webos_pos.project_trading_history(doc jsonb,expand boolean,validate boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET jit=off AS $$
DECLARE part record; updated jsonb; path text[]; code text;
BEGIN
    FOR part IN SELECT * FROM webos_pos.shop_documents(doc) LOOP
        path:=CASE WHEN part.slot=0 THEN ARRAY['backup'] ELSE ARRAY['shops',(part.slot-1)::text,'document','backup'] END;
        IF validate THEN
            code:=CASE WHEN part.slot=0 THEN doc#>>'{shop,currency}' ELSE doc#>>ARRAY['shops',(part.slot-1)::text,'shop','currency'] END;
            PERFORM webos_pos.validate_ledger(part.body->'backup',code);
        END IF;
        updated:=webos_pos.project_receipts(part.body->'backup',expand);
        doc:=jsonb_set(doc,path,updated);
    END LOOP;
    RETURN doc;
END
$$;

CREATE FUNCTION webos_pos.write_trading_history(who text,file_id uuid,edition bigint,doc jsonb) RETURNS void
LANGUAGE sql SET search_path=pg_catalog AS $$
    SELECT webos_pos.write_native(who,file_id,edition,webos_pos.project_trading_history(doc,false,true))
$$;

CREATE FUNCTION webos_pos.read_trading_history(who text,file_id uuid,edition bigint) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
    SELECT webos_pos.project_trading_history(webos_pos.read_native(who,file_id,edition),true)
$$;

-- Version 001–002 remained private. The live codec is first installed with
-- this receipt projection; no previously accepted export is reinterpreted.
UPDATE webos_files.project_codec SET writer='write_trading_history',reader='read_trading_history'
    WHERE codec='point-of-sale/1-json-1';
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA webos_pos FROM PUBLIC;
COMMIT;
