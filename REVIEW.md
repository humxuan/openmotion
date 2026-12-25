# REVIEW.md

High-signal review invariants for OpenMotion pull requests (human or AI).
CI `standalone` (`npm run check`, `typecheck:studio`, `build:studio`,
`Studio regression`, `Cloud backend, security scan & container checks`),
`design:check`, and `verify:export` already verify mechanical lint, routing,
layout, and build checks — do not repeat what green checks prove. Consult
`AGENTS.md` or `CLAUDE.md` sections on demand when verifying a local contract.

## Blocking

1. **Project editing and embedded host contract.**
   <!-- 2026-12-24: docs/product/edit-core.md; openmotion#1357 host-contract FP -->
   Maintain parity between hosted Studio's ordered local `edit-core` queue
   (responsive during pending receipts) and cloud remote MCP `edit-core`
   (identical saved state and undo). Respect pinned embedded Motion host
   contracts — never introduce or recommend browser-only APIs such as
   `window.location.reload()` inside embedded host flows.
2. **Shared capability and Streamable HTTP MCP parity.**
   <!-- 2026-12-24: AGENTS.md#core-capabilities-and-shared-apis; CLAUDE.md -->
   Implement atomic operations once in shared domain services so HTTP APIs,
   in-app Agents, and Streamable HTTP `/mcp` (OAuth 2.1 + PAT) share
   validation, workspace/project/asset IDs, pinned refs/versions, dedup,
   conflict protection, job status, and cancellation. Update the MCP onboarding
   handbook and Export alignment in the same PR when capabilities change.
3. **Studio routing, shell isolation and viewport contract.**
   <!-- 2026-12-24: AGENTS.md & CLAUDE.md — routing, layout & solid surface rules -->
   Synchronize canonical semantic routes across `shared/spa-routes.ts`,
   `createAppRouter.tsx`, `routeRegistry.ts`, and `workspacePageRouting.ts`
   (no new `/?page=` routes, no `/mcp` or backend prefix collisions). Keep
   `WorkspaceFrame.tsx` free of static page, parser-barrel, or locale imports.
   Enforce `--om-desktop-safe-top` / `--om-workspace-top`, `dvh` bounds, and
   solid opaque surfaces (no `backdrop-filter` or frosted glass).
4. **i18n and shared design-system integrity.**
   <!-- 2026-12-24: CLAUDE.md; data/lp-openmotion.json — 43.9% docs/i18n -->
   Register new Studio copy modules in `studio/src/i18n/manifest.ts` with all
   10 non-English locales and intact `{var}` placeholders; avoid static locale
   JSON imports and `locale === 'zh-CN'` copy branches. Edit tokens in
   `packages/design-system/tokens.json` and keep the design-system workbench
   free of Studio or business-module imports.
5. **Security, path confinement and media export lifecycle.**
   <!-- 2026-12-24: data/lp-openmotion.json — 38.3% media/export, 31.6% security -->
   Enforce path confinement on imports, exports, and asset resolution; validate
   external inputs at service boundaries; trace cancellation, partial output
   cleanup, and retry idempotency across media/export jobs.
6. **Install, release and publication boundaries.**
   <!-- 2026-12-24: CLAUDE.md — Cloud MCP default & immutable release series -->
   Keep new Agent onboarding defaulted to hosted Cloud MCP (`/mcp` + OAuth 2.1)
   without silently mixing cloud, local source, and legacy npm setups. Preserve
   immutable historical release snapshots/series and keep changelog or internal
   acceptance material out of published npm tarballs.
7. **Tests and regression discipline.**
   <!-- 2026-12-24: data/lp-openmotion.json — 48.2% tests/CI, 41.9% error/retry -->
   Require behavior fixes to include a falsifiable regression test without
   weakening existing assertions or depending on live external networks.

## Not blocking

Formatting or naming that linters accept, out-of-scope refactors, and
speculative edge cases without a reachable path.
