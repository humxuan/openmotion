import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { createRedisClient } from '../infra/redis.ts';

export const AGENT_RUN_QUEUE = 'agent-run';

export const agentRunJobSchema = z.object({
  runId: z.string().uuid(),
  workspaceId: z.string().uuid(),
});

export type AgentRunJobPayload = z.infer<typeof agentRunJobSchema>;

export interface AgentRunQueue {
  enqueueRun(payload: AgentRunJobPayload): Promise<void>;
  close?(): Promise<void>;
}

export function validateAgentRunJob(payload: unknown): AgentRunJobPayload {
  return agentRunJobSchema.parse(payload);
}

/** BullMQ producer for hosted agent runs (attempts: 1 — paid/LLM runs never auto-replay). */
export class BullAgentRunQueue implements AgentRunQueue {
  private readonly queue: Queue;
  private readonly connection: Redis;

  constructor(redisUrl: string) {
    this.connection = createRedisClient(redisUrl, 'bullmq');
    this.queue = new Queue(AGENT_RUN_QUEUE, {
      connection: this.connection,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { age: 3_600, count: 1_000 },
        removeOnFail: { age: 86_400, count: 2_000 },
      },
    });
  }

  async enqueueRun(payload: AgentRunJobPayload): Promise<void> {
    const validated = validateAgentRunJob(payload);
    await this.queue.add('agent_run', validated, { jobId: validated.runId });
  }

  async close(): Promise<void> {
    await this.queue.close().catch(() => undefined);
    await this.connection.quit().catch(() => undefined);
  }
}
