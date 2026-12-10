-- Technologies are each centre's own: two centres may each have a technology of the same name (each with its own code), one
-- centre never two (checked when a centre adds one, when its list is saved and when one is renamed:
-- modules/masters/technologies.service.ts). So a technology's name is no longer unique in the whole Technology master; the
-- names of every other list stay unique in their list.
DROP INDEX uq_program_options_name;
CREATE UNIQUE INDEX uq_program_options_name ON program_options (kind, lower(name_en))
  WHERE deleted_at IS NULL AND kind <> 'TECHNOLOGY';
