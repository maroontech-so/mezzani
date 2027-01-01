ALTER TABLE users
  ADD COLUMN IF NOT EXISTS firebase_email_verified_at TIMESTAMPTZ;

ALTER TABLE users
  DROP CONSTRAINT IF EXISTS users_institutional_email_hash_key;

CREATE UNIQUE INDEX IF NOT EXISTS users_verified_institutional_email_hash_uidx
  ON users(institutional_email_hash)
  WHERE institutional_email_hash IS NOT NULL
    AND institutional_email_verified_at IS NOT NULL;
