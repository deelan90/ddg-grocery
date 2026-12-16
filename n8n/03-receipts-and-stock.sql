-- ============================================================
-- Double D Grocery :: receipts + out-of-stock corrections
--
-- Adds two things to the existing `grocery` database:
--   1. apply_stock_email()  fixes orders when Coles didn't supply everything
--   2. ingest_receipt()     saves a scanned receipt against your existing products
--
-- Only ADDS tables and functions. It doesn't change existing tables or ingest_order().
-- Safe to run more than once.
-- ============================================================

-- What each Coles confirmation email called each product. The out-of-stock email identifies
-- products by a different number, so this is the bridge between the two emails.
CREATE TABLE IF NOT EXISTS coles_order_products (
    order_number  TEXT NOT NULL,
    part_number   TEXT NOT NULL,
    product_name  TEXT NOT NULL,
    brand         TEXT NOT NULL DEFAULT '',
    size_text     TEXT NOT NULL DEFAULT '',
    product_keys  TEXT[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (order_number, part_number)
);

-- Every correction, with the original line kept so it can be undone.
CREATE TABLE IF NOT EXISTS stock_adjustments (
    adjustment_id   BIGSERIAL PRIMARY KEY,
    order_number    TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('short','substitute')),
    part_number     TEXT NOT NULL,
    for_part        TEXT NOT NULL DEFAULT '',          -- substitute: the product it replaced
    email_name      TEXT NOT NULL,
    ordered         NUMERIC(12,4),
    supplied        NUMERIC(12,4) NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','unmatched','undone')),
    item_id         BIGINT REFERENCES items(item_id),
    old_line        JSONB,                             -- the line as it was before (NULL = there was none)
    total_change    NUMERIC(12,2) NOT NULL DEFAULT 0,
    source_email_id TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    applied_at      TIMESTAMPTZ,
    UNIQUE (order_number, kind, part_number, for_part)
);

