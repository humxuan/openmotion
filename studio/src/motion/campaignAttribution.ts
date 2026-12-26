import { useCallback, useEffect, useState } from 'react';
import { isDesktopApp } from '../utils/platformHost';
import { saasPromosEnabled } from '../saas/flags';
import { deriveOpenDesignPricingOrigin } from '../../../shared/opendesign-urls';
import { resolveDefaultPricingOrigin } from './accountOffer';
import { appendWebAttributionParams, getWebAttribution } from './webAttribution';
import type { ExploreFilters } from './workspacePageRouting';

/**
 * Black Friday campaign links from OpenMotion to the OpenDesign Pricing page.
 *
 * Each link carries the cross-product attribution the Pricing page already reads (`od_entry_id`, `od_entry_source`,
 * `od_entry_at`) and keeps as the first touch through checkout, plus `od_origin=openmotion` and standard UTM fields for
 * the website's session source. The same `entry_id` is reported on the OpenMotion click, so a click can be joined to
 * the Pricing visit and payment that followed it. No account, installation or device data is placed in the address.
 */
export const BLACK_FRIDAY_CAMPAIGN = 'black_friday_2026';

/**
 * When the Year-End top banner campaign shows and campaign fields are attached on links and events.
 * Runs through 2027-01-01 23:59:59 Beijing time (2027-01-02 00:00:00+08:00); the end is also the countdown's end.
 */
export const BLACK_FRIDAY_STARTS_AT = Date.parse('2026-11-21T18:00:00+08:00');
export const BLACK_FRIDAY_ENDS_AT = Date.parse('2027-01-02T00:00:00+08:00');
export function blackFridayActive(now = Date.now()) {
  return saasPromosEnabled() && now >= BLACK_FRIDAY_STARTS_AT && now < BLACK_FRIDAY_ENDS_AT;
}

/**
 * Legacy Explore Black Friday hero takeover is retired: Explore always opens straight into the spotlight cards below.
 */
export const BLACK_FRIDAY_HERO_STARTS_AT = Date.parse('2026-11-25T20:00:00+08:00');
export const BLACK_FRIDAY_HERO_ENDS_AT = Date.parse('2026-12-09T00:00:00+08:00');
export function blackFridayHeroActive(_now = Date.now()) {
  return false;
}

export const COUNTDOWN_CYCLE_SECONDS = 12 * 60 * 60; // 12h rolling cycle anchored at 2026-11-21 18:00 +08:00
export const COUNTDOWN_CYCLE_MS = COUNTDOWN_CYCLE_SECONDS * 1000;

export function readBlackFridayCountdownRemainingMs(now = Date.now(), forcePreview = false): number {
  const totalLeftMs = Math.max(0, BLACK_FRIDAY_ENDS_AT - now);
  if (!forcePreview && totalLeftMs <= 0) return 0;
  const inCycleMs = (((now - BLACK_FRIDAY_STARTS_AT) % COUNTDOWN_CYCLE_MS) + COUNTDOWN_CYCLE_MS) % COUNTDOWN_CYCLE_MS;
  const cycleRemainingMs = COUNTDOWN_CYCLE_MS - inCycleMs;
  return !forcePreview && totalLeftMs > 0 ? Math.min(cycleRemainingMs, totalLeftMs) : cycleRemainingMs;
}

export function readBlackFridayCountdown(now = Date.now()) {
  const remainingMs = readBlackFridayCountdownRemainingMs(now, false);
  if (remainingMs <= 0) {
    return { hours: '00', minutes: '00', seconds: '00', datetime: 'PT00H00M00S' };
  }
  const remaining = Math.floor((remainingMs - 1) / 1000);
  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor((remaining % 3600) / 60);
  const seconds = remaining % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return {
    hours: hh,
    minutes: mm,
    seconds: ss,
    datetime: `PT${hh}H${mm}M${ss}S`,
  };
}

// A dismissed banner stays hidden for the rest of that local calendar day and returns the next day.
const DISMISSED_ON_KEY = 'openmotion.yearend-banner.dismissed-on';
function localDay(now: Date) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
// Kept in memory as well, so a dismissal holds for the day in this page even when storage is unavailable.
let dismissedOnInPage: string | null = null;
export function bannerDismissedToday(now = new Date()) {
  const today = localDay(now);
  if (dismissedOnInPage === today) return true;
  try { return localStorage.getItem(DISMISSED_ON_KEY) === today; } catch { return false; }
}
export function dismissBannerToday(now = new Date()) {
  dismissedOnInPage = localDay(now);
  try { localStorage.setItem(DISMISSED_ON_KEY, dismissedOnInPage); } catch { /* The in-page record still applies. */ }
}
/** Test hook: forget an in-page dismissal. */
export function resetBannerDismissal() { dismissedOnInPage = null; }

/**
 * Re-reads a time-dependent condition every minute, so an open page picks up the campaign start and end and a new day
 * without reloading. React skips the update while the value is unchanged.
 */
