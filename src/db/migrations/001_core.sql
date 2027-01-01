CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firebase_uid TEXT NOT NULL UNIQUE,
  email TEXT,
  firebase_email_verified_at TIMESTAMPTZ,
  display_name TEXT,
  public_handle TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'student' CHECK (role IN ('student','admin')),
  institutional_email_ciphertext TEXT,
  institutional_email_hash TEXT,
  institutional_domain TEXT,
  institutional_email_verified_at TIMESTAMPTZ,
  phone_ciphertext TEXT,
  institution_code TEXT,
  campus_label TEXT,
  verification_status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (verification_status IN ('not_started','email_pending','email_verified','document_submitted','ocr_processing','pending_manual_review','approved','rejected','expired','reconsideration_requested')),
  verified_at TIMESTAMPTZ,
  verified_until TIMESTAMPTZ,
  helb_delayed BOOLEAN NOT NULL DEFAULT FALSE,
  cooking_restricted BOOLEAN NOT NULL DEFAULT FALSE,
  support_requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS institutions (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  domains TEXT[] NOT NULL DEFAULT '{}',
  aliases TEXT[] NOT NULL DEFAULT '{}',
  registration_patterns TEXT[] NOT NULL DEFAULT '{}',
  verification_validity_months INTEGER NOT NULL DEFAULT 6 CHECK (verification_validity_months BETWEEN 1 AND 12),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_otp_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email_hash TEXT NOT NULL,
  institution_code TEXT NOT NULL REFERENCES institutions(code),
  otp_hmac TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_email_otp_user_created ON email_otp_challenges(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS privacy_consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  accepted BOOLEAN NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip_hash TEXT,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS verification_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  institution_code TEXT NOT NULL REFERENCES institutions(code),
  identity_fingerprint TEXT NOT NULL,
  fingerprint_key_version TEXT NOT NULL DEFAULT 'v1',
  declared_name TEXT NOT NULL,
  document_type TEXT NOT NULL CHECK (document_type IN ('student_id','portal_header')),
  status TEXT NOT NULL CHECK (status IN ('pending_manual_review','approved','rejected','expired')),
  ocr_outcome TEXT NOT NULL DEFAULT 'not_run',
  ocr_confidence NUMERIC(5,2),
  ocr_reason_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
  reviewer_uid TEXT,
  reviewer_notes TEXT,
  consent_policy_version TEXT NOT NULL,
  consent_accepted_at TIMESTAMPTZ NOT NULL,
  is_adult BOOLEAN NOT NULL,
  verified_until TIMESTAMPTZ,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_verification_identity_active
  ON verification_requests(identity_fingerprint)
  WHERE status IN ('pending_manual_review','approved');
CREATE INDEX IF NOT EXISTS idx_verification_queue ON verification_requests(status, created_at);

CREATE TABLE IF NOT EXISTS verification_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL UNIQUE REFERENCES verification_requests(id) ON DELETE CASCADE,
  storage_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  purge_after TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('asset','liability','revenue','expense','equity')),
  owner_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_user_wallet ON ledger_accounts(owner_user_id) WHERE owner_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ledger_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  description TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id UUID NOT NULL REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
  account_id UUID NOT NULL REFERENCES ledger_accounts(id) ON DELETE RESTRICT,
  side TEXT NOT NULL CHECK (side IN ('debit','credit')),
  amount_kes BIGINT NOT NULL CHECK (amount_kes > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ledger_account_entries ON ledger_entries(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_tx_entries ON ledger_entries(transaction_id);

CREATE TABLE IF NOT EXISTS donations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  donor_phone_ciphertext TEXT NOT NULL,
  amount_kes BIGINT NOT NULL CHECK (amount_kes BETWEEN 100 AND 250000),
  currency TEXT NOT NULL DEFAULT 'KES',
  allocation_preference TEXT NOT NULL DEFAULT 'equal_pool' CHECK (allocation_preference IN ('equal_pool','weighted_random')),
  provider TEXT NOT NULL DEFAULT 'paylix',
  provider_transaction_id TEXT UNIQUE,
  external_reference TEXT NOT NULL UNIQUE,
  mpesa_receipt TEXT,
  provider_fee_kes BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','failed','cancelled','reversed')),
  provider_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_donations_status_created ON donations(status, created_at DESC);

CREATE TABLE IF NOT EXISTS payouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  phone_ciphertext TEXT NOT NULL,
  amount_kes BIGINT NOT NULL CHECK (amount_kes BETWEEN 10 AND 70000),
  provider TEXT NOT NULL DEFAULT 'paylix',
  provider_transaction_id TEXT UNIQUE,
  external_reference TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','pending','processing','pending_review','completed','failed','cancelled','submission_unknown','reversed')),
  provider_fee_kes BIGINT NOT NULL DEFAULT 0,
  provider_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_payouts_user_created ON payouts(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  provider_transaction_id TEXT,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS finance_incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type TEXT NOT NULL,
  source_id UUID,
  incident_type TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_firebase_uid TEXT,
  action TEXT NOT NULL,
  subject_type TEXT,
  subject_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
