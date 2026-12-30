-- 0045 — Offer Master: point the four offers that already have a live-mode Stripe
-- Price at it.
--
-- The active rows still carry the Stripe Prices created while checkout was being
-- built in test mode. A live key cannot use a test-mode Price, so a live checkout
-- needs live Prices. No amount, name, inclusion or offer_code changes here.
--
-- 0044 is reserved by an open branch (inbound IRS fax), so this file is 0045.
-- The other five offers have no live Price yet; 0048 moves them once they do.
--
-- "An offer version is a record" (0012): the current versions are retired, and a
-- copy with the live ids replaces each one. Past orders keep the version and the
-- Price they were created with.
--
-- After applying: npm run verify:prices (with the live key).
-- Rollback: migrations-rollback/0045_offer_master_live_stripe_prices.rollback.sql.

DO $$
DECLARE
  m record;
  old offers%ROWTYPE;
  duplicated integer;
BEGIN
  FOR m IN
    SELECT * FROM (VALUES
      -- offer_code,               from, to,   cents, live product,              live price
      ('EIN_FILING_EXPRESS',       'v2', 'v3', 29900, 'prod_VZutaHVzZ6jIhI',         'price_1UYl43Do01bXdbWSPrIvkZq9'),
      ('FASTTRACK',                'v3', 'v4', 49900, 'prod_VZusSFUmT2BSYj',         'price_1UYl2nDo01bXdbWSsA3cCg50'),
      ('REGISTERED_AGENT_3YR',     'v2', 'v3',  9800, 'prod_VZut4Zog7FWRRM',         'price_1UYl3wDo01bXdbWSyYWsCTyb'),
      ('CREDENTIALS_KIT',          'v1', 'v2',  8900, 'prod_VZut7l6ln4vslY',         'price_1UYl48Do01bXdbWSb6fLJq0x')
    ) AS t(code, from_version, to_version, cents, product_id, price_id)
  LOOP
    IF m.price_id !~ '^price_[A-Za-z0-9]{10,}$' OR m.product_id !~ '^prod_[A-Za-z0-9]{6,}$' THEN
      RAISE EXCEPTION '0045: % has no live Stripe id yet (product %, price %)', m.code, m.product_id, m.price_id;
    END IF;

    SELECT * INTO old FROM offers
     WHERE offer_code = m.code AND status = 'active' FOR UPDATE;
    IF NOT FOUND OR old.offer_version <> m.from_version OR old.unit_amount_cents <> m.cents THEN
      RAISE EXCEPTION '0045: expected active % % at % cents, found % at %',
        m.code, m.from_version, m.cents, old.offer_version, old.unit_amount_cents;
    END IF;

    UPDATE offers SET status = 'retired' WHERE id = old.id;

    INSERT INTO offers
      (offer_code, offer_version, display_name, crm_intent, stripe_product_id, stripe_price_id,
       unit_amount_cents, currency, internal_cost_cents, inclusions, exclusions, sla_clock_start, status, notes)
    VALUES
      (old.offer_code, m.to_version, old.display_name, old.crm_intent, m.product_id, m.price_id,
       old.unit_amount_cents, old.currency, old.internal_cost_cents, old.inclusions, old.exclusions,
       old.sla_clock_start, 'active',
       'Same offer as ' || old.offer_version || ', on its live-mode Stripe Price (migration 0045).');
  END LOOP;

  SELECT count(*) INTO duplicated FROM (
    SELECT offer_code FROM offers WHERE status = 'active' GROUP BY offer_code HAVING count(*) > 1
  ) d;
  IF duplicated > 0 THEN
    RAISE EXCEPTION '0045: % offer_code(s) have more than one active version', duplicated;
  END IF;
END $$;