export function useMinuteCondition(read: () => boolean) {
  const [value, setValue] = useState(read);
  useEffect(() => {
    setValue(read());
    const timer = window.setInterval(() => setValue(read()), 60_000);
    return () => window.clearInterval(timer);
  }, [read]);
  return [value, setValue] as const;
}
const readBlackFridayActive = () => blackFridayActive();
export const useBlackFridayActive = () => useMinuteCondition(readBlackFridayActive)[0];
export function useExploreCampaign(_filters: ExploreFilters) {
  const expire = useCallback(() => {}, []);
  return { showHero: false, expire };
}
export type ExploreCampaign = ReturnType<typeof useExploreCampaign>;
export const shouldShowBlackFridayBanner = () => blackFridayActive() && !bannerDismissedToday();

/**
 * Where the Pricing entry happened: the top campaign banner, the Explore hero, a model hub promo pill, the header
 * Pricing entry, or the automatic Pricing redirect after a Free/Go Google One Tap sign-in.
 */
export type CampaignEntrySource = 'openmotion_bf_banner' | 'openmotion_bf_hero' | 'openmotion_bf_hub' | 'openmotion_header_pricing' | 'openmotion_onetap';
/**
 * The `od_entry_source` sent for these entries. AMR keeps an attribution only for registered sources, and
 * `openmotion_manage_subscription` is the OpenMotion source it already accepts; an unregistered value would drop the
 * whole attribution, entry id included. Entries are told apart by `utm_medium` and by the OpenMotion click
 * event that carries the same `entry_id`.
 */
export const REGISTERED_ENTRY_SOURCE = 'openmotion_manage_subscription';
const utmMedium: Record<CampaignEntrySource, string> = {
  openmotion_bf_banner: 'banner',
  openmotion_bf_hero: 'hero',
  openmotion_bf_hub: 'model_hub',
  openmotion_header_pricing: 'header',
  openmotion_onetap: 'onetap',
};

export function newCampaignEntryId() {
  return crypto.randomUUID();
}

export function campaignPricingUrl(
  locale: string,
  source: CampaignEntrySource,
  entryId: string,
  at = new Date(),
  campaign = blackFridayActive(at.getTime()),
  pricingBaseUrl?: string | null,
) {
  const baseOrigin = pricingBaseUrl
    ? deriveOpenDesignPricingOrigin({ pricingUrl: pricingBaseUrl })
    : resolveDefaultPricingOrigin();
  const url = new URL(locale.startsWith('zh') ? '/zh/pricing/' : '/pricing/', baseOrigin);
  url.search = new URLSearchParams({
    od_origin: 'openmotion', od_entry_source: REGISTERED_ENTRY_SOURCE, od_entry_id: entryId, od_entry_at: at.toISOString(),
    utm_source: 'openmotion', utm_medium: utmMedium[source], ...(campaign ? { utm_campaign: BLACK_FRIDAY_CAMPAIGN } : {}),
  }).toString();
  return url.toString();
}

/**
 * The Pricing address for a browser entry. In browser cloud mode it goes through same-origin `/auth/upgrade-handoff`
 * so the server inspects the live session when the address is opened and carries a signed-in account into Pricing;
 * `requireAuth` binds the handoff to the account the page expects. Dev and desktop modes open public Pricing directly.
 */
export function campaignPricingHref(
  locale: string,
  source: CampaignEntrySource,
  entryId: string,
  useUpgradeHandoff: boolean,
  signedInBinding?: { requireAuth: boolean; expectedAppUserId?: string | null },
): string {
  const direct = campaignPricingUrl(locale, source, entryId);
  if (!useUpgradeHandoff) return direct;
  const parsedDirect = new URL(direct);
  const params = new URLSearchParams();
  params.set('targetPath', locale.startsWith('zh') ? '/zh/pricing' : '/pricing');
  if (signedInBinding?.requireAuth) {
    params.set('requireAuth', '1');
    if (signedInBinding.expectedAppUserId) {
      params.set('expectedAppUserId', signedInBinding.expectedAppUserId);
    }
  }
  for (const [key, value] of parsedDirect.searchParams.entries()) {
    params.set(key, value);
  }
  const webAttr = getWebAttribution();
  if (webAttr) {
    appendWebAttributionParams(params, { attribution: webAttr });
  }
  const relative = `/auth/upgrade-handoff?${params.toString()}`;
  const baseOrigin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
  return baseOrigin ? new URL(relative, baseOrigin).href : relative;
}

/**
 * In a top-level browser tab, navigate to Pricing in the same tab so the browser Back button returns straight to
 * OpenMotion. In the Electron desktop app or an embedded iframe, open externally in a new window/tab so the app
 * shell stays intact and X-Frame-Options never blocks the Pricing page.
 */
export function pricingLinkTargetProps(): { target?: '_blank'; rel?: 'noopener noreferrer' } {
  if (typeof window === 'undefined') return {};
  if (isDesktopApp() || window.parent !== window) {
    return { target: '_blank', rel: 'noopener noreferrer' };
  }
  return {};
}
