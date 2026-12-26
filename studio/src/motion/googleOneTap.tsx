import { useEffect, useRef, useState } from 'react';
import {
  isOneTapHttpStatus,
  isOneTapUpstreamFailureReason,
  ONE_TAP_CHALLENGE_TTL_SEC,
  type OneTapRequestFailureReason,
} from '../../../shared/one-tap-diagnostics';
import { normalizeDesktopHandoffPlanTier } from '../../../shared/desktop-auth-handoff';
import { isDesktopApp } from '../utils/platformHost';
import { isOdSilentSignInOptedOut } from './odSilentSignIn';
import type { CloudAccountSummary } from './AccountSettings';
import { campaignPricingHref, newCampaignEntryId } from './campaignAttribution';
import { clearPrivateSwrCache } from './swrCache';
import { trackMotion } from './tracking';
import { syncMotionTrackingIdentity } from './trackingIdentity';
import { captureWebAttributionFromWindow, getWebAttribution } from './webAttribution';

export const GOOGLE_GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client' as const;
export const GOOGLE_GIS_LOAD_TIMEOUT_MS = 5000;
export const MOTION_ONETAP_DELAY_MS = 2000;
export const ONETAP_EXCHANGE_TIMEOUT_MS = 15_000;
// FedCM can suppress a prompt without reporting a terminal moment. At most one
// automatic renewal per run bounds background requests/cookies without user interaction.
const MAX_AUTOMATIC_CHALLENGE_RENEWALS = 1;
export const ONETAP_SUPPRESSED_ONCE_KEY = 'od_onetap_suppressed_once' as const;
export const ONETAP_SUPPRESS_QUERY_PARAM = 'od_onetap_suppress' as const;
export const ONETAP_SYNC_STORAGE_KEY = 'om_onetap_logout_sync' as const;
export const ONETAP_SYNC_CHANNEL_NAME = 'om_onetap_sync' as const;
export const ONETAP_ATTRIBUTION_STORAGE_ENTRY = 'om_onetap_attribution_v1' as const;
export const ONETAP_RETRY_EVENT = 'motion:onetap-retry' as const;
export const ONETAP_ANCHOR_ID = 'od-onetap-anchor' as const;
export const ONETAP_DESKTOP_MIN_WIDTH = 768;
export const ONETAP_ANCHOR_TOP_WITH_BANNER_PX = 112;
export const ONETAP_ANCHOR_TOP_WITHOUT_BANNER_PX = 64;

const CODE_RE = /^[A-Za-z0-9_.-]{1,128}$/;

const REGISTERED_LOGIN_ERROR_CODES = new Set([
  'INVALID_ID_TOKEN',
  'CHALLENGE_INVALID',
  'ORIGIN_NOT_ALLOWED',
  'ACCOUNT_BANNED',
  'ACCOUNT_FROZEN',
  'EMAIL_DOMAIN_BLOCKED',
  'LINK_CONFIRM_REQUIRED',
  'NETWORK_TIMEOUT',
  'AUTH_UNAVAILABLE',
  'ONE_TAP_UNAVAILABLE',
  'UNKNOWN',
] as const);

export type RegisteredLoginErrorCode =
  | 'INVALID_ID_TOKEN'
  | 'CHALLENGE_INVALID'
  | 'ORIGIN_NOT_ALLOWED'
  | 'ACCOUNT_BANNED'
  | 'ACCOUNT_FROZEN'
  | 'EMAIL_DOMAIN_BLOCKED'
  | 'LINK_CONFIRM_REQUIRED'
  | 'NETWORK_TIMEOUT'
  | 'AUTH_UNAVAILABLE'
  | 'ONE_TAP_UNAVAILABLE'
  | 'UNKNOWN';

export interface GooglePromptMomentNotification {
  isDisplayed?: () => boolean;
  isNotDisplayed?: () => boolean;
  isSkippedMoment?: () => boolean;
  isDismissedMoment?: () => boolean;
  getNotDisplayedReason?: () => string;
  getSkippedReason?: () => string;
  getDismissedReason?: () => string;
}

export interface GoogleCredentialResponse {
  credential?: string;
  select_by?: string;
}

export interface GoogleAccountsIdInitializeConfig {
  client_id: string;
  nonce?: string;
  callback: (response: GoogleCredentialResponse) => void;
  auto_select?: boolean;
  cancel_on_tap_outside?: boolean;
  prompt_parent_id?: string;
}

export interface GoogleAccountsIdApi {
  initialize: (config: GoogleAccountsIdInitializeConfig) => void;
  prompt: (momentListener?: (notification: GooglePromptMomentNotification) => void) => void;
  cancel?: () => void;
  disableAutoSelect?: () => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: GoogleAccountsIdApi;
      };
    };
  }
}

type StoredAttribution = {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  referralCode?: string;
  landingPath?: string;
  odOrigin?: string;
  odEntryId?: string;
  odEntrySource?: string;
  odEntryAt?: string;
  odCampaignId?: string;
  odPlacementId?: string;
  odConversionSource?: string;
};

let oneTapGeneration = 0;
let suppressedAfterLogoutInPage = false;
const activeCancelHooks = new Set<() => void>();

function sanitizeTelemetryCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return CODE_RE.test(trimmed) ? trimmed : undefined;
}

function normalizeLoginErrorCode(raw: unknown): RegisteredLoginErrorCode {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toUpperCase();
    if (REGISTERED_LOGIN_ERROR_CODES.has(trimmed as RegisteredLoginErrorCode)) {
      return trimmed as RegisteredLoginErrorCode;
    }
  }
  return 'UNKNOWN';
}

interface OneTapChallenge {
  challengeId: string;
  nonce: string;
  clientId: string;
  expiresAt: string;
}

interface OneTapExchange {
  authenticated?: boolean;
  user?: { id?: string; appUserId?: string | null; email?: string | null; displayName?: string };
  isNewUser?: boolean;
  planTier?: string;
}

interface OneTapFailure {
  code?: unknown;
  message?: string;
  reason?: unknown;
  upstreamStatus?: unknown;
}

type OneTapStage = 'challenge' | 'exchange';
type RequestDiagnostics = {
  stage: OneTapStage;
  elapsed_ms: number;
  http_status?: number;
  upstream_status?: number;
  failure_reason?: OneTapRequestFailureReason;
};
type OneTapRequestResult<T> =
  | { ok: true; data: T; diagnostics: RequestDiagnostics; serverDateMs: number }
  | { ok: false; data?: OneTapFailure; errorCode?: RegisteredLoginErrorCode; diagnostics: RequestDiagnostics };

