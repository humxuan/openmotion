/**
 * Runtime switches injected by the self-hosted API into `index.html` as
 * `<meta name="openmotion-saas-ui" content="promos=0;one-tap=0">`.
 *
 * Defaults are conservative: promotion/campaign surfaces and one-tap sign-in stay
 * hidden unless the deployment explicitly enables them. Components remain in the
 * bundle (disabled by switch, never deleted) so upstream syncs stay cheap.
 */
export interface SaasUiFlags {
  readonly promos: boolean;
  readonly oneTap: boolean;
  readonly agent: boolean;
  readonly admin: boolean;
  readonly notifications: boolean;
}

function readMetaContent(name: string): string {
  if (typeof document === 'undefined') return '';
  return document.head?.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content?.trim() ?? '';
}

export function readSaasUiFlags(content: string): SaasUiFlags {
  const values = new Map<string, string>();
  for (const entry of content.split(';')) {
    const index = entry.indexOf('=');
    if (index <= 0) continue;
    values.set(entry.slice(0, index).trim(), entry.slice(index + 1).trim());
  }
  return {
    promos: values.get('promos') === '1',
    oneTap: values.get('one-tap') === '1',
    agent: values.get('agent') === '1',
    admin: values.get('admin') === '1',
    notifications: values.get('notifications') === '1',
  };
}

export function saasUiFlags(): SaasUiFlags {
  return readSaasUiFlags(readMetaContent('openmotion-saas-ui'));
}

export function saasPromosEnabled(): boolean {
  return saasUiFlags().promos;
}

export function saasOneTapEnabled(): boolean {
  return saasUiFlags().oneTap;
}

export function saasAgentEnabled(): boolean {
  return saasUiFlags().agent;
}

export function saasAdminEnabled(): boolean {
  return saasUiFlags().admin;
}

export function saasNotificationsEnabled(): boolean {
  return saasUiFlags().notifications;
}

function originOf(raw: string): string {
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : '';
  } catch {
    return '';
  }
}

/** Public origin serving self-hosted media, injected by the API as `openmotion-media-origin`. */
export function saasMediaOrigin(): string {
  return originOf(readMetaContent('openmotion-media-origin'));
}

/** Public origin serving content-addressed CMS files, injected as `openmotion-cms-origin`. */
export function saasCmsOrigin(): string {
  return originOf(readMetaContent('openmotion-cms-origin'));
}
