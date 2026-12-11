# HiRotoli backend

NestJS backend with separate HTTP API, Socket.IO realtime, and BullMQ worker processes, backed by PostgreSQL and Redis.

Read [the codebase guide](doc/codebase.md) for architecture, modules, workflows, setup and operational limitations, and [the backend review](doc/backend-review.md) for cleanup and validation results.

## Apps

- API: authentication, profiles, chat history, social features, Homes, gifts and admin APIs.
- Realtime: channel, DM, Home and notification Socket.IO gateways.
- Worker: notifications, thought events, and session/message/Home-offer cleanup.

## Local setup

1. Use Node.js 22 and npm. Copy `.env.example` to `.env` and fill in secrets, OAuth configuration, frontend URLs and allowed origins.
2. Run `docker compose -f ../compose.yaml up -d`, or provide PostgreSQL and Redis yourself. Workspace Compose exposes PostgreSQL on 5432 and Redis on **6380**.
3. Install dependencies with `npm.cmd ci` on Windows PowerShell (`npm` on other platforms).
4. Run `npm.cmd run prisma:generate`.
5. Run `npm.cmd run prisma:deploy`, then `npm.cmd exec -- prisma db seed` for reference data. Use `prisma:migrate` when authoring new migrations.
6. Start the API with `npm.cmd run start:api:dev`.

Separate processes:

```bash
npm.cmd run start:api:dev
npm.cmd run start:realtime:dev
npm.cmd run start:worker:dev
```

API defaults to port 3000, realtime to 3001. The worker has no HTTP listener. Frontend and API need different ports on the same host. Existing `start:dev`, `start:dev:realtime` and `start:dev:worker` commands remain available.

## Checks

```bash
npm.cmd run lint
npm.cmd test -- --runInBand
npm.cmd run build
```

Database integration tests use `npm.cmd run test:e2e -- --runInBand`. Set `DATABASE_URL` to a migrated, disposable PostgreSQL database first; the tests create and delete records. See the guide for details.
