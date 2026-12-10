-- A centre keeps every technology it has: unticking one in Masters → Technologies switches it off for that centre (is_active
-- false) instead of removing it, so it stays in the centre's list, unticked, and can be ticked again. Only the ticked (active)
-- ones are offered to the centre's students, on its forms and for its batches. Every link there is now stays ticked.
ALTER TABLE centre_technologies ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
