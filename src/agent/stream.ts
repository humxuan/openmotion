import type { Redis } from 'ioredis';

export const AGENT_EVENT_TTL_SECONDS = 7 * 24 * 60 * 60;

export type AgentEventType =
  | 'run.started'
  | 'text.delta'
  | 'tool.call'
  | 'tool.result'
  | 'job.update'
  | 'run.succeeded'
  | 'run.failed'
  | 'run.canceled';

export interface AgentRunEvent {
  type: AgentEventType;
  runId: string;
  [key: string]: unknown;
}

export interface StoredAgentEvent {
  id: string;
  event: AgentRunEvent;
}

export interface AgentEventStore {
  publish(runId: string, event: AgentRunEvent): Promise<string>;
  list(runId: string, options?: { afterId?: string; limit?: number }): Promise<StoredAgentEvent[]>;
}

export function agentEventsKey(runId: string): string {
  return `om:agent:run:${runId}:events`;
}

export class MemoryAgentEventStore implements AgentEventStore {
  private readonly streams = new Map<string, StoredAgentEvent[]>();
  private counter = 0;

  async publish(runId: string, event: AgentRunEvent): Promise<string> {
    const list = this.streams.get(runId) ?? [];
    this.counter += 1;
    const id = `0-${this.counter}`;
    list.push({ id, event: { ...event, runId } });
    if (list.length > 5_000) list.splice(0, list.length - 5_000);
    this.streams.set(runId, list);
    return id;
  }

  async list(runId: string, options: { afterId?: string; limit?: number } = {}): Promise<StoredAgentEvent[]> {
    const list = this.streams.get(runId) ?? [];
    const start = options.afterId ? list.findIndex(item => item.id === options.afterId) + 1 : 0;
    if (start < 0) return [];
    const limit = Math.max(1, Math.min(options.limit ?? 500, 2_000));
    return list.slice(start, start + limit).map(item => ({ id: item.id, event: { ...item.event } }));
  }
}

/** Redis Stream backed event store for SSE subscribers across API and agent worker processes. */
export class RedisAgentEventStore implements AgentEventStore {
  private readonly redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  async publish(runId: string, event: AgentRunEvent): Promise<string> {
    const key = agentEventsKey(runId);
    const payload = JSON.stringify({ ...event, runId });
    const id = await this.redis.xadd(key, 'MAXLEN', '~', '5000', '*', 'data', payload);
    await this.redis.expire(key, AGENT_EVENT_TTL_SECONDS);
    return id ?? '0-0';
  }

  async list(runId: string, options: { afterId?: string; limit?: number } = {}): Promise<StoredAgentEvent[]> {
    const key = agentEventsKey(runId);
    const start = options.afterId ? `(${options.afterId}` : '-';
    const count = Math.max(1, Math.min(options.limit ?? 500, 2_000));
    const rows = await this.redis.xrange(key, start, '+', 'COUNT', count);
    const out: StoredAgentEvent[] = [];
    for (const [id, fields] of rows as Array<[string, string[]]>) {
      const dataIndex = fields.findIndex((field, index) => index % 2 === 0 && field === 'data');
      const raw = dataIndex >= 0 ? fields[dataIndex + 1] : undefined;
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as AgentRunEvent;
        if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
          out.push({ id, event: { ...parsed, runId } });
        }
      } catch {
        // skip corrupt entries
      }
    }
    return out;
  }
}