function validChallenge(data: Partial<OneTapChallenge>): data is OneTapChallenge {
  return typeof data.challengeId === 'string' && Boolean(data.challengeId.trim()) &&
    typeof data.nonce === 'string' && Boolean(data.nonce.trim()) &&
    typeof data.clientId === 'string' && Boolean(data.clientId.trim()) &&
    typeof data.expiresAt === 'string' && Number.isFinite(Date.parse(data.expiresAt));
}

function isErrorNamed(error: unknown, name: string): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === name;
}

function challengeRemainingMs(expiresAt: string, serverDateMs: number, elapsedMs: number): number {
  const serverExpiry = Date.parse(expiresAt);
  const remaining = Number.isFinite(serverDateMs)
    ? serverExpiry - serverDateMs - elapsedMs - 1000
    : serverExpiry - Date.now();
  // Leave an exchange budget before AMR expiry, and never schedule beyond the
  // contract's maximum lifetime even if the clocks or upstream expiry are wrong.
  return Math.min(ONE_TAP_CHALLENGE_TTL_SEC * 1000, remaining) - ONETAP_EXCHANGE_TIMEOUT_MS;
}

async function requestOneTapJson<T>(
  stage: OneTapStage,
  body: object,
  attemptId: string,
  parentSignal: AbortSignal,
  timeoutMs: number,
  valid: (data: Partial<T>) => boolean,
): Promise<OneTapRequestResult<T>> {
  const startedAt = performance.now();
  // Older browsers have AbortController but not AbortSignal.any/timeout.
  // Follow the caller and the request deadline only for the life of this request.
  const controller = new AbortController();
  const signal = controller.signal;
  const timeoutReason = new DOMException('One Tap request timed out', 'TimeoutError');
  const cancel = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener('abort', cancel, { once: true });
  if (parentSignal.aborted) cancel();
  let timedOut = false;
  const timer = setTimeout(() => {
    if (signal.aborted) return;
    timedOut = true;
    controller.abort(timeoutReason);
  }, timeoutMs);
  let httpStatus: number | undefined;
  const diagnostics = (failureReason?: OneTapRequestFailureReason, data?: OneTapFailure): RequestDiagnostics => ({
    stage,
    elapsed_ms: Math.max(0, Math.min(86_400_000, Math.round(performance.now() - startedAt))),
    ...(isOneTapHttpStatus(httpStatus) ? { http_status: httpStatus } : {}),
    ...(isOneTapHttpStatus(data?.upstreamStatus) ? { upstream_status: data.upstreamStatus } : {}),
    ...(failureReason ? { failure_reason: failureReason } : {}),
  });
  const fail = (reason: OneTapRequestFailureReason, code?: RegisteredLoginErrorCode, data?: OneTapFailure): OneTapRequestResult<T> => {
    const details = diagnostics(reason, data);
    void trackMotion('onetap_request_result', {
      surface: 'motion_web', attempt_id: attemptId, ...details,
      outcome: reason === 'cancelled' ? 'cancelled' : 'failure',
      ...(code ? { error_code: code } : {}),
    });
    return { ok: false, data, errorCode: code, diagnostics: details };
  };
  try {
    const response = await fetch(stage === 'challenge' ? '/auth/one-tap/challenge' : '/auth/one-tap', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    httpStatus = response.status;
    // HTTP failures need their status even if the proxy returns HTML instead of JSON.
    // Do not swallow a timeout or cancellation while reading the body.
    const data = await response.json().catch(error => {
      if (signal.aborted || !isErrorNamed(error, 'SyntaxError')) throw error;
      return null;
    }) as (Partial<T> & OneTapFailure) | null;
    if (signal.aborted) throw signal.reason;
    if (!response.ok) {
      return fail(
        isOneTapUpstreamFailureReason(data?.reason) ? data.reason : 'http_error',
        normalizeLoginErrorCode(data?.code ?? (stage === 'challenge'
          ? (response.status === 404 ? 'ONE_TAP_UNAVAILABLE' : 'AUTH_UNAVAILABLE') : 'UNKNOWN')),
        data ?? undefined,
      );
    }
    if (!data || !valid(data)) {
      return fail('invalid_response', stage === 'challenge' ? 'ONE_TAP_UNAVAILABLE' : normalizeLoginErrorCode(data?.code), data ?? undefined);
    }
    const details = diagnostics();
    const serverDateMs = Date.parse(response.headers.get('date') ?? '');
    if (stage === 'challenge' &&
      challengeRemainingMs((data as Partial<OneTapChallenge>).expiresAt!, serverDateMs, details.elapsed_ms) <= 0) {
      return fail('challenge_expired', 'CHALLENGE_INVALID');
    }
    void trackMotion('onetap_request_result', {
      surface: 'motion_web', attempt_id: attemptId, ...details, outcome: 'success',
    });
    return { ok: true, data: data as T, diagnostics: details, serverDateMs };
  } catch (error) {
    if (timedOut || isErrorNamed(error, 'TimeoutError')) {
      return fail('browser_timeout', 'NETWORK_TIMEOUT');
    }
    if (parentSignal.aborted || isErrorNamed(error, 'AbortError')) {
      return fail('cancelled');
    }
    return fail('network_error', 'AUTH_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', cancel);
  }
}

export function getOneTapGeneration(): number {
  return oneTapGeneration;
}

function cancelLocalOneTapRuntime(): void {
  oneTapGeneration += 1;
  for (const cancel of [...activeCancelHooks]) {
    try {
      cancel();
    } catch {
      // Ignore cancel cleanup errors.
    }
  }
  activeCancelHooks.clear();

  try {
    window.google?.accounts?.id?.disableAutoSelect?.();
  } catch {
    // Ignore GIS unavailable errors.
  }

  try {
    window.google?.accounts?.id?.cancel?.();
  } catch {
    // Ignore GIS cancel errors.
  }

  removeOneTapAnchor();
}

/**
 * Called ONLY after `/auth/logout` returns `response.ok`.
 * Suppresses One Tap on the next render, disables GIS auto-select, cancels any
 * queued prompt timer, invalidates any late GIS credential callback, and syncs
 * cancellation across sibling browser tabs.
 */
export function suppressOneTapAfterConfirmedLogout(): void {
  suppressedAfterLogoutInPage = true;
  cancelLocalOneTapRuntime();

  try {
    window.sessionStorage.setItem(ONETAP_SUPPRESSED_ONCE_KEY, '1');
  } catch {
    // Ignore storage unavailability (private browsing, etc.).
  }

  // Notify sibling tabs on the same origin so queued prompts and late callbacks are discarded there too.
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(ONETAP_SYNC_CHANNEL_NAME);
      channel.postMessage({ type: 'logout', at: Date.now() });
      channel.close();
    }
  } catch {
    // Ignore BroadcastChannel errors.
  }

  try {
    window.localStorage.setItem(ONETAP_SYNC_STORAGE_KEY, String(Date.now()));
  } catch {
    // Ignore localStorage unavailability.
  }
}

