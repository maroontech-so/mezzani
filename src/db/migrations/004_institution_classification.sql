ALTER TABLE institutions
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'public_chartered',
  ADD COLUMN IF NOT EXISTS recognition_status TEXT NOT NULL DEFAULT 'chartered',
  ADD COLUMN IF NOT EXISTS official_website TEXT,
  ADD COLUMN IF NOT EXISTS source_url TEXT;

CREATE INDEX IF NOT EXISTS idx_institutions_kind_name
  ON institutions(kind, name);
