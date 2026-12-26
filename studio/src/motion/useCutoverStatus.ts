import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CUTOVER_GENERATION_HEADER,
  CUTOVER_STATUS_PATH,
  normalizeCutoverStatusPayload,
  parseCutoverPhase,
  type CutoverPhase,
  type CutoverStatusPayload,
} from '../../../shared/cutover-status';

const POLL_INTERVAL_NORMAL_MS = 60_000;
const POLL_INTERVAL_MIGRATING_MS = 15_000;
const DISMISS_STORAGE_KEY = 'openmotion.cutover-announced-dismissed';
const RELOAD_GUARD_KEY = 'openmotion.cutover-reloaded-at';
const RELOAD_COOLDOWN_MS = 30_000;

export const DEFAULT_CUTOVER_STATUS: CutoverStatusPayload = {
  phase: 'normal',
  generation: 'openmotion',
  scheduledStartAt: null,
  estimatedDurationMinutes: 15,
  message: null,
  targetUrl: null,
  reloadJitterMaxSec: 10,
};

function readDevPreviewPhaseFromUrl(): CutoverPhase | null {
  if (!import.meta.env.DEV || typeof window === 'undefined') return null;
  const raw = new URLSearchParams(window.location.search).get('cutoverPreview');
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'normal' || normalized === 'announced' || normalized === 'migrating' || normalized === 'completed') {
    return normalized;
  }
  return null;
}

function buildDevPreviewStatus(phase: CutoverPhase): CutoverStatusPayload {
  const scheduled = new Date();
  scheduled.setHours(23, 0, 0, 0);
  return {
    phase,
    generation: phase === 'completed' ? 'opengame-cloud' : 'openmotion',
    scheduledStartAt: scheduled.toISOString(),
    estimatedDurationMinutes: 15,
    message: null,
    targetUrl: typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4173',
    reloadJitterMaxSec: 3,
  };
}

