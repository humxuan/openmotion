import { defineConfig } from 'drizzle-kit';

// SaaS-only schema and migration history live outside the upstream directories so
// upstream `drizzle-kit generate` (drizzle.config.ts) never collides with them.
export default defineConfig({
  schema: './src/db/schema/saas.ts',
  out: './src/db/migrations-saas',
  dialect: 'postgresql',
  strict: true,
  verbose: true,
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
  },
});
