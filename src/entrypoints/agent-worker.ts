import { createDbHandle, type Database } from '../db/client.ts';
import { createBillingServiceForDb } from '../billing/runtime.ts';
import type { BillingService } from '../billing/service.ts';
import { createPlatformModelGateway } from '../services/model-gateway.ts';
import { ProviderCredentialService } from '../providers/credentials.ts';
import { AgentLlm } from '../agent/llm.ts';
import { parseAllowedAgentTools, RemoteAgentToolRuntime } from '../agent/tools.ts';
import { AgentRunner } from '../agent/runner.ts';
import { ReferenceIngestor } from '../agent/reference-ingest.ts';
import { RedisAgentEventStore } from '../agent/stream.ts';
import { createPgAgentStore } from '../agent/store.ts';
import { getConfig, type AppConfig } from '../infra/config.ts';
import { createLogger, type Logger } from '../infra/logger.ts';
import { createRedisClient } from '../infra/redis.ts';
import { ShutdownCoordinator } from '../infra/shutdown.ts';
import { StorageService } from '../infra/storage.ts';
import { createModerationServiceForDb } from '../moderation/service.ts';
import { startAgentRunWorker, type AgentRunWorkerHandle } from '../workers/agent-runner.ts';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export interface AgentWorkerHandle extends AgentRunWorkerHandle {
  readonly config: AppConfig;
  close(): Promise<void>;
}

export interface RunAgentWorkerOptions {
  readonly config?: AppConfig;
  readonly logger?: Logger;
  readonly installSignals?: boolean;
}

/**
 * Boot the hosted agent worker (`WORKER_ROLE=agent`): connects DB, Redis Streams,
 * model gateway, billing ledger and the API internal tool endpoint.
 */
export async function runAgentWorkerEntrypoint(options: RunAgentWorkerOptions = {}): Promise<AgentWorkerHandle> {
  const config = options.config ?? getConfig();
  const logger = options.logger ?? createLogger({
    level: config.LOG_LEVEL,
    bindings: { service: 'worker-agent', role: 'agent' },
  });
  if (!config.SAAS_AGENT_ENABLED) {
    throw new Error('SAAS_AGENT_ENABLED must be true to boot the hosted agent worker.');
  }
  if (!config.SERVICE_TOKEN_SECRET || config.SERVICE_TOKEN_SECRET.length < 16) {
    throw new Error('SERVICE_TOKEN_SECRET (minimum 16 characters) is required for the hosted agent worker.');
  }
  const shutdown = new ShutdownCoordinator({ logger, timeoutMs: 30_000 });
  const dbHandle = createDbHandle({ connectionString: config.DATABASE_URL, max: config.PG_POOL_MAX });
  shutdown.register('postgres', () => dbHandle.close?.());

  const billing: BillingService | undefined = config.SAAS_BILLING_ENABLED
    ? createBillingServiceForDb(dbHandle.db as Database, config)
    : undefined;
  const credentials = new ProviderCredentialService({ db: dbHandle.db as Database, config });
  const moderation = config.MODERATION_ENABLED
    ? createModerationServiceForDb(dbHandle.db as Database, config)
    : undefined;
  const gateway = createPlatformModelGateway(config, {
    own: {
      db: dbHandle.db as Database,
      credentials,
      logger,
      ...(billing ? { billing } : {}),
      ...(moderation ? { moderation } : {}),
    },
  });
  const storage = new StorageService({
    textRevisionDb: dbHandle.db as Database,
    bucket: config.S3_BUCKET,
    region: config.S3_REGION,
    endpoint: config.S3_ENDPOINT,
    publicEndpoint: config.S3_PUBLIC_ENDPOINT,
    accessKeyId: config.S3_ACCESS_KEY_ID,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY,
    forcePathStyle: config.S3_FORCE_PATH_STYLE,
    defaultPresignPutTtlSec: config.S3_PRESIGN_PUT_TTL_SEC,
    defaultPresignGetTtlSec: config.S3_PRESIGN_GET_TTL_SEC,
    publicOrigin: config.APP_PUBLIC_ORIGIN,
  });
  shutdown.register('storage', () => { storage.close(); });
  const referenceIngestor = config.AGENT_REFERENCE_INGEST_ENABLED
    ? new ReferenceIngestor({
        storage,
        gateway,
        ...(moderation ? { moderation } : {}),
        ...(config.AGENT_REFERENCE_MAX_BYTES !== undefined ? { maxBytes: config.AGENT_REFERENCE_MAX_BYTES } : {}),
        ...(config.AGENT_REFERENCE_KEYFRAMES !== undefined ? { keyframes: config.AGENT_REFERENCE_KEYFRAMES } : {}),
        ...(config.AGENT_REFERENCE_TIMEOUT_MS !== undefined ? { totalTimeoutMs: config.AGENT_REFERENCE_TIMEOUT_MS } : {}),
        ...(config.AGENT_ASR_MODEL ? { asrModel: config.AGENT_ASR_MODEL } : {}),
        ...(config.AGENT_REFERENCE_LANGUAGE ? { language: config.AGENT_REFERENCE_LANGUAGE } : {}),
        logger: {
          info: (message, meta) => logger.info(message, meta),
          warn: (message, meta) => logger.warn(message, meta),
        },
      })
    : undefined;

  const redis = createRedisClient(config.REDIS_URL, 'command');
  shutdown.register('redis-events', async () => { await redis.quit().catch(() => undefined); });
  const events = new RedisAgentEventStore(redis);
  const store = createPgAgentStore(dbHandle.db as Database);
  const llm = new AgentLlm(gateway);
  const tools = new RemoteAgentToolRuntime({
    baseUrl: config.AGENT_API_BASE_URL ?? `http://127.0.0.1:${config.PORT}`,
    secret: config.SERVICE_TOKEN_SECRET,
    ...(config.APP_PUBLIC_ORIGIN ? { publicOrigin: config.APP_PUBLIC_ORIGIN } : {}),
    allowedTools: parseAllowedAgentTools(config.AGENT_ALLOWED_TOOLS),
  });
  const runner = new AgentRunner({
    store,
    events,
    llm,
    tools,
    ...(referenceIngestor ? { referenceIngestor } : {}),
    billing,
    config,
    logger: {
      info: (message, meta) => logger.info(message, meta),
      warn: (message, meta) => logger.warn(message, meta),
    },
  });
  const handle = startAgentRunWorker({ config, logger, runner });
  shutdown.register('agent-worker', () => handle.close());
  if (options.installSignals !== false) {
    shutdown.installSignalHandlers();
  }
  let closed = false;
  return {
    worker: handle.worker,
    config,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await shutdown.shutdown('manual');
    },
  };
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectEntry()) {
  runAgentWorkerEntrypoint({ installSignals: true }).catch((error) => {
    const logger = createLogger({ level: 'error', bindings: { service: 'agent-worker-entrypoint' } });
    logger.error('Fatal agent worker startup failure', { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  });
}
