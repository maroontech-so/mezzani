ALTER TABLE paylix_wallet_topups
  ADD COLUMN IF NOT EXISTS wallet TEXT NOT NULL DEFAULT 'payout';

ALTER TABLE paylix_wallet_topups
  DROP CONSTRAINT IF EXISTS paylix_wallet_topups_wallet_check;

ALTER TABLE paylix_wallet_topups
  ADD CONSTRAINT paylix_wallet_topups_wallet_check CHECK (wallet IN ('payout','service'));

ALTER TABLE paylix_wallet_topups
  DROP CONSTRAINT IF EXISTS paylix_wallet_topups_status_check;

ALTER TABLE paylix_wallet_topups
  ADD CONSTRAINT paylix_wallet_topups_status_check
  CHECK (status IN ('pending','processing','pending_review','completed','failed','cancelled','reversed','submission_unknown'));

ALTER TABLE finance_incidents
  ADD COLUMN IF NOT EXISTS resolution_note TEXT,
  ADD COLUMN IF NOT EXISTS resolved_by_firebase_uid TEXT;