function readDismissedKey(): string | null {
  try {
    return window.sessionStorage.getItem(DISMISS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeDismissedKey(signature: string): void {
  try {
    window.sessionStorage.setItem(DISMISS_STORAGE_KEY, signature);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function canPerformCutoverReload(now = Date.now(), storage?: Pick<Storage, 'getItem' | 'setItem'> | null): boolean {
  const targetStorage = storage === undefined
    ? (() => {
        try {
          return window.sessionStorage;
        } catch {
          return null;
        }
      })()
    : storage;

  // Fail closed when sessionStorage is unavailable so sandboxed/blocked-storage tabs
  // never enter an unguarded infinite reload loop (users can still click the CTA manually).
  if (!targetStorage) return false;
  try {
    const raw = targetStorage.getItem(RELOAD_GUARD_KEY);
    if (raw) {
      const lastAt = Number.parseInt(raw, 10);
      if (Number.isFinite(lastAt) && now - lastAt >= 0 && now - lastAt < RELOAD_COOLDOWN_MS) {
        return false;
      }
    }
    targetStorage.setItem(RELOAD_GUARD_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

export interface CutoverNavigationDeps {
  location?: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash' | 'reload' | 'replace'>;
}

export function navigateToCutoverTarget(
  targetUrl: string | null,
  deps: CutoverNavigationDeps = {},
): boolean {
  const loc = deps.location ?? (typeof window !== 'undefined' ? window.location : null);
  if (!loc) return false;
  if (targetUrl) {
    try {
      const dest = new URL(targetUrl, loc.origin);
      if (dest.origin === loc.origin) {
        loc.reload();
        return true;
      }
      // Preserve current path, query, and hash when moving to an explicit target origin.
      const next = new URL(loc.pathname + loc.search + loc.hash, dest.origin);
      loc.replace(next.href);
      return true;
    } catch {
      loc.reload();
      return true;
    }
  }
  loc.reload();
  return true;
}

export function executeCutoverReload(
  targetUrl: string | null,
  deps: CutoverNavigationDeps & { storage?: Pick<Storage, 'getItem' | 'setItem'> | null; now?: number } = {},
): boolean {
  if (!canPerformCutoverReload(deps.now, deps.storage)) return false;
  return navigateToCutoverTarget(targetUrl, deps);
}

export interface UseCutoverStatusOptions {
  enabled?: boolean;
  fetcher?: typeof fetch;
}

export interface CutoverStatusState {
  status: CutoverStatusPayload;
  bannerDismissed: boolean;
  checking: boolean;
  previewPhase: CutoverPhase | null;
  setPreviewPhase: (phase: CutoverPhase | null) => void;
  dismissBanner: () => void;
  checkNow: () => Promise<void>;
}

export function useCutoverStatus(options: UseCutoverStatusOptions = {}): CutoverStatusState {
  const { enabled = true, fetcher } = options;
  const [serverStatus, setServerStatus] = useState<CutoverStatusPayload>(DEFAULT_CUTOVER_STATUS);
  const [previewPhase, setPreviewPhaseState] = useState<CutoverPhase | null>(() => readDevPreviewPhaseFromUrl());
  const [checking, setChecking] = useState(false);
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(() => readDismissedKey());
  const phaseRef = useRef<CutoverPhase>('normal');
  const inFlightRef = useRef(false);

  const effectiveStatus = previewPhase ? buildDevPreviewStatus(previewPhase) : serverStatus;
  phaseRef.current = effectiveStatus.phase;

  const announcementSignature = `${effectiveStatus.scheduledStartAt ?? ''}|${effectiveStatus.estimatedDurationMinutes}|${effectiveStatus.message ?? ''}`;
  const bannerDismissed = effectiveStatus.phase === 'announced' && dismissedSignature === announcementSignature;

  const setPreviewPhase = useCallback((next: CutoverPhase | null) => {
    if (!import.meta.env.DEV) return;
    setPreviewPhaseState(next);
    if (next === 'announced') {
      setDismissedSignature(null);
    }
  }, []);

  const dismissBanner = useCallback(() => {
    setDismissedSignature(announcementSignature);
    writeDismissedKey(announcementSignature);
  }, [announcementSignature]);

  const checkNow = useCallback(async () => {
    if (!enabled || previewPhase !== null || inFlightRef.current) return;
    const activeFetch = fetcher ?? (typeof window !== 'undefined' ? window.fetch.bind(window) : null);
    if (!activeFetch) return;
    inFlightRef.current = true;
    setChecking(true);
    try {
      const response = await activeFetch(CUTOVER_STATUS_PATH, {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return;

      const generationHeader = response.headers.get(CUTOVER_GENERATION_HEADER);
      const rawJson = (await response.json()) as unknown;
      const parsed = normalizeCutoverStatusPayload(rawJson);
      if (!parsed) return;

      // If the new opengame-cloud backend has already taken over this origin, treat as completed
      // even if this old browser tab slept through the migrating window.
      const resolvedPhase: CutoverPhase =
        generationHeader === 'opengame-cloud' || parsed.generation === 'opengame-cloud'
          ? 'completed'
          : parseCutoverPhase(parsed.phase);

      setServerStatus({
        ...parsed,
        phase: resolvedPhase,
      });
    } catch {
      // Transient network errors during cutover are expected; keep current UI state and retry next tick.
    } finally {
      inFlightRef.current = false;
      setChecking(false);
    }
  }, [enabled, fetcher, previewPhase]);

  useEffect(() => {
    if (!enabled || previewPhase !== null) return;
    let timer: number | undefined;
    let disposed = false;

    const clearTimer = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };

    const scheduleNext = () => {
      clearTimer();
      if (disposed || document.hidden) return;
      const interval =
        phaseRef.current === 'migrating' ? POLL_INTERVAL_MIGRATING_MS : POLL_INTERVAL_NORMAL_MS;
      timer = window.setTimeout(() => {
        void checkNow().finally(scheduleNext);
      }, interval);
    };

    void checkNow().finally(scheduleNext);

    const onWake = () => {
      if (document.hidden) {
        clearTimer();
        return;
      }
      void checkNow().finally(scheduleNext);
    };

    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      disposed = true;
      clearTimer();
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [enabled, previewPhase, checkNow]);

  return {
    status: effectiveStatus,
    bannerDismissed,
    checking,
    previewPhase,
    setPreviewPhase,
    dismissBanner,
    checkNow,
  };
}
