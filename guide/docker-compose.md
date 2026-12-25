# Run with Docker Compose

For hosts: the quickest way to run SimpleArchitecture, with its own PostgreSQL 17, on one machine. For other container hosts, see [Hosting the image](hosting.md).

## What you need

- A machine with Docker and Docker Compose.
- A domain name for the app, and an https proxy on the machine, such as Caddy or nginx. The app expects to be served at `https://<APP_DOMAIN>`.
- Optional: your own OpenID Connect provider that can send roles or groups in the ID token. Without one, the app keeps its own users. See [With your own provider](#with-your-own-provider).

## Set it up

The repository's `deploy/compose/` folder holds `compose.yaml` and `example.env`. Copy that folder to the server, then:

1. Copy `example.env` to `.env` in the folder and fill in every value: the image version, the port, `APP_DOMAIN`, a database password, a session secret and `INITIAL_ADMIN_PASSWORD`, a first password for the first Admin of 12 characters or more. Keep `.env` private: it holds the secrets. What each app setting means is in [Hosting the image](hosting.md#settings).
2. Start it:

   ```sh
   docker compose up -d
   ```

   The app waits for the database, runs the migrations and then answers `http://127.0.0.1:<APP_PORT>/api/health` with `{"status":"ok"}`.

3. Put an https proxy in front, such as Caddy or nginx, that serves `https://<APP_DOMAIN>`, forwards to `127.0.0.1:<APP_PORT>` and sets `X-Forwarded-For` and `X-Forwarded-Proto`. The port is open to this machine only: never expose it directly (see [Behind the https proxy](hosting.md#behind-the-https-proxy)).

4. Open `https://<APP_DOMAIN>` and enter that first password. The app asks for your full name, your email address and a new password, and you sign in with your email address from then on.
5. Delete the `INITIAL_ADMIN_PASSWORD` line from `.env` and run `docker compose up -d` again. Add your team under **Admin → Users & SSO** (see [The Admin space](admin.md#users)).

A new database starts with [a made-up demo model](admin.md#the-demo-model) to explore.

## The settings file

`example.env` lists every setting, with a placeholder to replace:

| Setting                                                                         | Value                                                                                                                     |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `SIMPLEARCHITECTURE_VERSION`                                                    | The image version to run, such as `1.2.3`: a release, never `latest` (there is none)                                      |
| `APP_PORT`                                                                      | The port on this machine that your https proxy forwards to                                                                |
| `APP_DOMAIN`                                                                    | The domain only, as your https proxy serves it                                                                            |
| `POSTGRES_PASSWORD`                                                             | The database password, for PostgreSQL and the app. Letters and digits only, as it goes into a URL: `openssl rand -hex 32` |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`                           | Commented out. Your provider's issuer, client id and client secret                                                        |
| `SESSION_SECRET`                                                                | At least 32 random characters, not the client secret: `openssl rand -base64 48`                                           |
| `INITIAL_ADMIN_PASSWORD`                                                        | The first password of the first Admin, 12 characters or more. Delete it after the first sign-in                           |
| `OIDC_ROLES_CLAIM`, `OIDC_ROLE_ADMIN`, `OIDC_ROLE_MODELLER`, `OIDC_ROLE_VIEWER` | Commented out. The ID token claim that holds the roles, and the value in it for each role                                 |

Write each value without quotes, and with no comment after it. Compose stops with a message naming any other setting that is missing. The sign-in settings are optional to Compose, because which ones are needed depends on how people sign in: the app checks them instead. If one it needs is missing, the app doesn't start, and `docker compose logs app` names it. The app's `DATABASE_URL` is built from `POSTGRES_PASSWORD`; nothing secret is in `compose.yaml`.

### With your own provider

People can sign in with your OpenID Connect provider instead of the app's own users (see [Sign-in and roles](sign-in.md)). The simplest way is to turn it on in the app, without changing `.env`: see [Turn SSO on in the app](sign-in.md#turn-sso-on-in-the-app).

To set the provider in `.env` instead, no change to `compose.yaml` is needed:

1. Register `https://<APP_DOMAIN>/auth/callback` as the redirect address with your provider.
2. In `.env`, delete the `INITIAL_ADMIN_PASSWORD` line, remove the `#` before the seven `OIDC_` lines at the end and fill them in.
3. Run `docker compose up -d`.

## How it runs

- The app reaches PostgreSQL as `db` on the network Compose makes for this folder, without TLS (`sslmode=disable`): the traffic never leaves the machine. The database's port isn't published.
- The app runs with a read-only file system, no Linux capabilities and no new privileges.
- Both have health checks, and the app starts only once the database is ready.
- The app's port is published on `127.0.0.1` only, for your https proxy.

## Data, backups and upgrades

The data is in the volume `simplearchitecture_db-data`. It survives restarts, upgrades and `docker compose down`; only `docker compose down -v` deletes it.

To back up the database:

```sh
docker compose exec -T db pg_dump -U simplearchitecture simplearchitecture > backup.sql
```

To upgrade, back up the database, read the [release notes](releases/), change `SIMPLEARCHITECTURE_VERSION` in `.env` and run `docker compose up -d` again. There is no downgrade: to go back, restore the backup and start the older version.

PostgreSQL is pinned to version 17. A new major version of PostgreSQL needs a dump and restore.