/**
 * Triggers a fresh in-place One Tap attempt (acquiring a new anti-replay challenge)
 * without reloading the page or losing local drafts/filters.
 */
export function retryMotionOneTap(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(ONETAP_RETRY_EVENT));
}

/**
 * Checks and consumes the one-shot post-logout suppression flag from sessionStorage
 * or the optional `od_onetap_suppress=1` cross-origin query hint.
 */
export function consumeOneTapLogoutSuppression(): boolean {
  let suppressed = false;
  if (suppressedAfterLogoutInPage) {
    suppressedAfterLogoutInPage = false;
    suppressed = true;
  }

  try {
    if (window.sessionStorage.getItem(ONETAP_SUPPRESSED_ONCE_KEY) === '1') {
      let isManualReload = false;
      try {
        const navEntries =
          typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
            ? (performance.getEntriesByType('navigation') as Array<{ type?: string }>)
            : [];
        isManualReload = Boolean(navEntries[0] && navEntries[0].type === 'reload');
      } catch {
        isManualReload = false;
      }
      window.sessionStorage.removeItem(ONETAP_SUPPRESSED_ONCE_KEY);
      // On manual page reload after in-place logout, restore One Tap eligibility immediately (SHOW-04).
      if (!isManualReload) {
        suppressed = true;
      }
    }
  } catch {
    // Ignore storage read errors.
  }

  try {
    const currentUrl = new URL(window.location.href);
    if (currentUrl.searchParams.get(ONETAP_SUPPRESS_QUERY_PARAM) === '1') {
      currentUrl.searchParams.delete(ONETAP_SUPPRESS_QUERY_PARAM);
      const nextRelative = `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`;
      window.history.replaceState(window.history.state, '', nextRelative || '/');
      suppressed = true;
    }
  } catch {
    // Ignore history/URL manipulation errors.
  }

  return suppressed;
}

export function removeOneTapAnchor(): void {
  if (typeof document === 'undefined') return;
  const existing = document.getElementById(ONETAP_ANCHOR_ID);
  if (existing) {
    existing.remove();
  }
}

export function syncOneTapAnchorPosition(bfBannerVisible: boolean): HTMLElement | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (window.innerWidth < ONETAP_DESKTOP_MIN_WIDTH) {
    removeOneTapAnchor();
    return null;
  }

  let anchor = document.getElementById(ONETAP_ANCHOR_ID);
  if (!anchor) {
    anchor = document.createElement('div');
    anchor.id = ONETAP_ANCHOR_ID;
    document.body.appendChild(anchor);
  }
  const topPx = bfBannerVisible
    ? ONETAP_ANCHOR_TOP_WITH_BANNER_PX
    : ONETAP_ANCHOR_TOP_WITHOUT_BANNER_PX;
  anchor.style.position = 'fixed';
  anchor.style.right = '16px';
  anchor.style.top = `${topPx}px`;
  anchor.style.zIndex = '900';
  anchor.style.colorScheme = 'normal';
  anchor.style.background = 'transparent';
  return anchor;
}

export function loadGoogleGisScript(timeoutMs = GOOGLE_GIS_LOAD_TIMEOUT_MS): Promise<GoogleAccountsIdApi> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('script_load_failed'));
  }
  const existingApi = window.google?.accounts?.id;
  if (existingApi) {
    return Promise.resolve(existingApi);
  }

  return new Promise<GoogleAccountsIdApi>((resolve, reject) => {
    let settled = false;
    let scriptEl = document.querySelector<HTMLScriptElement>(
      `script[src="${GOOGLE_GIS_SCRIPT_URL}"]`,
    );

    const cleanup = () => {
      window.clearTimeout(timer);
      scriptEl?.removeEventListener('load', onLoad);
      scriptEl?.removeEventListener('error', onError);
    };

    const fail = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('script_load_failed'));
    };

    const onLoad = () => {
      if (settled) return;
      const api = window.google?.accounts?.id;
      if (!api) {
        fail();
        return;
      }
      settled = true;
      cleanup();
      resolve(api);
    };

    const onError = () => {
      fail();
    };

    const timer = window.setTimeout(fail, timeoutMs);

    if (!scriptEl) {
      scriptEl = document.createElement('script');
      scriptEl.src = GOOGLE_GIS_SCRIPT_URL;
      scriptEl.async = true;
      scriptEl.defer = true;
      scriptEl.addEventListener('load', onLoad);
      scriptEl.addEventListener('error', onError);
      document.head.appendChild(scriptEl);
    } else {
      scriptEl.addEventListener('load', onLoad);
      scriptEl.addEventListener('error', onError);
      if (window.google?.accounts?.id) {
        onLoad();
      }
    }
  });
}

function readCleanString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : undefined;
}

function parseStoredAttribution(raw: string | null): StoredAttribution {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return {
      utmSource: readCleanString(parsed.utmSource ?? parsed.utm_source),
      utmMedium: readCleanString(parsed.utmMedium ?? parsed.utm_medium),
      utmCampaign: readCleanString(parsed.utmCampaign ?? parsed.utm_campaign),
      utmContent: readCleanString(parsed.utmContent ?? parsed.utm_content),
      utmTerm: readCleanString(parsed.utmTerm ?? parsed.utm_term),
      referralCode: readCleanString(parsed.referralCode ?? parsed.ref),
      landingPath: readCleanString(parsed.landingPath ?? parsed.landing_path),
      odOrigin: readCleanString(parsed.odOrigin ?? parsed.od_origin ?? parsed.sourceProduct),
      odEntryId: readCleanString(parsed.odEntryId ?? parsed.od_entry_id ?? parsed.entryId),
      odEntrySource: readCleanString(parsed.odEntrySource ?? parsed.od_entry_source ?? parsed.sourceDetail),
      odEntryAt: readCleanString(parsed.odEntryAt ?? parsed.od_entry_at ?? parsed.entryOccurredAt),
      odCampaignId: readCleanString(parsed.odCampaignId ?? parsed.od_campaign_id ?? parsed.campaignId),
      odPlacementId: readCleanString(parsed.odPlacementId ?? parsed.od_placement_id ?? parsed.placementId),
      odConversionSource: readCleanString(
        parsed.odConversionSource ?? parsed.od_conversion_source ?? parsed.conversionSource,
      ),
    };
  } catch {
    return {};
  }
}

