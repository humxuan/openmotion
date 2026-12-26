/**
 * Drizzle schema aggregator for SaaS-only tables.
 *
 * Later phases add tables in sibling files under `src/db/schema/saas/` and re-export
 * them here. `drizzle.saas.config.ts` points at this file and writes generated SQL to
 * `src/db/migrations-saas/`. Keep upstream business tables in `src/db/schema/index.ts`.
 */
export * from './saas/index.ts';
