import { randomUUID } from 'node:crypto';
import type { GatewayTaskPollResult } from '../services/model-gateway.ts';

const SYNC_RESULT_TTL_MS = 30 * 60_000;
const MAX_SYNC_RESULTS = 2_000;

const syncResults = new Map<string, { result: GatewayTaskPollResult; expiresAt: number }>();

export function putSyncResult(result: Omit<GatewayTaskPollResult, 'remoteTaskId'>): string {
  const remoteTaskId = `sync_${randomUUID()}`;
  const now = Date.now();
  for (const [key, entry] of syncResults) {
    if (entry.expiresAt <= now) syncResults.delete(key);
  }
  if (syncResults.size >= MAX_SYNC_RESULTS) {
    const oldest = syncResults.keys().next().value;
    if (oldest) syncResults.delete(oldest);
  }
  syncResults.set(remoteTaskId, {
    result: { remoteTaskId, ...result },
    expiresAt: now + SYNC_RESULT_TTL_MS,
  });
  return remoteTaskId;
}

export function getSyncResult(remoteTaskId: string): GatewayTaskPollResult | null {
  const entry = syncResults.get(remoteTaskId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    syncResults.delete(remoteTaskId);
    return null;
  }
  return entry.result;
}

export function clearSyncResults(): void {
  syncResults.clear();
}
