-- 027: a local user can have several roles, as a person at a sign-in provider can. Everyone keeps
-- the one role they had.

alter table local_users add column roles text[];
update local_users set roles = array[role];
alter table local_users
  alter column roles set not null,
  drop column role,
  add constraint local_users_roles
    check (cardinality(roles) > 0 and roles <@ array['Admin', 'Modeller', 'Viewer']::text[]);
