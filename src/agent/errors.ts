export type AgentErrorCode =
  | 'agent_disabled'
  | 'agent_not_found'
  | 'agent_invalid_argument'
  | 'agent_forbidden'
  | 'agent_unavailable'
  | 'agent_max_steps'
  | 'agent_timeout'
  | 'agent_canceled'
  | 'agent_llm_unavailable'
  | 'agent_llm_failed'
  | 'agent_tool_denied'
  | 'agent_tool_failed'
  | 'agent_failed'
  | 'insufficient_credits'
  | 'spend_cap_exceeded'
  | 'billing_account_restricted';

export class AgentError extends Error {
  readonly code: AgentErrorCode;
  readonly status: number;

  constructor(code: AgentErrorCode, message?: string, status?: number) {
    super(message ?? defaultAgentMessage(code));
    this.name = 'AgentError';
    this.code = code;
    this.status = status ?? defaultAgentStatus(code);
  }

  toJSON(): Record<string, unknown> {
    return { code: this.code, error: this.message };
  }
}

export function defaultAgentStatus(code: AgentErrorCode): number {
  switch (code) {
    case 'agent_not_found':
      return 404;
    case 'agent_forbidden':
    case 'agent_tool_denied':
      return 403;
    case 'agent_unavailable':
    case 'agent_llm_unavailable':
    case 'agent_disabled':
      return 503;
    case 'agent_max_steps':
    case 'agent_timeout':
      return 422;
    case 'agent_canceled':
      return 409;
    case 'insufficient_credits':
    case 'spend_cap_exceeded':
      return 402;
    case 'billing_account_restricted':
      return 403;
    default:
      return 400;
  }
}

export function defaultAgentMessage(code: AgentErrorCode): string {
  switch (code) {
    case 'agent_disabled':
      return 'The hosted agent is disabled (SAAS_AGENT_ENABLED=false).';
    case 'agent_not_found':
      return 'Agent run not found.';
    case 'agent_invalid_argument':
      return 'Invalid agent request.';
    case 'agent_forbidden':
      return 'The agent run is not accessible in this workspace.';
    case 'agent_unavailable':
      return 'The hosted agent runtime is unavailable.';
    case 'agent_max_steps':
      return 'The agent reached the maximum number of steps.';
    case 'agent_timeout':
      return 'The agent exceeded its maximum wall-clock time.';
    case 'agent_canceled':
      return 'The agent run was canceled.';
    case 'agent_llm_unavailable':
      return 'The configured model gateway does not support chat completions.';
    case 'agent_llm_failed':
      return 'The language model request failed.';
    case 'agent_tool_denied':
      return 'The requested tool is not available to the agent.';
    case 'agent_tool_failed':
      return 'The agent tool failed.';
    case 'agent_failed':
      return 'The agent run failed unexpectedly.';
    case 'insufficient_credits':
      return 'Insufficient credits for this agent run.';
    case 'spend_cap_exceeded':
      return 'The workspace spend cap for this period has been reached.';
    case 'billing_account_restricted':
      return 'The workspace billing account is restricted.';
    default:
      return 'The agent run failed.';
  }
}

export function isAgentError(error: unknown): error is AgentError {
  return error instanceof AgentError;
}
