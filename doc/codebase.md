# Backend codebase guide

Updated 11 December 2026. This guide describes current source. Older product specifications and progress notes in this directory may describe deferred or superseded features.

## Architecture and folders

The backend is a NestJS modular monolith deployed as three processes sharing feature services and one Prisma schema. It uses TypeScript, NestJS 11, Prisma 6, PostgreSQL, Redis, Socket.IO and BullMQ. `package-lock.json` pins dependencies; use `npm ci` for reproducible installs.

| Path | Responsibility |
| --- | --- |
| `src/apps/api` | HTTP, validation, Helmet, CORS, exception filter and cache warmup |
| `src/apps/realtime` | Socket.IO application and Redis adapter |
| `src/apps/worker` | Background application context and queue consumers |
| `src/modules` | Controllers, DTOs, services, authorization and business rules |
| `src/common` | Shared responses, validation, rate limits, privacy and queue helpers |
| `src/core` | Prisma, Redis, sessions, health checks and request logging |
| `src/config` | Environment-to-configuration mapping |
| `src/realtime` | Gateways, socket auth, presence, rate limits and fanout |
| `src/workers` | Notifications, thought events and cleanup jobs |
| `prisma` | Schema, SQL migrations and reference-data seed |
| `test` | PostgreSQL integration tests and channel load-test script |
| `assets` | Character/world asset manifest and licenses |
| `scratchpad` | Manual maintenance scripts; inspect before executing |

The `@app/*` TypeScript/Jest alias maps to `src/*`. Unit tests sit beside their implementation. Feature modules register their dependencies; `CoreModule` provides shared database, Redis and session services globally.

## Main features

| Modules | Purpose |
| --- | --- |
| `auth`, `integration` | Google/Facebook OAuth, browser account slots, linked sign-ins, JWTs and refresh rotation |
| `users`, `profiles`, `user-settings` | Account deletion, public/private profiles, privacy and preferences |
| `channels`, `direct-messages`, `connections`, `blocks` | Public/membership channels, connected-user DMs, relationships and blocks |
| `thoughts`, `toli` | Thought feeds, interactions, ranking and community membership |
| `characters`, `home` | Characters, home membership/invitations/visits, text chat and LiveKit voice |
| `gifts` | Catalog, coin balances, activity rewards and transactional gift sending |
| `moderation`, `reports`, `admin` | Content checks, reports, permissions/MFA/auditing and operational APIs |
| `notifications` | Preferences, persistence, queue delivery and realtime fanout |

`uploads`, `image-worker` and `moderation-worker` are empty extension points. Upload processing and asynchronous moderation are not implemented. Current moderation runs synchronously; avatars use catalog/provider URLs. These modules are retained because implementing them requires product requirements.

## Important workflows

**Authentication:** Provider callbacks consume one-time Redis OAuth state. Sessions store argon2-hashed refresh tokens; access tokens carry a session ID. Browser refresh tokens use HTTP-only cookies with primary/secondary account slots. Refresh rotation conditionally updates the previous hash to prevent concurrent reuse. HTTP and sockets share `AuthService`; admin sessions add privilege and MFA checks.

**Chat:** HTTP controllers provide history. Socket namespaces `/channels` and `/dm` handle realtime activity. Services enforce membership, connections, blocks, moderation and rate limits before persistence. Voice messages use bounded, validated WAV payloads. Active thumbs-up reactions on existing messages contribute to the recipient's profile total (excluding self-likes); profile visibility defaults to private. Reactions do not award coins. Keep authorization in services when adding another transport.

**Cross-process updates:** API/worker changes publish through `FanoutService`; gateway subscribers emit to user rooms. The Socket.IO Redis adapter coordinates instances. Fanout is best effort: database reads remain authoritative after missed updates. `/home` and `/notifications` are additional namespaces. `CORS_ORIGINS` controls HTTP CORS and browser socket handshakes. Origin-less nonbrowser clients still pass through normal feature authorization.

**Homes:** Policy and membership services enforce audience, blocks, roles and capacity. Transactions/locks protect concurrent admission. Worker cleanup expires invitations and join requests. Missing LiveKit credentials return `VOICE_UNAVAILABLE` for voice tokens. `HOME_SOCIAL_VOICE_ENABLED=false` disables Homes.

