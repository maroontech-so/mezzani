ALTER TABLE verification_requests
  ADD COLUMN IF NOT EXISTS verification_method TEXT NOT NULL DEFAULT 'institutional_email_otp'
  CHECK (verification_method IN ('institutional_email_otp','manual_institution_review'));

CREATE INDEX IF NOT EXISTS idx_verification_method_status
  ON verification_requests(verification_method,status,created_at DESC);
