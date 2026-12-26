-- A test sign-in with the draft that worked: which draft (`tested_id`), when, and who signed in at
-- the provider. It counts only while `tested_id` equals `draft_id`. An older instance, during a
-- rolling upgrade, replaces the draft without knowing these columns: the new draft's id then differs,
-- so it isn't taken for tested. No check ties them to the draft, as that would refuse its change.
alter table sso_settings
  add column tested_id uuid,
  add column tested_at timestamptz,
  add column tested_as text;