**Background work:** Producers enqueue notification and thought-event jobs in BullMQ. Cleanup runs session/profile-visit sweeps every six hours, optional channel/DM retention daily, and Home offer expiry every ten seconds. `MESSAGE_RETENTION_DAYS=0` keeps history; a positive value enables hard deletion. Failed scheduler registration is logged and retried on the next application start.

**Errors and logs:** Controllers normally use the shared response envelope. The API exception filter preserves intentional HTTP errors and retry metadata; unexpected exceptions return a generic message with diagnostic stacks logged server-side. Request logs include status and duration. Invitation credentials are redacted from request paths.

## Setup and commands

1. Use Node.js 22 (review verified with 22.17.0) and npm. On Windows use `npm.cmd` if PowerShell blocks `npm`.
2. Copy `.env.example` to `.env` and fill secrets, frontend URLs and CORS. API and frontend need different ports on the same host. Never commit `.env`.
3. From the backend folder run `docker compose -f ../compose.yaml up -d`, or supply PostgreSQL/Redis. Workspace Compose uses PostgreSQL 16 on 5432 and Redis 7 on host port 6380; standalone Redis commonly uses 6379. Set `REDIS_URL` accordingly.
4. Run `npm.cmd ci`, `npm.cmd run prisma:generate`, then `npm.cmd run prisma:deploy`. Run `npm.cmd exec -- prisma db seed` for reference channels/Tolis. Seeding updates reference data, so run it deliberately on existing environments.
5. Start `start:api:dev`, `start:realtime:dev` and `start:worker:dev` in separate terminals. Each uses its own output directory. Nonwatch `start:api`, `start:realtime` and `start:worker` also use separate directories.

Use `prisma:migrate` to develop schema migrations and `prisma:deploy` to apply committed migrations. Keep schema, SQL and seed changes consistent.

`npm.cmd run build` emits the project under `dist/`, including entry points at `dist/src/apps/{api,realtime,worker}/main.js`. Run compiled entry points with Node for deployment. Avoid shared clean builds while watch processes use output beneath `dist/`.

`npm.cmd run format` formats TypeScript with Prettier and the schema with Prisma's formatter. It writes across the project; prefer formatting changed files for focused work.

To bootstrap an owner, create the user through normal sign-in, then run `npm.cmd run admin:bootstrap-owner -- --user-id <UUID>`. Later promotions require `--approved-by <active-owner-UUID>`. The command prompts and audits the operation.

## Validation

- `npm.cmd run lint`: zero-warning TypeScript lint.
- `npm.cmd test -- --runInBand`: all unit tests, primarily with mocked infrastructure.
- `npm.cmd test -- --runInBand --runTestsByPath src/path/file.spec.ts`: focused regression tests.
- `npm.cmd run build`: compile all applications.
- `npm.cmd run test:e2e -- --runInBand`: PostgreSQL suites covering Home concurrency and visit/privacy behavior. These are service/database tests, not full browser or HTTP end-to-end coverage.

For database tests, explicitly set `DATABASE_URL` to a disposable database and apply migrations first. Tests create/delete their own records and do not require seed data. Never use production.

## Operations and current limits

Set real `JWT_ACCESS_SECRET` and `ADMIN_MFA_ENCRYPTION_KEY` values before production. Configure OAuth callbacks, allowed origins and optional LiveKit/Sentry credentials for the deployment. API defaults to port 3000 and realtime to 3001. The worker does not bind `WORKER_PORT`.

`GET /health` reports `ok` or `degraded` with database/Redis flags, currently using HTTP 200 in both cases. Health monitoring must inspect the body. Database/Redis startup failures are logged; sockets can fall back to local-only delivery. A listening port alone does not prove readiness.

Global HTTP throttling uses default in-process Nest storage; feature-specific Redis limits are shared. Reassess global throttling before scaling API replicas. Fanout is not a durable outbox, and retryable queue deliveries are not universally idempotent. Load, failover, real provider login and LiveKit checks need a deployment environment. See [the review](backend-review.md) for validation scope and follow-ups.
