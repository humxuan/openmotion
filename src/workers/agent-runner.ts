import { Worker, type Job } from 'bullmq';
import type { AppConfig } from '../infra/config.ts';
import { createRedisClient } from '../infra/redis.ts';
import type { Logger } from '../infra/logger.ts';
import { AGENT_RUN_QUEUE, validateAgentRunJob } from '../agent/queue.ts';
import type { AgentRunner } from '../agent/runner.ts';

export interface StartAgentWorkerDeps {
  readonly config: Pick<AppConfig, 'REDIS_URL'> & Partial<Pick<AppConfig, 'AGENT_CONCURRENCY'>>;
  readonly logger: Logger;
  readonly runner: Pick<AgentRunner, 'run'>;
}

export interface AgentRunWorkerHandle {
  readonly worker: Worker;
  close(): Promise<void>;
}

/** BullMQ consumer for `agent-run` jobs; exports one worker per process. */
export function startAgentRunWorker(deps: StartAgentWorkerDeps): AgentRunWorkerHandle {
  const connection = createRedisClient(deps.config.REDIS_URL, 'bullmq');
  const concurrency = Math.max(1, Math.min(16, Math.floor(deps.config.AGENT_CONCURRENCY ?? 1)));
  const worker = new Worker(
    AGENT_RUN_QUEUE,
    async (job: Job) => {
      const payload = validateAgentRunJob(job.data);
      const run = await deps.runner.run(payload.runId);
      return {
        runId: payload.runId,
        status: run.status,
        stepCount: run.stepCount,
        ...(run.errorCode ? { errorCode: run.errorCode } : {}),
      };
    },
    { connection, concurrency },
  );
  worker.on('failed', (job, error) => {
    deps.logger.warn('Agent run job failed', {
      jobId: job?.id ?? null,
      runId: typeof job?.data?.runId === 'string' ? job.data.runId : null,
      error: error.message,
    });
  });
  worker.on('error', (error) => {
    deps.logger.warn('Agent worker error', { error: error.message });
  });
  return {
    worker,
    async close(): Promise<void> {
      await worker.close().catch(() => undefined);
      await connection.quit().catch(() => undefined);
    },
  };
}
