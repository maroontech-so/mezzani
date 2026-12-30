ALTER TABLE institutions
  ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'private_chartered';

UPDATE institutions
SET category = 'public_chartered'
WHERE code IN (
  'uon','moi','ku','egerton','jkuat','maseno','mmust','dekut','chuka','tuk','tum',
  'pwani','kisii','uoeld','mmarau','jooust','laikipia','seku','must','mmu','kabianga',
  'karatina','kibabii','rongo','cuk','ttu','mut','embu','machakos','kyu','garissa',
  'alupe','kafu','tmu','tharaka','bomet'
);
