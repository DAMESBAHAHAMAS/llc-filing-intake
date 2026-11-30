-- A6Y2-T195 step one: the SS-4 section on the order.
--
-- When a held or paid Florida LLC order includes the EIN service, ein/ss4Section.ts
-- assembles the 33 answers IRS Form SS-4 needs (16 from the order and intake, 12
-- standard answers from ein/ss4StandardAnswers.ts, 5 slots the client fills at
-- signing) and keeps them here, on the existing order record. An order without
-- the EIN service keeps ss4_status NULL: it has no SS-4 section.
--
-- No SSN or ITIN is ever stored. Line 7b holds only which kind the client has
-- ('SSN', 'ITIN' or 'Foreign'). No identity document number is stored either:
-- the ID check keeps only its result, who recorded it, when, and the line 7a
-- name it was checked against.
--
-- Additive only. Nothing here sends, faxes or contacts anyone.

-- The answers: a JSON array of 33 objects (key, line, label, category, source, value).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_answers jsonb;

-- collecting -> waiting_on_id_check -> ready_to_sign -> signed. NULL: no SS-4 section.
-- The CHECK is named so later migrations (0044) can drop and re-create it by name.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_status text
  CONSTRAINT orders_ss4_status_check CHECK (ss4_status IS NULL OR ss4_status IN ('collecting', 'waiting_on_id_check', 'ready_to_sign', 'signed'));

-- Why the order is not ready to sign yet (JSON array of plain-language reasons).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_blockers jsonb;

-- Every status change, oldest first: [{"status": "...", "at": "ISO time"}].
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_status_history jsonb;

-- When the answers were last assembled.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_assembled_at timestamptz;

-- The ID check (Damian's condition of service, not an IRS requirement): two
-- unexpired government IDs whose name matches line 7a. Result only.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_id_check_status text
  CHECK (ss4_id_check_status IS NULL OR ss4_id_check_status IN ('passed', 'failed'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_id_check_failure text
  CHECK (ss4_id_check_failure IS NULL OR ss4_id_check_failure IN ('fewer_than_two_ids', 'expired_id', 'name_mismatch'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_id_check_name text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_id_check_by text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ss4_id_check_at timestamptz;

-- The client's acceptance of the linked Client Service Agreement at checkout.
-- Nothing writes these yet: checkout does not show or record the agreement today,
-- so every order stays short of "ready to sign" until it does.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS client_service_agreement_version text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS client_service_agreement_accepted_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_orders_ss4_status ON orders (ss4_status) WHERE ss4_status IS NOT NULL;

COMMENT ON COLUMN orders.ss4_answers IS
  'A6Y2-T195: the 33 IRS Form SS-4 answers, each tagged intake/standard/client with its source. Written only by ein/ss4Section.ts. Never holds an SSN or ITIN: line 7b is the kind only.';
COMMENT ON COLUMN orders.ss4_status IS
  'A6Y2-T195: collecting, waiting_on_id_check, ready_to_sign or signed. NULL means the order has no SS-4 section (no EIN service).';
