import { cloudPhase1Tools } from '../../shared/phase1-tools.ts';
import { AgentError } from './errors.ts';
import { createServiceToken } from './service-auth.ts';

export interface AgentToolDef {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface AgentToolContext {
  runId: string;
  workspaceId: string;
  userId: string;
  projectId?: string | null;
  signal?: AbortSignal;
}

export interface AgentToolResult {
  text: string;
  structured?: Record<string, unknown>;
  isError?: boolean;
}

export interface AgentToolRuntime {
  listTools(): Promise<AgentToolDef[]>;
  execute(name: string, args: Record<string, unknown>, ctx: AgentToolContext): Promise<AgentToolResult>;
}

/** Default tool whitelist exposed to hosted agent runs. */
export const DEFAULT_AGENT_ALLOWED_TOOLS: readonly string[] = [
  'openmotion_assets_use',
  'openmotion_assets',
  'openmotion_media_use',
  'openmotion_import_assets',
  'openmotion_list_templates',
  'openmotion_get_template',
  'openmotion_list_skills',
  'openmotion_get_skill',
  'openmotion_create_project',
  'openmotion_get_project',
  'openmotion_edit_project',
  'openmotion_open_preview',
  'openmotion_export_request',
  'openmotion_list_versions',
  'openmotion_restore_version',
  'openmotion_export_cancel',
  'openmotion_manage_project',
  'openmotion_show_video',
];

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function parseAllowedAgentTools(raw: string | undefined): string[] {
  if (!raw?.trim()) return [...DEFAULT_AGENT_ALLOWED_TOOLS];
  const trimmed = raw.trim();
  if (trimmed === '*') return ['*'];
  return trimmed.split(',').map(name => name.trim()).filter(Boolean);
}

/** Build function-calling tool definitions from the shared MCP tool registry. */
export function listAgentToolDefs(options: {
  publicOrigin?: string;
  allowedTools?: readonly string[];
} = {}): AgentToolDef[] {
  const allowed = options.allowedTools && options.allowedTools.length > 0
    ? new Set(options.allowedTools)
    : new Set(DEFAULT_AGENT_ALLOWED_TOOLS);
  const allowAll = allowed.has('*');
  return cloudPhase1Tools(options.publicOrigin)
    .filter(tool => allowAll || allowed.has(tool.name))
    .map((rawTool) => {
      const tool = rawTool as {
        name: string;
        description?: unknown;
        title?: unknown;
        inputSchema?: unknown;
      };
      const description = typeof tool.description === 'string'
        ? tool.description
        : typeof tool.title === 'string'
          ? tool.title
          : tool.name;
      return {
        name: tool.name,
        description: truncate(description, 1_200),
        parameters: (tool.inputSchema && typeof tool.inputSchema === 'object'
          ? tool.inputSchema
          : { type: 'object', properties: {} }) as Record<string, unknown>,
      };
    });
}

export function summarizeToolValue(value: unknown, maxChars = 1_500): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const json = safeJson(record);
    if (json.length <= maxChars) return record;
    return { truncated: true, preview: json.slice(0, maxChars) };
  }
  if (typeof value === 'string') {
    return value.length <= maxChars ? { text: value } : { truncated: true, text: value.slice(0, maxChars) };
  }
  return { value };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

export interface RemoteAgentToolRuntimeOptions {
  baseUrl: string;
  secret: string;
  publicOrigin?: string;
  allowedTools?: readonly string[];
  ttlSec?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

/**
 * Worker-side tool runtime. Tool definitions come from the shared registry while
 * execution goes through the API internal endpoint authenticated as a scoped service
 * identity (`SERVICE_TOKEN`), so the worker never holds workspace data credentials.
 */
export class RemoteAgentToolRuntime implements AgentToolRuntime {
  private readonly options: RemoteAgentToolRuntimeOptions;
  private readonly fetchImpl: typeof fetch;
  private defs: AgentToolDef[] | null = null;

  constructor(options: RemoteAgentToolRuntimeOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private allowedNames(): Set<string> {
    return new Set(
      this.options.allowedTools && this.options.allowedTools.length > 0
        ? this.options.allowedTools
        : DEFAULT_AGENT_ALLOWED_TOOLS,
    );
  }

  async listTools(): Promise<AgentToolDef[]> {
    if (!this.defs) {
      this.defs = listAgentToolDefs({
        ...(this.options.publicOrigin ? { publicOrigin: this.options.publicOrigin } : {}),
        allowedTools: [...this.allowedNames()],
      });
    }
    return this.defs;
  }

  async execute(name: string, args: Record<string, unknown>, ctx: AgentToolContext): Promise<AgentToolResult> {
    const allowed = this.allowedNames();
    if (!allowed.has('*') && !allowed.has(name)) {
      throw new AgentError('agent_tool_denied', `Tool '${name}' is not permitted for hosted agent runs.`);
    }
    const token = createServiceToken(this.options.secret, {
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      runId: ctx.runId,
      ...(this.options.ttlSec ? { ttlSec: this.options.ttlSec } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
    });
    const base = this.options.baseUrl.replace(/\/+$/, '');
    let response: Response;
    try {
      response = await this.fetchImpl(`${base}/motion-api/internal/agent/tools`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          tool: name,
          arguments: args,
          runId: ctx.runId,
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
        }),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    } catch (error) {
      if (ctx.signal?.aborted) throw new AgentError('agent_canceled');
      throw new AgentError('agent_tool_failed', 'Agent tool request failed: network error.');
    }
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
      body = text ? JSON.parse(text) as Record<string, unknown> : {};
    } catch {
      body = {};
    }
    if (!response.ok) {
      const message = typeof body.error === 'string' ? body.error : `Tool request failed (HTTP ${response.status}).`;
      throw new AgentError('agent_tool_failed', message.slice(0, 300));
    }
    const resultText = typeof body.result === 'string'
      ? body.result
      : typeof body.text === 'string'
        ? body.text
        : safeJson(body.structured ?? body.result ?? null);
    return {
      text: resultText,
      ...(body.structured && typeof body.structured === 'object'
        ? { structured: body.structured as Record<string, unknown> }
        : {}),
      ...(body.isError === true ? { isError: true } : {}),
    };
  }
}
