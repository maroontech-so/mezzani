ALTER TABLE student_signup_challenges
  ADD COLUMN IF NOT EXISTS verification_method TEXT NOT NULL DEFAULT 'otp';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'student_signup_verification_method_check'
  ) THEN
    ALTER TABLE student_signup_challenges
      ADD CONSTRAINT student_signup_verification_method_check
      CHECK (verification_method IN ('otp', 'firebase'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_student_signup_method_pending
  ON student_signup_challenges(verification_method, expires_at)
  WHERE consumed_at IS NULL;
