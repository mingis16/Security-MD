# Runbook

How to set up, run and operate the platform. It grows each phase.

## 1. Developer machine (Windows)

**Requirements**

- Node 24 (see `.nvmrc`).
- pnpm 12 (`npm i -g pnpm`).
- Git.
- Docker Desktop with WSL2.

**Docker Desktop on Windows**

- It needs Windows 11 version 22H2 or newer. Check with `winver`.
- If your build is older (e.g. 21H2 / build 22000), update via **Settings → Windows Update**. This needs about 20 GB of free disk space and a restart.
- Then install Docker Desktop with `winget install Docker.DockerDesktop`, which needs an administrator prompt, and restart.
- Docker plus the images used here need about 6 GB of disk.

**First run**

```bash
cp .env.example .env
pnpm install
pnpm dev:services        # Postgres+PostGIS+Timescale, Redis, MinIO, Mailpit
pnpm db:migrate
pnpm dev                 # api http://localhost:4000 · admin http://localhost:3000
```

**First platform admin (once per environment)**

```bash
pnpm --filter @guardops/api platform:bootstrap -- --email you@example.com --name "Your Name"
```

It prints a one-time password. Sign in at `/platform/login`; MFA setup is required on first sign-in. The script refuses to run if a super admin already exists.

**Where the repo lives:** keep it out of browser-cache folders (`INetCache`) and OneDrive-synced folders. We use `C:\Users\USER\Projects\Security-MD`.

**Local service UIs**

| Service             | URL                                                        |
| ------------------- | ---------------------------------------------------------- |
| API docs (OpenAPI)  | http://localhost:4000/docs                                 |
| Health / readiness  | http://localhost:4000/health · http://localhost:4000/ready |
| Design kit          | http://localhost:3000/dev/ui                               |
| Mailpit (dev email) | http://localhost:8025                                      |
| MinIO console       | http://localhost:9001 (minioadmin / minioadmin)            |

**Reset the dev database:** `pnpm dev:services:down` then `docker volume rm guardops_pgdata`.

## 2. Guard app

- **Phase 0 (Expo Go):** run `pnpm --filter @guardops/guard dev`, then scan the QR code with the Expo Go app. The phone and PC must be on the same Wi-Fi network. If they aren't, use `npx expo start --tunnel`.
- **From Phase 3 (EAS dev builds):** instructions will be added here. They will cover `eas build --profile development --platform android` and installing the APK on a test phone.

## 3. Production

- **Start:** one VPS running Docker Compose, with nightly `pg_dump` backups to object storage.
- **Scale path:**
  - Managed Postgres with TimescaleDB.
  - N stateless api/worker replicas behind a load balancer.
  - Managed Redis.
- Documented fully in Phase 10, including `docker-compose.prod.example.yml` and the backup/restore drill.

### Database roles

The `infra/docker/initdb/01-roles.sh` script creates these in dev. In production, create them once as a superuser, with strong passwords from your secret store.

| Role                | Used by                             | Notes                                         |
| ------------------- | ----------------------------------- | --------------------------------------------- |
| `guardops_migrator` | `pnpm db:migrate` only              | Owns the schema                               |
| `guardops_app`      | API, worker (tenant scope)          | `NOSUPERUSER NOBYPASSRLS`. RLS always applies |
| `guardops_platform` | Platform console, cross-tenant jobs | `BYPASSRLS`. Every use is audit-logged        |

Extensions are created by a superuser before the first migration: `postgis`, `timescaledb` and `pgcrypto`.

### Auth secrets (production)

- `AUTH_JWT_SECRET` and `AUTH_DATA_KEY`: 32+ random characters each, and different from each other. The API refuses to start in production with the dev values.
- `AUTH_DATA_KEY` encrypts MFA secrets and keys the sign-in lookup table. **Rotating it logs out everyone and breaks MFA enrolment**, so plan a migration first.
- Serve the admin app and the API over HTTPS. `COOKIE_SECURE` defaults to on in production; set `COOKIE_DOMAIN` when they live on sibling sub-domains.
