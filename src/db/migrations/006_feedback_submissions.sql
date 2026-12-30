CREATE TABLE IF NOT EXISTS feedback_submissions (
  id UUID PRIMARY KEY,
  public_reference TEXT NOT NULL UNIQUE,
  payload_ciphertext TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new','in_review','resolved','closed')),
  admin_note_ciphertext TEXT,
  submitted_by_firebase_uid TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_feedback_status_created
  ON feedback_submissions(status, created_at DESC);
