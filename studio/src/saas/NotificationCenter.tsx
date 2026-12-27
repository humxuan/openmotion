import { useCallback, useEffect, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { useI18n } from '../i18n/I18n';

interface NotificationItem {
  id: string;
  type: string;
  title: string;
  body: string | null;
  payload: Record<string, unknown>;
  readAt: string | null;
  createdAt: string;
}

interface Preference {
  category: string;
  emailEnabled: boolean;
  inAppEnabled: boolean;
  transactional: boolean;
}

const CATEGORY_LABELS: Record<string, string> = {
  renewal_reminder: 'Renewal reminders',
  credits_low: 'Low credit alerts',
  credit_expiry: 'Credit expiry reminders',
};

async function readResponse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * In-app notification center (bell list) with per-user email/in-app preference
 * toggles for non-transactional categories. Uses the local `/motion-api/notifications`
 * endpoints and the existing Studio session cookie.
 */
export function NotificationCenter() {
  const { t } = useI18n();
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [preferences, setPreferences] = useState<Preference[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [listRes, prefsRes] = await Promise.all([
        fetch('/motion-api/notifications?limit=20', { credentials: 'same-origin' }),
        fetch('/motion-api/notifications/preferences', { credentials: 'same-origin' }),
      ]);
      const listBody = await readResponse(listRes);
      if (!listRes.ok) {
        setError(typeof listBody.error === 'string' ? listBody.error : `HTTP ${listRes.status}`);
        return;
      }
      setItems(Array.isArray(listBody.notifications) ? listBody.notifications as NotificationItem[] : []);
      setUnreadCount(typeof listBody.unreadCount === 'number' ? listBody.unreadCount : 0);
      if (prefsRes.ok) {
        const prefsBody = await readResponse(prefsRes);
        setPreferences(Array.isArray(prefsBody.preferences) ? prefsBody.preferences as Preference[] : []);
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'network_error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const markRead = async (id: string) => {
    try {
      const response = await fetch(`/motion-api/notifications/${encodeURIComponent(id)}/read`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      const body = await readResponse(response);
      if (!response.ok) {
        setError(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`);
        return;
      }
      const readAt = new Date().toISOString();
      setItems(previous => previous.map(item => (item.id === id ? { ...item, readAt } : item)));
      if (typeof body.unreadCount === 'number') setUnreadCount(body.unreadCount);
    } catch (markError) {
      setError(markError instanceof Error ? markError.message : 'network_error');
    }
  };

  const markAllRead = async () => {
    try {
      const response = await fetch('/motion-api/notifications/read-all', {
        method: 'POST',
        credentials: 'same-origin',
      });
      const body = await readResponse(response);
      if (!response.ok) {
        setError(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`);
        return;
      }
      const readAt = new Date().toISOString();
      setItems(previous => previous.map(item => (item.readAt ? item : { ...item, readAt })));
      setUnreadCount(typeof body.unreadCount === 'number' ? body.unreadCount : 0);
    } catch (markError) {
      setError(markError instanceof Error ? markError.message : 'network_error');
    }
  };

  const updatePreference = async (category: string, patch: Partial<Pick<Preference, 'emailEnabled' | 'inAppEnabled'>>) => {
    const current = preferences.find(item => item.category === category);
    if (!current) return;
    const next = preferences.map(item => (item.category === category ? { ...item, ...patch } : item));
    setPreferences(next);
    setSaved(false);
    try {
      const response = await fetch('/motion-api/notifications/preferences', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preferences: [{ category, emailEnabled: current.emailEnabled, inAppEnabled: current.inAppEnabled, ...patch }],
        }),
      });
      const body = await readResponse(response);
      if (!response.ok) {
        setError(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`);
        setPreferences(preferences);
        return;
      }
      setSaved(true);
    } catch (saveError) {
      setPreferences(preferences);
      setError(saveError instanceof Error ? saveError.message : 'network_error');
    }
  };

  return (
    <section className="om-card om-card-stack" data-saas-notifications="" aria-labelledby="om-saas-notifications-title">
      <div className="om-settings-row">
        <h2 id="om-saas-notifications-title" className="om-subtitle">{t('Notifications')}</h2>
        <div className="om-settings-row">
          <span className="om-muted">{t('Unread notifications: {count}', { count: String(unreadCount) })}</span>
          <Button variant="ghost" className="om-button h-auto" type="button" disabled={loading} onClick={() => void load()}>
            {t('Refresh panel')}
          </Button>
          <Button variant="ghost" className="om-button h-auto" type="button" disabled={unreadCount === 0} onClick={() => void markAllRead()}>
            {t('Mark all as read')}
          </Button>
        </div>
      </div>
      {error ? <p role="alert">{t('Request failed: {error}', { error })}</p> : null}
      {items.length === 0 ? (
        <p className="om-muted">{t('No notifications yet.')}</p>
      ) : (
        <ul className="om-card-stack">
          {items.map(item => (
            <li key={item.id} className="om-card">
              <div className="om-settings-row">
                <strong>{item.title}</strong>
                {item.readAt ? null : (
                  <Button variant="ghost" className="om-button h-auto" type="button" onClick={() => void markRead(item.id)}>
                    {t('Mark as read')}
                  </Button>
                )}
              </div>
              {item.body ? <p className="om-muted">{item.body}</p> : null}
            </li>
          ))}
        </ul>
      )}
      <div className="om-card-stack">
        <h3 className="om-label">{t('Notification preferences')}</h3>
        {preferences.map(pref => (
          <div key={pref.category} className="om-settings-row">
            <span>{t(CATEGORY_LABELS[pref.category] ?? pref.category)}</span>
            <div className="om-settings-row">
              <label>
                <input
                  type="checkbox"
                  checked={pref.emailEnabled}
                  onChange={event => void updatePreference(pref.category, { emailEnabled: event.target.checked })}
                />
                {' '}{t('Notification channel: Email')}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={pref.inAppEnabled}
                  onChange={event => void updatePreference(pref.category, { inAppEnabled: event.target.checked })}
                />
                {' '}{t('Notification channel: In-app')}
              </label>
            </div>
          </div>
        ))}
        {saved ? <p className="om-muted" role="status">{t('Notification preferences saved')}</p> : null}
      </div>
    </section>
  );
}
