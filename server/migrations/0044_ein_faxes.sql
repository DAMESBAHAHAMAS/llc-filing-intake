-- A6Y2-T195: receive the IRS EIN fax at POST /webhooks/telnyx-fax.
--
-- The IRS faxes the EIN back to our Telnyx fax line (+19542506689, Fax
-- Application "DK EIN Fax"). ein/einFaxInbound.ts verifies each Telnyx webhook,
-- keeps the fax PDF here (private, in Postgres, like formation_documents) as
-- unmatched, and alerts Damian. No fax is linked to an order automatically:
-- linking needs Damian's approval (operator link route). Nothing here sends anything to the IRS or to a client, and nothing
-- reads the EIN off the page: a person does.
--
-- Additive except for the orders.ss4_status CHECK, which is dropped and
-- re-created with two more values. Needs 0043 first.

-- 1. Two SS-4 statuses after "signed".
--    awaiting_ein      faxed to the IRS, no EIN yet (set by the outbound fax step,
--                      which is not built yet: nothing in this PR sets it)
--    ein_fax_received  an IRS fax is linked to the order; a person must read it
-- 0043 names this CHECK orders_ss4_status_check explicitly. It is dropped by
-- that exact name, without IF EXISTS: if the name ever differs, this statement
-- fails before anything else runs, instead of leaving the old CHECK in place
-- to reject the two new statuses.
ALTER TABLE orders DROP CONSTRAINT orders_ss4_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_ss4_status_check
  CHECK (ss4_status IS NULL OR ss4_status IN (
    'collecting', 'waiting_on_id_check', 'ready_to_sign', 'signed', 'awaiting_ein', 'ein_fax_received'
  ));

-- 2. One row per Telnyx webhook event (data.id), for de-duplication. Only the
--    event's type, fax id and times are kept: never the payload, which carries
--    a temporary signed media_url and the sender's number.
CREATE TABLE IF NOT EXISTS telnyx_fax_events (
  event_id            text PRIMARY KEY,
  event_type          text NOT NULL,
  fax_id              text,
  occurred_at         timestamptz,
  received_at         timestamptz NOT NULL DEFAULT now(),
  processed_at        timestamptz,
  result              text
);

CREATE INDEX IF NOT EXISTS idx_telnyx_fax_events_fax ON telnyx_fax_events (fax_id);

-- 3. One row per inbound fax (Telnyx fax_id). The PDF is stored here once it is
--    downloaded; its "storage path" is 'ein_faxes/<fax_id>'. The Telnyx
--    media_url is never stored: it expires in about 10 minutes, and a stuck
--    download always asks Telnyx for a fresh one.
--
-- status:
--   receiving          fax.receiving.started seen
--   media_processing   fax.media.processing.started seen
--   pending_download   fax.received seen, PDF not stored yet (the sweeper retries)
--   download_failed    gave up after the retry limit; Damian was alerted once
--   matched            PDF stored and linked to one order, by hand (Damian's approval)
--   unmatched          PDF stored, not linked: every complete fax lands here and
--                      waits for Damian's approval (nothing links automatically)
--   partial            PDF stored, but Telnyx flagged partial_content (or also sent
--                      fax.failed for it): check by hand
--   failed             fax.failed: the fax never arrived complete
CREATE TABLE IF NOT EXISTS ein_faxes (
  fax_id                  text PRIMARY KEY,
  status                  text NOT NULL CHECK (status IN (
                            'receiving', 'media_processing', 'pending_download', 'download_failed',
                            'matched', 'unmatched', 'partial', 'failed')),
  from_number             text,
  to_number               text,
  page_count              integer,
  partial_content         boolean NOT NULL DEFAULT false,
  received_at             timestamptz,
  failure_reason          text,

  -- The stored PDF (private: RLS on, no public URL, operator route only).
  storage_path            text,
  pdf_bytes               bytea,
  byte_size               integer,
  sha256                  text,
  stored_at               timestamptz,

  -- Matching. match_result: 'awaiting_approval' (stored, waiting for Damian)
  -- | 'partial_not_matched' | 'failed_not_matched'
  -- | 'manual' (linked by hand) | 'unlinked' (a wrong link undone by hand;
  -- unlinked_from_order_id keeps the order it was taken off). linked_by /
  -- linked_at record who made the last manual link or unlink, and when.
  order_id                uuid REFERENCES orders (order_id),
  match_result            text,
  match_candidates        integer,
  linked_by               text,
  linked_at               timestamptz,
  unlinked_from_order_id  uuid,

  -- Download retries (bounded; see TELNYX_FAX_SWEEP_INTERVAL_MS).
  download_attempts       integer NOT NULL DEFAULT 0,
  next_attempt_at         timestamptz,
  last_download_error     text,

  -- The copy at Telnyx (DELETE /v2/faxes/{id} after the PDF is stored; retried,
  -- bounded by delete_attempts).
  telnyx_deleted_at       timestamptz,
  telnyx_delete_error     text,
  delete_attempts         integer NOT NULL DEFAULT 0,

  -- The alert to Damian. alerted_at is set only once an alert was delivered;
  -- alert_attempts bounds the retries.
  alerted_at              timestamptz,
  alert_attempts          integer NOT NULL DEFAULT 0,
  -- When the sweeper should next finish this fax's follow-up (alert, Telnyx
  -- delete, or the "never finished arriving" check). NULL: nothing left to do.
  next_followup_at        timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ein_faxes_status ON ein_faxes (status);
CREATE INDEX IF NOT EXISTS idx_ein_faxes_order ON ein_faxes (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ein_faxes_followup ON ein_faxes (next_followup_at);

ALTER TABLE telnyx_fax_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ein_faxes ENABLE ROW LEVEL SECURITY;
