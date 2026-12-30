ALTER TABLE donations
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_donations_idempotency_key
  ON donations(idempotency_key)
  WHERE idempotency_key IS NOT NULL;
