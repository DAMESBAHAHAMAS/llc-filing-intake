-- 0045 — Offer Master: point every sellable offer at its live-mode Stripe Price.
--
-- The active rows still carry the Stripe Prices created while checkout was being
-- built in test mode. A live key cannot use a test-mode Price, so a live checkout
-- needs live Prices. No amount, name, inclusion or offer_code changes here.
--
-- 0044 is reserved by an open branch (inbound IRS fax), so this file is 0045.
--
-- BEFORE THIS RUNS: five live Prices have to exist first. Each marker below that
-- starts with FILL_ is replaced with the id of a live, one-time USD Price for the
-- amount shown on its line. The migration refuses to run while a marker is left,
-- so applying it early changes nothing.
--
-- PREMIUM is deliberately left alone. Finance-Ready is sold only as the kickoff
-- hold, which charges the three DIY lines; its own Price is never sent to Stripe
-- (offers/financeReadyKickoff.ts, offers/closedOffers.ts).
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
      ('DIY_STATE_FEE',            'v1', 'v2', 12500, 'FILL_PRODUCT_STATE_FEE',      'FILL_PRICE_STATE_FEE'),
      ('DIY_SERVICE_FEE',          'v2', 'v3',   900, 'FILL_PRODUCT_SERVICE_FEE',    'FILL_PRICE_SERVICE_FEE'),
      ('DIY_CERT_OF_STATUS',       'v1', 'v2',   500, 'FILL_PRODUCT_CERT_OF_STATUS', 'FILL_PRICE_CERT_OF_STATUS'),
      ('DIY_CERTIFIED_COPY_ADDON', 'v1', 'v2',  3000, 'FILL_PRODUCT_CERTIFIED_COPY', 'FILL_PRICE_CERTIFIED_COPY'),
      ('EIN_FILING',               'v1', 'v2', 29900, 'FILL_PRODUCT_EIN_STANDARD',   'FILL_PRICE_EIN_STANDARD'),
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
