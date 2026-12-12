-- 024: local users, for teams that sign in without an OpenID Connect provider (OIDC_ENABLED=false).
-- Each user has one role and a password, kept only as a scrypt hash. The table stays empty while
-- the app signs in with a provider.

create table local_users (
  id uuid primary key,
  -- What the user types to sign in, in lower case, so it is unique whatever the case typed.
  user_name text not null unique,
  -- The name the app shows, and records as the author of changes.
  display_name text not null,
  email text,
  role text not null check (role in ('Admin', 'Modeller', 'Viewer')),
  -- scrypt$<N>$<r>$<p>$<salt>$<hash>, salt and hash base64url. Never the password itself.
  password_hash text not null,
  -- The next sign-in must choose a new password: a new user, the default admin, or a reset.
  must_change_password boolean not null default true,
  disabled boolean not null default false,
  -- Wrong passwords in a row; past the limit the account is locked until locked_until.
  failed_attempts integer not null default 0 check (failed_attempts >= 0),
  locked_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
