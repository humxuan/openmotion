# Studio SaaS adapter layer

Fork-only Studio UI lives here so upstream account, entitlement, promotion and provider
components stay nearly untouched.

- Keep new SaaS surfaces (billing, plans, credit packs, order polling, usage ledger,
  invitations, provider BYOK forms) inside this directory.
- Route new pages lazily: add the module path to `LAZY_PAGE_MODULE_PATHS` in
  `studio/src/router/lazyPages.ts`, register metadata in `routeRegistry.ts`, and declare
  semantic paths in `shared/spa-routes.ts` + `createAppRouter.tsx` together.
- Never statically import these modules from `WorkspaceFrame.tsx` or `main.tsx`.
- All copy goes through `useI18n()`; register new translation modules in
  `studio/src/i18n/manifest.ts` with all 10 non-English locales.
- `SaasScaffoldPage.tsx` is the scaffold example entry served at `/saas`.
