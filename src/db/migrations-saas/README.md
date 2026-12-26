# SaaS migrations

Independent Drizzle migration sequence for fork-only (SaaS) tables. It never shares
numbers, snapshots, or journal entries with upstream `src/db/migrations/`.

## Rules

- Generate only with `npx drizzle-kit generate --config drizzle.saas.config.ts`.
  That config reads `src/db/schema/saas.ts` and writes here.
- Never place SaaS migrations in `src/db/migrations/`, and never edit upstream SQL files.
- `src/db/migrate.ts` applies this folder as a second pass after upstream migrations,
  using its own tracking table `__drizzle_migrations_saas`.
- While `meta/_journal.json` has no entries the second pass is skipped, so an empty
  sequence is a no-op and requires no database touch.
- Migrations must be additive and forward-only. Destructive changes need a separate
  data migration and a documented rollback plan.
