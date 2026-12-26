/**
 * Self-hosted site URLs for account, console and pricing links.
 *
 * Deployments derive every link from their own public origin. The constants below are
 * the last-resort local fallback used by tooling and tests; production API wiring
 * always passes `APP_PUBLIC_ORIGIN` / `SITE_ORIGIN` explicitly.
 */
export const DEFAULT_OPENDESIGN_ORIGIN = 'http://127.0.0.1:4173';
export const DEFAULT_OPENDESIGN_CONSOLE_URL = `${DEFAULT_OPENDESIGN_ORIGIN}/settings/subscription`;
export const DEFAULT_OPENDESIGN_PRICING_URL = `${DEFAULT_OPENDESIGN_ORIGIN}/settings/subscription`;

function parseSafeHttpUrl(raw?: string | null): URL | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Kept for callers that used hostname derivation. Self-hosted deployments never map
 * to another domain, so the neutral fallback origin is returned.
 */
export function deriveOpenDesignOriginFromHostname(_hostname?: string | null): string {
  return DEFAULT_OPENDESIGN_ORIGIN;
}

export function deriveOpenDesignConsoleUrlFromOrigin(originOrUrl?: string | null): string {
  const parsed = parseSafeHttpUrl(originOrUrl);
  if (!parsed) return DEFAULT_OPENDESIGN_CONSOLE_URL;
  return `${parsed.origin}/settings/subscription`;
}

export function deriveOpenDesignPricingOrigin(options: {
  pricingUrl?: string | null;
  consoleUrl?: string | null;
  currentOrigin?: string | null;
} = {}): string {
  const pricing = parseSafeHttpUrl(options.pricingUrl);
  if (pricing) return pricing.origin;
  const consoleBase = parseSafeHttpUrl(options.consoleUrl);
  if (consoleBase) return consoleBase.origin;
  const current = parseSafeHttpUrl(options.currentOrigin);
  if (current) return current.origin;
  return DEFAULT_OPENDESIGN_ORIGIN;
}