function parseOdAttrCookie(raw: string | null): StoredAttribution {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    // od-landing writes compact keys { s, m, c, ct, tm, lp, ref } where `ref` is the
    // organic referrer hostname (NOT an invite referralCode).
    let utmSource = readCleanString(parsed.utmSource ?? parsed.utm_source ?? parsed.s);
    let utmMedium = readCleanString(parsed.utmMedium ?? parsed.utm_medium ?? parsed.m);
    const utmCampaign = readCleanString(parsed.utmCampaign ?? parsed.utm_campaign ?? parsed.c);
    const utmContent = readCleanString(parsed.utmContent ?? parsed.utm_content ?? parsed.ct);
    const utmTerm = readCleanString(parsed.utmTerm ?? parsed.utm_term ?? parsed.tm);
    const landingPath = readCleanString(parsed.landingPath ?? parsed.landing_path ?? parsed.lp);
    if (!utmSource) {
      const refHost = readCleanString(parsed.ref);
      if (refHost) {
        utmSource = refHost;
        utmMedium = 'referrer';
      }
    }
    return {
      ...(utmSource ? { utmSource } : {}),
      ...(utmMedium ? { utmMedium } : {}),
      ...(utmCampaign ? { utmCampaign } : {}),
      ...(utmContent ? { utmContent } : {}),
      ...(utmTerm ? { utmTerm } : {}),
      ...(landingPath ? { landingPath } : {}),
      // Only honor explicit referralCode in cookie (never `ref`, which is organic referrer host).
      ...(readCleanString(parsed.referralCode) ? { referralCode: readCleanString(parsed.referralCode) } : {}),
      ...(readCleanString(parsed.odOrigin ?? parsed.od_origin ?? parsed.sourceProduct)
        ? { odOrigin: readCleanString(parsed.odOrigin ?? parsed.od_origin ?? parsed.sourceProduct) }
        : {}),
      ...(readCleanString(parsed.odEntryId ?? parsed.od_entry_id ?? parsed.entryId)
        ? { odEntryId: readCleanString(parsed.odEntryId ?? parsed.od_entry_id ?? parsed.entryId) }
        : {}),
      ...(readCleanString(parsed.odEntrySource ?? parsed.od_entry_source ?? parsed.sourceDetail)
        ? { odEntrySource: readCleanString(parsed.odEntrySource ?? parsed.od_entry_source ?? parsed.sourceDetail) }
        : {}),
      ...(readCleanString(parsed.odEntryAt ?? parsed.od_entry_at ?? parsed.entryOccurredAt)
        ? { odEntryAt: readCleanString(parsed.odEntryAt ?? parsed.od_entry_at ?? parsed.entryOccurredAt) }
        : {}),
      ...(readCleanString(parsed.odCampaignId ?? parsed.od_campaign_id ?? parsed.campaignId)
        ? { odCampaignId: readCleanString(parsed.odCampaignId ?? parsed.od_campaign_id ?? parsed.campaignId) }
        : {}),
      ...(readCleanString(parsed.odPlacementId ?? parsed.od_placement_id ?? parsed.placementId)
        ? { odPlacementId: readCleanString(parsed.odPlacementId ?? parsed.od_placement_id ?? parsed.placementId) }
        : {}),
      ...(readCleanString(parsed.odConversionSource ?? parsed.od_conversion_source ?? parsed.conversionSource)
        ? {
            odConversionSource: readCleanString(
              parsed.odConversionSource ?? parsed.od_conversion_source ?? parsed.conversionSource,
            ),
          }
        : {}),
    };
  } catch {
    return {};
  }
}

function readOdAttrCookie(): StoredAttribution {
  if (typeof document === 'undefined' || !document.cookie) return {};
  for (const part of document.cookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name !== 'od_attr') continue;
    const value = part.slice(idx + 1).trim();
    try {
      return parseOdAttrCookie(decodeURIComponent(value));
    } catch {
      return parseOdAttrCookie(value);
    }
  }
  return {};
}

function readUrlAttribution(): StoredAttribution {
  if (typeof window === 'undefined') return {};
  const params = new URLSearchParams(window.location.search);
  const utmSource = readCleanString(params.get('utm_source'));
  const utmMedium = readCleanString(params.get('utm_medium'));
  const utmCampaign = readCleanString(params.get('utm_campaign'));
  const utmContent = readCleanString(params.get('utm_content'));
  const utmTerm = readCleanString(params.get('utm_term'));
  const referralCode = readCleanString(params.get('ref'));
  const odOrigin = readCleanString(params.get('od_origin'));
  const odEntryId = readCleanString(params.get('od_entry_id'));
  const odEntrySource = readCleanString(params.get('od_entry_source'));
  const odEntryAt = readCleanString(params.get('od_entry_at'));
  const odCampaignId = readCleanString(params.get('od_campaign_id'));
  const odPlacementId = readCleanString(params.get('od_placement_id'));
  const odConversionSource = readCleanString(params.get('od_conversion_source'));
  const hasAny = Boolean(
    utmSource ||
      utmMedium ||
      utmCampaign ||
      utmContent ||
      utmTerm ||
      referralCode ||
      odOrigin ||
      odEntryId ||
      odEntrySource ||
      odEntryAt ||
      odCampaignId ||
      odPlacementId ||
      odConversionSource,
  );
  return {
    ...(utmSource ? { utmSource } : {}),
    ...(utmMedium ? { utmMedium } : {}),
    ...(utmCampaign ? { utmCampaign } : {}),
    ...(utmContent ? { utmContent } : {}),
    ...(utmTerm ? { utmTerm } : {}),
    ...(referralCode ? { referralCode } : {}),
    ...(odOrigin ? { odOrigin } : {}),
    ...(odEntryId ? { odEntryId } : {}),
    ...(odEntrySource ? { odEntrySource } : {}),
    ...(odEntryAt ? { odEntryAt } : {}),
    ...(odCampaignId ? { odCampaignId } : {}),
    ...(odPlacementId ? { odPlacementId } : {}),
    ...(odConversionSource ? { odConversionSource } : {}),
    ...(hasAny ? { landingPath: window.location.pathname || '/' } : {}),
  };
}

