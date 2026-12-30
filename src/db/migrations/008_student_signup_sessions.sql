ALTER TABLE users
  ADD COLUMN IF NOT EXISTS age SMALLINT,
  ADD COLUMN IF NOT EXISTS location TEXT,
  ADD COLUMN IF NOT EXISTS year_of_study SMALLINT,
  ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_age_range_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_age_range_check CHECK (age IS NULL OR age BETWEEN 18 AND 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_year_of_study_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_year_of_study_check CHECK (year_of_study IS NULL OR year_of_study BETWEEN 1 AND 12);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS student_signup_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  email_hash TEXT NOT NULL,
  email_ciphertext TEXT NOT NULL,
  institution_code TEXT NOT NULL REFERENCES institutions(code),
  details_ciphertext TEXT NOT NULL,
  otp_hmac TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  request_ip_hash TEXT,
  verified_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_student_signup_email_created
  ON student_signup_challenges(email_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_student_signup_ip_created
  ON student_signup_challenges(request_ip_hash, created_at DESC)
  WHERE request_ip_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_student_signup_pending
  ON student_signup_challenges(expires_at)
  WHERE consumed_at IS NULL;
