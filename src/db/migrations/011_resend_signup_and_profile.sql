ALTER TABLE users
  ADD COLUMN IF NOT EXISTS gender_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS address_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS profile_completed_at TIMESTAMPTZ;

ALTER TABLE student_signup_challenges
  ADD COLUMN IF NOT EXISTS firebase_uid TEXT;

ALTER TABLE verification_documents
  ADD COLUMN IF NOT EXISTS storage_ciphertext TEXT;

CREATE INDEX IF NOT EXISTS idx_student_signup_firebase_uid
  ON student_signup_challenges(firebase_uid, created_at DESC)
  WHERE firebase_uid IS NOT NULL;

UPDATE users
SET profile_completed_at = COALESCE(profile_completed_at, institutional_email_verified_at)
WHERE institutional_email_verified_at IS NOT NULL
  AND verification_status = 'approved'
  AND phone_verified_at IS NOT NULL;