/**
 * Captures UTM / `ref` / `od_*` params from the current URL into localStorage so
 * subsequent in-app navigation before One Tap fires does not lose landing attribution.
 * The OpenDesign device ID (`od_device_id`) is never read or stored.
 */
export function persistOneTapLandingAttribution(): void {
  if (typeof window === 'undefined') return;
  captureWebAttributionFromWindow();
  const fromUrl = readUrlAttribution();
  if (Object.values(fromUrl).every(v => v === undefined)) return;
  try {
    const existing = parseStoredAttribution(window.localStorage.getItem(ONETAP_ATTRIBUTION_STORAGE_ENTRY));
    const merged: StoredAttribution = { ...existing, ...fromUrl };
    window.localStorage.setItem(ONETAP_ATTRIBUTION_STORAGE_ENTRY, JSON.stringify(merged));
  } catch {
    // Ignore storage unavailability.
  }
}

/**
 * Resolves attribution using strict priority:
 * 1. Current URL query parameters
 * 2. Persisted localStorage (`om_onetap_attribution_v1` / `od_attr`)
 * 3. `od_attr` cookie
 * No device ID is ever included.
 */
export function collectOneTapAttribution() {
  const fromUrl = readUrlAttribution();
  let fromStorage: StoredAttribution = {};
  let fromOdAttrStorage: StoredAttribution = {};
  try {
    fromStorage = parseStoredAttribution(window.localStorage.getItem(ONETAP_ATTRIBUTION_STORAGE_ENTRY));
    fromOdAttrStorage = parseStoredAttribution(window.localStorage.getItem('od_attr'));
  } catch {
    // Ignore storage unavailability.
  }
  const fromOdAttrCookie = readOdAttrCookie();
  const fromWebAttr = getWebAttribution() ?? {};

  const pick = <K extends keyof StoredAttribution>(key: K): string | undefined =>
    fromUrl[key] ?? fromStorage[key] ?? fromOdAttrStorage[key] ?? fromOdAttrCookie[key];

  const utmSource = pick('utmSource') ?? fromWebAttr.utm_source ?? fromWebAttr.referring_domain;
  const utmMedium =
    pick('utmMedium') ??
    fromWebAttr.utm_medium ??
    (!pick('utmSource') && !fromWebAttr.utm_source && fromWebAttr.referring_domain ? 'referrer' : undefined);
  const utmCampaign = pick('utmCampaign') ?? fromWebAttr.utm_campaign;
  const utmContent = pick('utmContent') ?? fromWebAttr.utm_content;
  const utmTerm = pick('utmTerm') ?? fromWebAttr.utm_term;
  const referralCode = pick('referralCode');
  const landingPath =
    fromUrl.landingPath ??
    fromStorage.landingPath ??
    fromOdAttrStorage.landingPath ??
    fromOdAttrCookie.landingPath ??
    fromWebAttr.landing_path ??
    (typeof window !== 'undefined' ? window.location.pathname || '/' : '/');

  const sourceProduct = pick('odOrigin');
  const entryId = pick('odEntryId');
  const sourceDetail = pick('odEntrySource');
  const entryOccurredAt = pick('odEntryAt');
  const campaignId = pick('odCampaignId');
  const placementId = pick('odPlacementId');
  const conversionSource = pick('odConversionSource');

  const odEntry =
    sourceProduct ||
    entryId ||
    sourceDetail ||
    entryOccurredAt ||
    campaignId ||
    placementId ||
    conversionSource
      ? {
          ...(sourceProduct ? { sourceProduct } : {}),
          ...(entryId ? { entryId } : {}),
          ...(sourceDetail ? { sourceDetail } : {}),
          ...(entryOccurredAt ? { entryOccurredAt } : {}),
          ...(campaignId ? { campaignId } : {}),
          ...(placementId ? { placementId } : {}),
          ...(conversionSource ? { conversionSource } : {}),
        }
      : undefined;

  const attribution = {
    ...(utmSource ? { utmSource } : {}),
    ...(utmMedium ? { utmMedium } : {}),
    ...(utmCampaign ? { utmCampaign } : {}),
    ...(utmContent ? { utmContent } : {}),
    ...(utmTerm ? { utmTerm } : {}),
    ...(fromWebAttr.utm_id ? { utmId: fromWebAttr.utm_id } : {}),
    ...(fromWebAttr.gclid ? { gclid: fromWebAttr.gclid } : {}),
    ...(fromWebAttr.gbraid ? { gbraid: fromWebAttr.gbraid } : {}),
    ...(fromWebAttr.wbraid ? { wbraid: fromWebAttr.wbraid } : {}),
    ...(fromWebAttr.dclid ? { dclid: fromWebAttr.dclid } : {}),
    ...(fromWebAttr.gad_source ? { gadSource: fromWebAttr.gad_source } : {}),
    ...(fromWebAttr.gad_campaignid ? { gadCampaignid: fromWebAttr.gad_campaignid } : {}),
    ...(fromWebAttr.gads_adgroup_id ? { gadsAdgroupId: fromWebAttr.gads_adgroup_id } : {}),
    ...(fromWebAttr.gads_creative_id ? { gadsCreativeId: fromWebAttr.gads_creative_id } : {}),
    ...(fromWebAttr.gads_keyword ? { gadsKeyword: fromWebAttr.gads_keyword } : {}),
    ...(fromWebAttr.msclkid ? { msclkid: fromWebAttr.msclkid } : {}),
    ...(fromWebAttr.fbclid ? { fbclid: fromWebAttr.fbclid } : {}),
    ...(fromWebAttr.ttclid ? { ttclid: fromWebAttr.ttclid } : {}),
    ...(fromWebAttr.twclid ? { twclid: fromWebAttr.twclid } : {}),
    ...(fromWebAttr.li_fat_id ? { liFatId: fromWebAttr.li_fat_id } : {}),
    ...(fromWebAttr._gl ? { _gl: fromWebAttr._gl } : {}),
    ...(fromWebAttr.referring_domain ? { referringDomain: fromWebAttr.referring_domain } : {}),
    landingPath,
    ...(odEntry ? { odEntry } : {}),
  };

  return { attribution, referralCode, utmSource, utmMedium, utmCampaign, utmContent, utmTerm };
}

