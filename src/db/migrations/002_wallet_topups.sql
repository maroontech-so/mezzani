CREATE TABLE IF NOT EXISTS paylix_wallet_topups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  phone_ciphertext TEXT NOT NULL,
  amount_kes BIGINT NOT NULL CHECK (amount_kes BETWEEN 10 AND 250000),
  external_reference TEXT NOT NULL UNIQUE,
  provider_transaction_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','failed','cancelled','reversed','submission_unknown')),
  provider_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_paylix_topups_status ON paylix_wallet_topups(status, created_at DESC);
