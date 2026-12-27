import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/I18n';
import { AdminPanel } from './AdminPanel';
import { AgentChatPanel } from './AgentChatPanel';
import { NotificationCenter } from './NotificationCenter';
import {
  saasAdminEnabled, saasAgentEnabled, saasNotificationsEnabled,
} from './flags';
import './saasConsole.css';

interface AccountSummary {
  user?: { displayName?: string | null; email?: string | null };
  activeWorkspace?: { name?: string | null; slug?: string | null; role?: string | null };
  billing?: {
    planCode?: string | null;
    planName?: string | null;
    credits?: { availableCredits?: number | null; balanceCredits?: number | null };
  };
}

function formatCredits(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

/**
 * Self-hosted SaaS console page (`/saas`): workspace/plan/credit overview plus
 * the hosted agent, in-app notifications and administration panels provided
 * by the local SaaS APIs. Existing Studio routing and billing surfaces remain
 * the source of truth for project work.
 */
export function SaasScaffoldPage() {
  const { t } = useI18n();
  const [summary, setSummary] = useState<AccountSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const agentEnabled = saasAgentEnabled();
  const notificationsEnabled = saasNotificationsEnabled();
  const adminEnabled = saasAdminEnabled();

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/motion-api/account/summary', {
          credentials: 'same-origin',
          signal: controller.signal,
        });
        const body = await response.json().catch(() => ({})) as AccountSummary & { error?: string };
        if (!active) return;
        if (!response.ok) {
          setSummaryError(body.error ?? `HTTP ${response.status}`);
          return;
        }
        setSummary(body);
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        setSummaryError(error instanceof Error ? error.message : 'network_error');
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const workspaceName = summary?.activeWorkspace?.name ?? summary?.activeWorkspace?.slug ?? '-';
  const workspaceMeta = [summary?.activeWorkspace?.slug, summary?.activeWorkspace?.role].filter(Boolean).join(' · ');
  const planName = summary?.billing?.planName ?? summary?.billing?.planCode ?? '-';
  const availableCredits = summary?.billing?.credits?.availableCredits;

  return (
    <main className="om-saas-console" data-saas-scaffold="" aria-labelledby="om-saas-console-title">
      <header className="om-card om-saas-hero">
        <div className="om-saas-hero-head">
          <div className="om-saas-hero-copy">
            <span className="om-label">OpenMotion SaaS</span>
            <h1 id="om-saas-console-title" className="om-title">
              {t('Self-hosted SaaS console')}
            </h1>
            <p className="om-muted">
              {t('Manage hosted agent runs, notifications and workspace administration from one place.')}
            </p>
          </div>
          <a className="om-saas-back" href="/">
            {t('Back to Studio')}
          </a>
        </div>
        <div className="om-saas-stats">
          <div className="om-saas-stat">
            <span className="om-label">{t('Current workspace')}</span>
            <strong>{workspaceName}</strong>
            {workspaceMeta ? <span className="om-muted">{workspaceMeta}</span> : null}
          </div>
          <div className="om-saas-stat">
            <span className="om-label">{t('Plan')}</span>
            <strong>{planName}</strong>
          </div>
          <div className="om-saas-stat">
            <span className="om-label">{t('Available credits')}</span>
            <strong>{typeof availableCredits === 'number' ? formatCredits(availableCredits) : '-'}</strong>
          </div>
        </div>
        {summaryError ? (
          <p className="om-muted" role="alert">
            {t('Request failed: {error}', { error: summaryError })}
          </p>
        ) : null}
      </header>

      {(agentEnabled || notificationsEnabled) ? (
        <div className="om-saas-grid">
          {agentEnabled ? (
            <div data-saas-column="agent">
              <AgentChatPanel />
            </div>
          ) : null}
          {notificationsEnabled ? (
            <div data-saas-column="notifications">
              <NotificationCenter />
            </div>
          ) : null}
        </div>
      ) : null}

      {adminEnabled ? <AdminPanel /> : null}

      {!agentEnabled && !notificationsEnabled && !adminEnabled ? (
        <section className="om-card om-card-stack">
          <h2 className="om-subtitle">{t('Self-hosted SaaS console')}</h2>
          <p className="om-muted">{t('SaaS features are currently disabled.')}</p>
        </section>
      ) : null}
    </main>
  );
}
