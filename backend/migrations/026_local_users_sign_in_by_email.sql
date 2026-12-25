-- 026: local users sign in with their email address instead of a separate user name. A user from
-- before this keeps their old user name as a second way to sign in, so nobody is locked out; new
-- users have none. The first `admin` has no email address until its first sign-in gives one.

alter table local_users alter column user_name drop not null;

-- An email address now belongs to one user. Where several share one, it stays with the user who
-- signs in with it, else with the oldest; the others keep signing in with their user name until an
-- Admin gives them their own.
update local_users
set email = null
from (
  select id, row_number() over (
    partition by lower(email)
    order by (user_name = lower(email)) desc, created_at, id
  ) as place
  from local_users
  where email is not null
) as shared
where local_users.id = shared.id and shared.place > 1;

-- A user name that is an email address becomes the address of a user who has none.
update local_users
set email = user_name
where email is null
  and user_name ~ '^[a-z0-9_+-]+(\.[a-z0-9_+-]+)*@([a-z0-9-]+\.)+[a-z]{2,}$'
  and not exists (select 1 from local_users as other where lower(other.email) = local_users.user_name);

create unique index local_users_email on local_users (lower(email));

alter table local_users
  add constraint local_users_can_sign_in check (email is not null or user_name is not null);
