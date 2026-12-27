import { useI18n } from '../i18n/I18n';
import { AdminPanel } from './AdminPanel';
import { AgentChatPanel } from './AgentChatPanel';
import { NotificationCenter } from './NotificationCenter';
import { saasAdminEnabled, saasAgentEnabled, saasNotificationsEnabled } from './flags';

/**
 * Example entry for the Studio SaaS adapter layer.
 *
 * Upstream account, entitlement and provider surfaces stay untouched; fork-only
 * billing, credit, provider and hosted-agent UI is added under `studio/src/saas/`
 * and lazily routed from here. Later phases replace this scaffold content.
 */
export function SaasScaffoldPage() {
  const { t } = useI18n();
  return (
    <section className="om-empty" aria-labelledby="om-saas-scaffold-title" data-saas-scaffold="">
      <div className="om-card om-card-stack">
        <h1 id="om-saas-scaffold-title" className="om-subtitle">
          {t('Self-hosted workspace')}
        </h1>
        <p className="om-muted">
          {t('The SaaS adapter layer is connected. Billing, provider, and hosted agent surfaces will appear here in later phases.')}
        </p>
      </div>
      {saasNotificationsEnabled() ? <NotificationCenter /> : null}
      {saasAgentEnabled() ? <AgentChatPanel /> : null}
      {saasAdminEnabled() ? <AdminPanel /> : null}
    </section>
  );
}