export interface UseMotionGoogleOneTapOptions {
  account: CloudAccountSummary | null;
  accountError: boolean;
  allowAutomaticPrompt: boolean;
  bfBannerVisible: boolean;
  refreshAccount: () => Promise<void>;
  hostChrome?: boolean;
  onError?: (message: string, errorCode?: RegisteredLoginErrorCode) => void;
  onSuccess?: () => void;
  /** Studio locale; selects the localized Pricing page for Free/Go accounts after sign-in. */
  locale?: string;
  /** Opens Pricing after a Free/Go sign-in. Defaults to a same-tab navigation. */
  navigateToPricing?: (url: string) => void;
  /** Milliseconds since the page was entered; the prompt waits until the page is `delayMs` old. */
  pageAgeMs?: () => number;
  delayMs?: number;
  loadTimeoutMs?: number;
  exchangeTimeoutMs?: number;
}

function navigateCurrentTab(url: string): void {
  window.location.assign(url);
}

function currentPageAgeMs(): number {
  return typeof performance === 'undefined' ? Number.POSITIVE_INFINITY : performance.now();
}

export function useMotionGoogleOneTap({
  account,
  accountError,
  allowAutomaticPrompt,
  bfBannerVisible,
  refreshAccount,
  hostChrome = false,
  onError,
  onSuccess,
  locale = 'en',
  navigateToPricing = navigateCurrentTab,
  pageAgeMs = currentPageAgeMs,
  delayMs = MOTION_ONETAP_DELAY_MS,
  loadTimeoutMs = GOOGLE_GIS_LOAD_TIMEOUT_MS,
  exchangeTimeoutMs = ONETAP_EXCHANGE_TIMEOUT_MS,
}: UseMotionGoogleOneTapOptions): void {
  const bfBannerRef = useRef(bfBannerVisible);
  bfBannerRef.current = bfBannerVisible;
  const refreshRef = useRef(refreshAccount);
  refreshRef.current = refreshAccount;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  const accountRef = useRef(account);
  accountRef.current = account;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const navigateToPricingRef = useRef(navigateToPricing);
  navigateToPricingRef.current = navigateToPricing;
  const pageAgeRef = useRef(pageAgeMs);
  pageAgeRef.current = pageAgeMs;
  const [retrySeq, setRetrySeq] = useState(0);

  // Capture landing attribution on initial mount before user navigates within Studio.
  useEffect(() => {
    persistOneTapLandingAttribution();
  }, []);

  // Listen for cross-tab logout broadcasts and in-place retry requests.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(ONETAP_SYNC_CHANNEL_NAME);
        channel.addEventListener('message', event => {
          if (event.data && typeof event.data === 'object' && (event.data as { type?: string }).type === 'logout') {
            cancelLocalOneTapRuntime();
          }
        });
      }
    } catch {
      channel = null;
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key === ONETAP_SYNC_STORAGE_KEY && event.newValue) {
        cancelLocalOneTapRuntime();
      }
    };
    const onRetry = () => {
      setRetrySeq(prev => prev + 1);
    };

    window.addEventListener('storage', onStorage);
    window.addEventListener(ONETAP_RETRY_EVENT, onRetry);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(ONETAP_RETRY_EVENT, onRetry);
      channel?.close();
    };
  }, []);

  const eligible =
    !hostChrome &&
    !isDesktopApp() &&
    typeof window !== 'undefined' &&
    window.parent === window &&
    !accountError &&
    account !== null &&
    account.state === 'signed-out' &&
    account.authMode !== 'dev';

  // Keep desktop anchor top offset synced with Black Friday banner state and viewport resizes.
  useEffect(() => {
    if (!eligible) {
      removeOneTapAnchor();
      return;
    }
    const existingAnchor = document.getElementById(ONETAP_ANCHOR_ID);
    if (existingAnchor) {
      syncOneTapAnchorPosition(bfBannerVisible);
    }
    const onResize = () => {
      if (document.getElementById(ONETAP_ANCHOR_ID) || window.innerWidth >= ONETAP_DESKTOP_MIN_WIDTH) {
        syncOneTapAnchorPosition(bfBannerRef.current);
      }
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
    };
  }, [eligible, bfBannerVisible]);

  useEffect(() => {
    if (!eligible) return;

    const isExplicitRetry = retrySeq > 0;
    const deviceType: 'desktop' | 'mobile' =
      window.innerWidth >= ONETAP_DESKTOP_MIN_WIDTH ? 'desktop' : 'mobile';

    // After a manual Studio sign-out One Tap stays hidden until the user signs in again (product requirement:
    // signing out must not invite an immediate re-login); the one-shot flag still covers in-place logout.
    if (!isExplicitRetry && (consumeOneTapLogoutSuppression() || isOdSilentSignInOptedOut())) {
      const attemptId = crypto.randomUUID();
      void trackMotion('onetap_prompt_attempt', {
        surface: 'motion_web',
        attempt_id: attemptId,
        device_type: deviceType,
        suppressed: true,
      });
      void trackMotion('onetap_prompt_observed', {
        surface: 'motion_web',
        attempt_id: attemptId,
        outcome: 'suppressed_after_logout',
        reason: 'suppressed_after_logout',
      });
      return;
    }
    if (!isExplicitRetry && !allowAutomaticPrompt) return;

    const generationAtStart = oneTapGeneration;
    let disposed = false;
    let timerId: number | null = null;
    const abortController = new AbortController();
    let resumeOnVisible: (() => void) | undefined;

    const cancelRun = () => {
      disposed = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      if (resumeOnVisible) document.removeEventListener('visibilitychange', resumeOnVisible);
      resumeOnVisible = undefined;
      abortController.abort();
    };
    activeCancelHooks.add(cancelRun);

    const isRunStale = () => disposed || generationAtStart !== oneTapGeneration;
    let attemptGeneration = 0;
    let automaticRenewals = 0;
    // Business pages prompt no earlier than `delayMs` after the page was entered (an explicit retry prompts at
    // once). The challenge and then the GIS script are fetched right away, so their round trips overlap that wait
    // instead of following it.
    const promptNotBefore = Date.now() + (isExplicitRetry ? 0 : Math.max(0, delayMs - pageAgeRef.current()));

    const startAttempt = async () => {
      if (isRunStale()) return;
      const attemptId = crypto.randomUUID();
      const thisAttempt = ++attemptGeneration;
      const isStale = () => isRunStale() || thisAttempt !== attemptGeneration;
      // Acquire a one-time anti-replay challenge bound to a same-origin HttpOnly cookie.
      const result = await requestOneTapJson<OneTapChallenge>(
        'challenge', { attemptId }, attemptId, abortController.signal, exchangeTimeoutMs, validChallenge,
      );
      if (!result.ok) {
        // No credential has been received yet. A disabled (404) endpoint is still silent in the UI.
        void trackMotion('onetap_prompt_observed', {
          surface: 'motion_web',
          attempt_id: attemptId,
          outcome: result.diagnostics.failure_reason === 'cancelled' ? 'challenge_cancelled' : 'challenge_failed',
          reason: result.diagnostics.failure_reason === 'cancelled' ? 'cancelled' : result.errorCode ?? 'UNKNOWN',
          ...result.diagnostics,
        });
        return;
      }
      if (isStale()) return;
      const challenge = result.data;
      // Anchor expiry to server time when present, conservatively allowing for HTTP Date
      // rounding and the round trip. Keep both wall and monotonic deadlines for suspended tabs.
      const remainingMs = challengeRemainingMs(challenge.expiresAt, result.serverDateMs, result.diagnostics.elapsed_ms);
      const expiresAt = Date.now() + remainingMs;
      const monotonicExpiry = performance.now() + remainingMs;
      const isExpired = () => Date.now() >= expiresAt || performance.now() >= monotonicExpiry;
      if (isExpired()) {
        // Do not spin if an upstream response is already expired (or the client clock is wrong).
        void trackMotion('onetap_prompt_observed', {
          surface: 'motion_web', attempt_id: attemptId,
          outcome: 'challenge_failed', reason: 'CHALLENGE_INVALID',
          ...result.diagnostics, failure_reason: 'challenge_expired',
        });
        return;
      }

      // Contact Google only once a valid challenge shows One Tap is available here (5000ms load timeout).
      const gis = await loadGoogleGisScript(loadTimeoutMs).then(
        api => api,
        () => null,
      );
      if (!gis) {
        if (!isStale()) {
          void trackMotion('onetap_prompt_observed', {
            surface: 'motion_web',
            attempt_id: attemptId,
            outcome: 'script_load_failed',
            reason: 'script_load_failed',
          });
        }
        return;
      }

      if (isStale()) return;

      // Wait out the rest of the page-entry delay before showing the prompt.
      const remainingDelayMs = promptNotBefore - Date.now();
      if (remainingDelayMs > 0) {
        await new Promise<void>(resolve => {
          timerId = window.setTimeout(() => {
            timerId = null;
            resolve();
          }, remainingDelayMs);
          abortController.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }

      if (isStale()) return;

      let exchangeStarted = false;
      let promptEnded = false;
      const clearPromptExpiry = () => {
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
      };
      const renewExpiredChallenge = () => {
        if (isStale() || exchangeStarted) return;
        clearPromptExpiry();
        // Invalidate old callbacks before GIS cancellation can synchronously deliver a moment.
        attemptGeneration += 1;
        void trackMotion('onetap_prompt_observed', {
          surface: 'motion_web', attempt_id: attemptId,
          outcome: 'challenge_expired', reason: 'challenge_expired', stage: 'challenge',
        });
        try { gis.cancel?.(); } catch { /* Best-effort dismissal. */ }
        removeOneTapAnchor();
        if (automaticRenewals >= MAX_AUTOMATIC_CHALLENGE_RENEWALS) return;
        automaticRenewals += 1;
        if (document.visibilityState === 'hidden') {
          resumeOnVisible = () => {
            if (document.visibilityState !== 'visible') return;
            document.removeEventListener('visibilitychange', resumeOnVisible!);
            resumeOnVisible = undefined;
            void startAttempt();
          };
          document.addEventListener('visibilitychange', resumeOnVisible);
        } else {
          void startAttempt();
        }
      };
      if (isExpired()) {
        renewExpiredChallenge();
        return;
      }

      const isDesktopViewport = window.innerWidth >= ONETAP_DESKTOP_MIN_WIDTH;
      const currentDeviceType: 'desktop' | 'mobile' = isDesktopViewport ? 'desktop' : 'mobile';
      if (isDesktopViewport) {
        syncOneTapAnchorPosition(bfBannerRef.current);
      } else {
        removeOneTapAnchor();
      }

      const observedOutcomes = new Set<string>();
      const reportObserved = (
        outcome: 'displayed' | 'dismissed' | 'skipped',
        rawReason?: string,
      ) => {
        if (observedOutcomes.has(outcome)) return;
        observedOutcomes.add(outcome);
        void trackMotion('onetap_prompt_observed', {
          surface: 'motion_web',
          attempt_id: attemptId,
          outcome,
          reason: sanitizeTelemetryCode(rawReason) ?? 'unknown',
        });
      };

      // Initialize GIS (no deprecated use_fedcm_for_prompt; auto_select=false; cancel_on_tap_outside=false).
      gis.initialize({
        client_id: challenge.clientId,
        nonce: challenge.nonce,
        auto_select: false,
        cancel_on_tap_outside: false,
        ...(isDesktopViewport ? { prompt_parent_id: ONETAP_ANCHOR_ID } : {}),
        callback: (credentialResponse: GoogleCredentialResponse) => {
          if (isStale() || exchangeStarted) return;
          const idToken = credentialResponse.credential?.trim();
          if (!idToken) return;
          // Record a credential delivered to the still-current attempt even if its
          // challenge has just expired. The expiry outcome is observable without
          // submitting the credential or hiding real user interaction from the funnel.
          void trackMotion('onetap_credential_received', {
            surface: 'motion_web',
            attempt_id: attemptId,
            select_by: sanitizeTelemetryCode(credentialResponse.select_by) ?? 'unknown',
          });

          if (isExpired()) {
            renewExpiredChallenge();
            return;
          }
          exchangeStarted = true;
          clearPromptExpiry();

          void (async () => {
            const { attribution, referralCode, utmSource, utmMedium, utmCampaign, utmContent, utmTerm } =
              collectOneTapAttribution();

            const exchanged = await requestOneTapJson<OneTapExchange>(
              'exchange',
              { challengeId: challenge.challengeId, idToken, attribution, ...(referralCode ? { referralCode } : {}) },
              attemptId,
              abortController.signal,
              exchangeTimeoutMs,
              data => data.authenticated === true,
            );
            if (isStale()) return;

            if (!exchanged.ok) {
              const { diagnostics, data } = exchanged;
              if (diagnostics.failure_reason === 'cancelled') return;
              const errorCode = exchanged.errorCode ?? 'UNKNOWN';
              void trackMotion('onetap_login_failed', {
                surface: 'motion_web',
                attempt_id: attemptId,
                error_code: errorCode,
                ...diagnostics,
              });
              const fallbackMessage =
                errorCode === 'ACCOUNT_BANNED'
                  ? data?.message || 'Account temporarily suspended. We detected abnormal payment risk on this account and have temporarily suspended account access. If you believe this is a mistake, please contact your administrator.'
                  : 'Sign-in failed. Please try again or choose another sign-in method.';
              onErrorRef.current?.(fallbackMessage, errorCode);
              return;
            }

            if (isStale()) return;

            const data = exchanged.data;

            // Identify the new account before reporting the sign-in so Tracert attributes it; PostHog
            // attribution comes from the session cookie this exchange just set.
            const appUserId = data.user?.appUserId ?? null;
            if (appUserId) {
              syncMotionTrackingIdentity({ signedIn: true, userId: appUserId });
            }

            const safeRef = sanitizeTelemetryCode(referralCode);
            const safeUtmSource = sanitizeTelemetryCode(utmSource);
            const safeUtmMedium = sanitizeTelemetryCode(utmMedium);
            const safeUtmCampaign = sanitizeTelemetryCode(utmCampaign);
            const safeUtmContent = sanitizeTelemetryCode(utmContent);
            const safeUtmTerm = sanitizeTelemetryCode(utmTerm);

            // OPEND-5751 post-login destination: Free and Go accounts continue to Pricing, while paid accounts and
            // unknown tiers stay signed in on the current page.
            const planTier = normalizeDesktopHandoffPlanTier(data.planTier);
            const redirectToPricing = planTier === 'free' || planTier === 'go';

            const successTracked = trackMotion('onetap_login_success', {
              surface: 'motion_web',
              attempt_id: attemptId,
              is_new_user: Boolean(data.isNewUser),
              plan_tier: planTier,
              post_login_action: redirectToPricing ? 'redirect_pricing' : 'in_place',
              ...(safeRef ? { ref: safeRef } : {}),
              ...(safeUtmSource ? { utm_source: safeUtmSource } : {}),
              ...(safeUtmMedium ? { utm_medium: safeUtmMedium } : {}),
              ...(safeUtmCampaign ? { utm_campaign: safeUtmCampaign } : {}),
              ...(safeUtmContent ? { utm_content: safeUtmContent } : {}),
              ...(safeUtmTerm ? { utm_term: safeUtmTerm } : {}),
            });

            removeOneTapAnchor();
            onSuccessRef.current?.();
            clearPrivateSwrCache();
            await refreshRef.current();
            window.dispatchEvent(new Event('motion:account-changed'));

            // The refreshed signed-in account ends this prompt run, so only a logout since it started cancels
            // the Pricing redirect. The page is refreshed first so Back from Pricing shows the signed-in state.
            if (!redirectToPricing || generationAtStart !== oneTapGeneration) return;
            await successTracked.catch(() => undefined);
            if (generationAtStart !== oneTapGeneration) return;
            const currentAccount = accountRef.current;
            const useUpgradeHandoff =
              currentAccount?.authMode !== 'dev' && currentAccount?.upgradeHandoffEnabled !== false;
            navigateToPricingRef.current(
              campaignPricingHref(localeRef.current, 'openmotion_onetap', newCampaignEntryId(), useUpgradeHandoff, {
                requireAuth: true,
                expectedAppUserId: appUserId,
              }),
            );
          })();
        },
      });

      if (isStale()) return;

      void trackMotion('onetap_prompt_attempt', {
        surface: 'motion_web',
        attempt_id: attemptId,
        device_type: currentDeviceType,
        suppressed: false,
      });

      // Renew only a live prompt. Browsers may throttle timers in suspended tabs;
      // the callback independently checks the deadline before any exchange.
      const scheduleExpiryCheck = () => {
        timerId = window.setTimeout(() => {
          timerId = null;
          if (isStale() || promptEnded || exchangeStarted) return;
          if (isExpired()) renewExpiredChallenge();
          else scheduleExpiryCheck();
        }, Math.max(1, Math.min(expiresAt - Date.now(), monotonicExpiry - performance.now())));
      };
      scheduleExpiryCheck();
      gis.prompt((notification: GooglePromptMomentNotification) => {
        if (isStale()) return;
        if (notification?.isDisplayed?.()) {
          reportObserved('displayed', 'displayed');
        } else if (notification?.isDismissedMoment?.()) {
          promptEnded = true;
          clearPromptExpiry();
          reportObserved('dismissed', notification.getDismissedReason?.());
        } else if (notification?.isNotDisplayed?.()) {
          promptEnded = true;
          clearPromptExpiry();
          reportObserved('skipped', notification.getNotDisplayedReason?.());
        } else if (notification?.isSkippedMoment?.()) {
          promptEnded = true;
          clearPromptExpiry();
          reportObserved('skipped', notification.getSkippedReason?.());
        }
      });
    };
    void startAttempt();

    return () => {
      activeCancelHooks.delete(cancelRun);
      cancelRun();
    };
  }, [eligible, allowAutomaticPrompt, delayMs, loadTimeoutMs, exchangeTimeoutMs, retrySeq]);
}

export function MotionGoogleOneTap(props: UseMotionGoogleOneTapOptions) {
  useMotionGoogleOneTap(props);
  return null;
}

export function resetOneTapStateForTests(): void {
  oneTapGeneration = 0;
  suppressedAfterLogoutInPage = false;
  for (const cancel of [...activeCancelHooks]) {
    try {
      cancel();
    } catch {
      // Ignore cleanup errors.
    }
  }
  activeCancelHooks.clear();
  removeOneTapAnchor();
}
