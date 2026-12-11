# Backend review and cleanup

Reviewed 11 December 2026. Scope: backend architecture, startup/configuration, shared request handling, authentication/session paths, realtime infrastructure, background jobs, feature service patterns, dependencies, documentation, unit coverage and existing database integration suites. The frontend was read only to check error/socket compatibility. No frontend or admin repository files were changed.

This is a source review and tested cleanup, not a claim that every production failure mode or third-party integration has been certified.

## Fixes

| Finding | Change |
| --- | --- |
| Unexpected exceptions exposed raw database/runtime messages to HTTP clients | Return a generic message for unexpected errors while preserving server diagnostics and intentional HTTP codes/retry metadata |
| API requests were logged twice, and one logger exposed admin invitation tokens | Remove bootstrap logging duplication; share path redaction between request middleware and the exception filter, including error response paths |
| HTTP rate limiting ignored Redis expiry errors | Treat expiry failures as unavailable limits instead of allowing a request with an unbounded counter |
| Both limiters destructured missing Redis transaction results | Fail closed with `RATE_LIMIT_UNAVAILABLE` for aborted/incomplete results |
| Socket gateways allowed arbitrary browser origins independently of HTTP CORS | Centralize the configured allowlist in the adapter and enforce it for polling and direct WebSocket handshakes |
| Redis adapter connections survived shutdown or failed startup | Disconnect both owned clients on adapter disposal and when falling back to local sockets |
| Documented development commands did not exist | Add compatible aliases while retaining existing script names |
| Nonwatch app startup shared a clean output directory | Use each app's existing separate TypeScript output configuration |
| Format script sent Prisma schema files to Prettier without a Prisma parser | Use Prisma's formatter for the schema |
| Example Redis port differed from workspace Compose | Document/use host port 6380 in `.env.example` |

Regression coverage exercises unexpected error privacy, invitation-path redaction, retry headers, already-sent responses, limiter failures, Redis adapter lifecycle and socket origin decisions.

## Cleanup and documentation

- Removed `$null`: a tracked file containing only an accidental shell error, with no source references.
- Removed `src/apps/api/main.spec.ts`: a scaffold test containing only `expect(true).toBe(true)`. Meaningful regression tests replace its nominal coverage.
- Removed direct dependencies `@nestjs/passport`, `passport`, `passport-facebook`, `@types/passport-facebook` and `supertest`. Tracked source/tests do not import them; OAuth uses the existing provider implementations. Updated the lockfile; npm removed 34 installed packages including unused transitive dependencies.
- Removed duplicated request logging and per-gateway permissive CORS declarations.
- Updated README and the build-output comment. Added `doc/codebase.md` for architecture, modules, workflows, setup, checks and limitations.
- Marked `doc/project-context.md` as historical and linked the current guide. Preserved old specs, media, licenses, migrations and maintenance scripts because age or lack of imports alone does not prove they are disposable.
- Retained intentional upload/image/moderation module extension points. No new product scope, dependencies, schema changes or framework upgrades were introduced.

## Verification

- Baseline: 67 unit suites / 497 tests, lint and build passed.
- Final unit coverage: 70 suites / 517 tests (one vacuous test removed, 21 regression cases added).
- Zero-warning lint and complete Nest build passed after implementation changes.
- All 36 committed migrations applied successfully to a fresh PostgreSQL 16 database.
- Both database integration suites passed: 11 tests covering Home admission/concurrency, invitations/join requests, profile changes and visit privacy.
- Reference-data seeding completed successfully on that disposable database.
- `git diff --check` passed. Existing migrations and application data were not changed.

Database checks used a separate temporary container/database on host port 55432, not the configured development or production database. Real OAuth, LiveKit and Sentry integrations were not invoked. No capacity/load certification or dependency advisory audit was performed.

## Remaining work

1. **Deployment validation:** Test real OAuth login/link/unlink, LiveKit voice, browser-to-socket flows, queue recovery and multi-instance delivery in staging. The current database suites do not boot full HTTP/socket applications.
2. **Readiness semantics:** `/health` returns HTTP 200 even when dependencies are degraded. Startup also tolerates database/Redis failure. Current probes must inspect the response body; define a separate readiness policy before changing this contract.
3. **Delivery guarantees:** Redis fanout is best effort. Notification/thought-event delivery does not universally deduplicate worker retries. Durable delivery and retry idempotency need explicit product guarantees and database-backed regression tests.
4. **Scaling:** Global Nest HTTP throttling is process-local; feature-specific limits use Redis. Validate replica-level abuse limits and run the existing channel load test against staging before capacity claims.
5. **Configuration/tooling:** Numeric settings are not centrally range-validated. Prisma warns that `package.json#prisma` configuration is deprecated for a future major version; migrate this with a deliberate toolchain upgrade rather than changing framework majors during cleanup.
6. **Deferred features:** Upload/image processing and asynchronous moderation remain unimplemented extension points. Implement only after their requirements are defined.

Before deployment, ensure `CORS_ORIGINS` contains every legitimate browser frontend origin. Previously accepted unlisted socket origins will now be rejected intentionally.
