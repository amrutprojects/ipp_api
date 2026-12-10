-- Technologies are centre-wise: a centre offers only the technologies chosen for it (centre_technologies); a centre with none
-- offers none (before, none meant every active technology). The technologies there are now are those of SMG-01, which gets
-- every one that is not deleted (switched-off ones stay off), unless it already has a choice of its own. Other centres keep
-- their choice; one without any is given its technologies in the panel (Masters → Technologies). Forms keep what they hold.
INSERT INTO centre_technologies (centre_id, option_id)
SELECT c.id, o.id
FROM centres c
JOIN program_options o ON o.kind = 'TECHNOLOGY' AND o.deleted_at IS NULL
WHERE upper(c.code) = 'SMG-01' AND c.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM centre_technologies t WHERE t.centre_id = c.id)
ON CONFLICT DO NOTHING;