CREATE OR REPLACE FUNCTION ddg_norm(t TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
    SELECT btrim(regexp_replace(lower(COALESCE(t,'')), '[^a-z0-9]+', ' ', 'g'));
$$;

-- Find the order line an email product refers to. Returns NULL rather than guess.
CREATE OR REPLACE FUNCTION ddg_match_line(p_order_id BIGINT, p_order_number TEXT, p_part TEXT, p_name TEXT)
RETURNS BIGINT LANGUAGE plpgsql STABLE AS $$
DECLARE v BIGINT[]; cp coles_order_products%ROWTYPE;
BEGIN
    SELECT * INTO cp FROM coles_order_products WHERE order_number = p_order_number AND part_number = p_part;

    -- 1. same product id
    SELECT array_agg(i.item_id) INTO v
    FROM order_line_items l JOIN items i USING (item_id)
    WHERE l.order_id = p_order_id
      AND i.product_key = ANY (COALESCE(cp.product_keys,'{}') || ARRAY['coles:'||p_part, 'COLES-'||p_part]);
    IF cardinality(v) = 1 THEN RETURN v[1]; END IF;

    -- 2. same brand + name as any confirmation email used for this product (Coles renames products)
    SELECT array_agg(DISTINCT i.item_id) INTO v
    FROM order_line_items l JOIN items i USING (item_id)
    JOIN coles_order_products c ON c.part_number = p_part
         AND ddg_norm(i.product_name) = ddg_norm(c.product_name) AND ddg_norm(i.brand) IN (ddg_norm(c.brand), '')
    WHERE l.order_id = p_order_id;
    IF cardinality(v) = 1 THEN RETURN v[1]; END IF;

    -- 3. the email name is "Brand Name Size", and starts with a stored "Brand Name"
    SELECT array_agg(i.item_id) INTO v
    FROM order_line_items l JOIN items i USING (item_id)
    WHERE l.order_id = p_order_id
      AND (ddg_norm(p_name) = ddg_norm(i.product_name)
           OR ddg_norm(p_name) || ' ' LIKE ddg_norm(COALESCE(i.brand,'') || ' ' || i.product_name) || ' %');
    IF cardinality(v) = 1 THEN RETURN v[1]; END IF;
    RETURN NULL;
END $$;

-- Apply whatever is waiting for one order. Returns the number of corrections made.
CREATE OR REPLACE FUNCTION ddg_apply_order_adjustments(p_order_number TEXT)
RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
    v_order_id BIGINT; a stock_adjustments%ROWTYPE; ln order_line_items%ROWTYPE;
    v_item BIGINT; v_price NUMERIC; v_cap NUMERIC; v_delta NUMERIC; n INT := 0; cp coles_order_products%ROWTYPE;
BEGIN
    SELECT order_id INTO v_order_id FROM orders WHERE coles_order_number = p_order_number FOR UPDATE;
    IF v_order_id IS NULL THEN RETURN 0; END IF;       -- order not imported yet: stays pending

    -- 'short' sorts before 'substitute', so the replaced line is corrected first
    FOR a IN SELECT * FROM stock_adjustments
             WHERE order_number = p_order_number AND status IN ('pending','unmatched')
             ORDER BY kind, adjustment_id
    LOOP
        v_item := NULL; v_delta := 0; ln := NULL;
        IF a.kind = 'short' THEN
            v_item := ddg_match_line(v_order_id, p_order_number, a.part_number, a.email_name);
            IF v_item IS NULL THEN
                UPDATE stock_adjustments SET status = 'unmatched' WHERE adjustment_id = a.adjustment_id;
                CONTINUE;
            END IF;
            SELECT * INTO ln FROM order_line_items WHERE order_id = v_order_id AND item_id = v_item;
            IF a.supplied <= 0 THEN
                DELETE FROM order_line_items WHERE line_id = ln.line_id;
                v_delta := -ln.total_item_price;
            ELSIF a.supplied <> ln.quantity THEN
                UPDATE order_line_items
                SET quantity = a.supplied,
                    total_item_price = round(ln.unit_price * a.supplied, 2),
                    normalised_quantity = CASE WHEN ln.quantity > 0 THEN round(ln.normalised_quantity * a.supplied / ln.quantity, 4) END
                WHERE line_id = ln.line_id;
                v_delta := round(ln.unit_price * a.supplied, 2) - ln.total_item_price;
            END IF;
        ELSE
            -- Wait until the product it replaced has been corrected
            SELECT (old_line->>'unit_price')::numeric INTO v_cap FROM stock_adjustments
            WHERE order_number = p_order_number AND kind = 'short' AND part_number = a.for_part AND status = 'applied';
            IF NOT FOUND THEN CONTINUE; END IF;

            SELECT * INTO cp FROM coles_order_products WHERE part_number = a.part_number ORDER BY order_number DESC LIMIT 1;
            SELECT i.item_id INTO v_item
            FROM items i LEFT JOIN order_line_items l USING (item_id) LEFT JOIN orders o USING (order_id)
            WHERE i.product_key = ANY (COALESCE(cp.product_keys,'{}') || ARRAY['coles:'||a.part_number, 'COLES-'||a.part_number])
               OR (cp.part_number IS NOT NULL AND ddg_norm(i.product_name) = ddg_norm(cp.product_name) AND ddg_norm(i.brand) = ddg_norm(cp.brand))
               OR ddg_norm(i.product_name) = ddg_norm(a.email_name)
            GROUP BY i.item_id ORDER BY max(o.order_date) DESC NULLS LAST LIMIT 1;
            IF v_item IS NULL THEN
                INSERT INTO items (product_key, product_name, brand, category)
                SELECT 'COLES-'||a.part_number, a.email_name, '',
                       (SELECT i.category FROM stock_adjustments s JOIN items i USING (item_id)
                        WHERE s.order_number = p_order_number AND s.kind = 'short' AND s.part_number = a.for_part)
                RETURNING item_id INTO v_item;
            END IF;
            -- Coles charges no more than the original item, so cap the price there.
            SELECT l.unit_price INTO v_price FROM order_line_items l JOIN orders o USING (order_id)
            WHERE l.item_id = v_item ORDER BY o.order_date DESC LIMIT 1;
            v_price := LEAST(COALESCE(v_price, v_cap), v_cap);

            SELECT * INTO ln FROM order_line_items WHERE order_id = v_order_id AND item_id = v_item;
            IF ln.line_id IS NULL THEN
                INSERT INTO order_line_items (order_id, item_id, quantity, unit_price, total_item_price, normalised_unit, normalised_quantity)
                SELECT v_order_id, v_item, a.supplied, v_price, round(v_price * a.supplied, 2), i.base_unit, a.supplied * i.pack_size
                FROM items i WHERE i.item_id = v_item;
            ELSE
                UPDATE order_line_items
                SET quantity = ln.quantity + a.supplied,
                    total_item_price = ln.total_item_price + round(v_price * a.supplied, 2),
                    unit_price = round((ln.total_item_price + round(v_price * a.supplied, 2)) / (ln.quantity + a.supplied), 4)
                WHERE line_id = ln.line_id;
            END IF;
            v_delta := round(v_price * a.supplied, 2);
        END IF;

        UPDATE orders SET total_amount = GREATEST(0, total_amount + v_delta) WHERE order_id = v_order_id;
        UPDATE stock_adjustments
        SET status = 'applied', applied_at = now(), item_id = v_item, total_change = v_delta,
            old_line = CASE WHEN ln.line_id IS NULL THEN NULL ELSE to_jsonb(ln) END
        WHERE adjustment_id = a.adjustment_id;
        n := n + 1;
    END LOOP;
    RETURN n;
END $$;

-- Entry point for n8n. kind = 'products' (confirmation email) or 'stock' (out-of-stock email).
CREATE OR REPLACE FUNCTION apply_stock_email(payload JSONB) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE v_no TEXT := payload->>'order_number'; it JSONB; sb JSONB; n INT;
BEGIN
    IF payload->>'kind' = 'error' THEN RAISE EXCEPTION '%', payload->>'message'; END IF;
    IF COALESCE(v_no,'') = '' THEN RAISE EXCEPTION 'No order number in the email'; END IF;

    IF payload->>'kind' = 'products' THEN
        INSERT INTO coles_order_products (order_number, part_number, product_name, brand, size_text, product_keys)
        SELECT v_no, p->>'part_number', p->>'name', COALESCE(p->>'brand',''), COALESCE(p->>'size',''),
               ARRAY(SELECT 'coles:'||x FROM jsonb_array_elements_text(p->'ids') x)
        FROM jsonb_array_elements(payload->'products') p
        WHERE COALESCE(p->>'part_number','') <> ''
        ON CONFLICT (order_number, part_number) DO UPDATE
            SET product_name = EXCLUDED.product_name, brand = EXCLUDED.brand,
                size_text = EXCLUDED.size_text, product_keys = EXCLUDED.product_keys;
    ELSE
        FOR it IN SELECT * FROM jsonb_array_elements(payload->'items') LOOP
            INSERT INTO stock_adjustments (order_number, kind, part_number, email_name, ordered, supplied, source_email_id)
            VALUES (v_no, 'short', it->>'part_number', it->>'name', (it->>'ordered')::numeric, (it->>'supplied')::numeric, payload->>'email_id')
            ON CONFLICT DO NOTHING;
            FOR sb IN SELECT * FROM jsonb_array_elements(COALESCE(it->'substitutes','[]')) LOOP
                CONTINUE WHEN (sb->>'supplied')::numeric <= 0;
                INSERT INTO stock_adjustments (order_number, kind, part_number, for_part, email_name, supplied, source_email_id)
                VALUES (v_no, 'substitute', sb->>'part_number', it->>'part_number', sb->>'name', (sb->>'supplied')::numeric, payload->>'email_id')
                ON CONFLICT DO NOTHING;
            END LOOP;
        END LOOP;
    END IF;

    n := ddg_apply_order_adjustments(v_no);
    RETURN jsonb_build_object('order_number', v_no, 'changed', n,
        'waiting', (SELECT count(*) FROM stock_adjustments WHERE order_number = v_no AND status = 'pending'),
        'unmatched', (SELECT COALESCE(jsonb_agg(email_name),'[]') FROM stock_adjustments WHERE order_number = v_no AND status = 'unmatched'));
END $$;

-- Retry corrections whose order hadn't been imported when the email arrived.
CREATE OR REPLACE FUNCTION retry_stock_adjustments() RETURNS JSONB LANGUAGE sql AS $$
    SELECT jsonb_build_object('changed', COALESCE(sum(ddg_apply_order_adjustments(o)), 0))
    FROM (SELECT DISTINCT order_number AS o FROM stock_adjustments WHERE status IN ('pending','unmatched')) q;
$$;

-- Put one order back exactly as it was:  SELECT undo_stock_adjustments('284391832');
CREATE OR REPLACE FUNCTION undo_stock_adjustments(p_order_number TEXT) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE a stock_adjustments%ROWTYPE; v_order_id BIGINT; n INT := 0;
BEGIN
    SELECT order_id INTO v_order_id FROM orders WHERE coles_order_number = p_order_number;
    FOR a IN SELECT * FROM stock_adjustments WHERE order_number = p_order_number AND status = 'applied'
             ORDER BY kind DESC, adjustment_id DESC LOOP
        DELETE FROM order_line_items WHERE order_id = v_order_id AND item_id = a.item_id;
        IF a.old_line IS NOT NULL THEN
            INSERT INTO order_line_items SELECT * FROM jsonb_populate_record(NULL::order_line_items, a.old_line);
        END IF;
        UPDATE orders SET total_amount = total_amount - a.total_change WHERE order_id = v_order_id;
        UPDATE stock_adjustments SET status = 'undone' WHERE adjustment_id = a.adjustment_id;
        n := n + 1;
    END LOOP;
    RETURN n;
END $$;

-- Save a scanned receipt. Reuses existing products where the app matched one, so a receipt
-- resets the right restock clock instead of creating a near-duplicate product.
CREATE OR REPLACE FUNCTION ingest_receipt(payload JSONB) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
    v_id TEXT := payload->>'id'; v_date DATE := (payload->>'date')::date;
    v_total NUMERIC := round((payload->>'total')::numeric, 2);
    v_dupe TEXT; v_order BIGINT; v_lines JSONB;
BEGIN
    IF COALESCE(v_id,'') = '' OR v_date IS NULL OR v_total IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', 'The receipt needs a date and a total');
    ELSIF v_date > (now() AT TIME ZONE 'Australia/Brisbane')::date THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', 'The receipt date is in the future');
    ELSIF jsonb_array_length(COALESCE(payload->'items','[]')) = 0 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', 'The receipt has no items');
    END IF;

    -- Same id again = a retry from the phone. Same day + same total = the same receipt scanned twice.
    SELECT coles_order_number INTO v_dupe FROM orders
    WHERE coles_order_number = v_id
       OR (NOT COALESCE((payload->>'force')::boolean, FALSE) AND v_total > 0
           AND (order_date AT TIME ZONE 'Australia/Brisbane')::date = v_date AND total_amount = v_total)
    ORDER BY (coles_order_number = v_id) DESC LIMIT 1;
    IF v_dupe IS NOT NULL THEN
        RETURN jsonb_build_object('ok', TRUE, 'duplicate', v_dupe <> v_id, 'existing', v_dupe);
    END IF;

    WITH src AS (
        SELECT r.x, COALESCE(NULLIF((r.x->>'qty')::numeric, 0), 1) AS qty,
               COALESCE((r.x->>'price')::numeric, 0) AS price, r.ord
        FROM jsonb_array_elements(payload->'items') WITH ORDINALITY r(x, ord)
    ), res AS (
        SELECT s.*, m.*
        FROM src s LEFT JOIN LATERAL (
            SELECT i.product_key, i.product_name, i.brand, i.category, i.base_unit, i.pack_size, i.is_impulse
            FROM items i LEFT JOIN order_line_items l USING (item_id) LEFT JOIN orders o USING (order_id)
            WHERE ddg_norm(i.product_name) = ddg_norm(s.x->>'name')
              AND ddg_norm(i.brand) = ddg_norm(s.x->>'brand')
            GROUP BY i.item_id ORDER BY max(o.order_date) DESC NULLS LAST LIMIT 1
        ) m ON TRUE
    ), ln AS (
        SELECT COALESCE(product_key, 'receipt:' || replace(ddg_norm(COALESCE(x->>'brand','') || ' ' || (x->>'name')), ' ', '-')) AS k,
               min(COALESCE(product_name, x->>'name')) AS name, min(COALESCE(brand, x->>'brand', '')) AS brand,
               min(COALESCE(category, x->>'category', 'Pantry')) AS cat,
               min(COALESCE(base_unit, CASE WHEN x->>'unit' = 'kg' THEN 'kg' ELSE 'ea' END)) AS unit,
               min(COALESCE(pack_size, 1)) AS pack, COALESCE(bool_or(is_impulse), FALSE) AS imp,
               sum(qty) AS qty, sum(round(qty * price, 2)) AS tot
        FROM res GROUP BY 1
    )
    SELECT jsonb_agg(jsonb_build_object(
        'product_key', k, 'product_name', name, 'brand', brand, 'category', cat, 'is_impulse', imp,
        'normalised_unit', unit, 'base_unit', unit, 'pack_size', pack, 'quantity', qty,
        'unit_price', round(tot / qty, 4), 'total_item_price', tot, 'normalised_quantity', qty * pack,
        'price_per_normalised_unit', round(tot / NULLIF(qty * pack, 0), 4), 'had_multibuy_discount', FALSE))
    INTO v_lines FROM ln;

    v_order := ingest_order(jsonb_build_object(
        'coles_order_number', v_id, 'order_date', v_date::text || 'T12:00:00+10:00', 'total_amount', v_total,
        'store_branch', COALESCE(payload->>'store','Receipt'), 'source_email_id', 'receipt-scan',
        'timezone', 'Australia/Brisbane', 'line_items', v_lines));
    RETURN jsonb_build_object('ok', TRUE, 'duplicate', FALSE, 'order_id', v_order, 'lines', jsonb_array_length(v_lines));
END $$;
