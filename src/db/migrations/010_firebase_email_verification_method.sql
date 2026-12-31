ALTER TABLE verification_requests
  DROP CONSTRAINT IF EXISTS verification_requests_verification_method_check;

ALTER TABLE verification_requests
  ADD CONSTRAINT verification_requests_verification_method_check
  CHECK (verification_method IN (
    'institutional_email_otp',
    'institutional_email_firebase',
    'manual_institution_review'
  ));
