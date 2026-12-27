import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { useI18n } from '../i18n/I18n';

interface AgentStreamEvent {
  type?: string;
  delta?: string;
  tool?: string;
  preview?: string;
  status?: string;
  errorMessage?: string;
  result?: { text?: string; projectId?: string };
}

interface DisplayEvent {
  type: string;
  text: string;
}

function describeEvent(event: AgentStreamEvent, t: (key: string, vars?: Record<string, string>) => string): DisplayEvent {
  const type = typeof event.type === 'string' ? event.type : 'update';
  if (type === 'text.delta') return { type, text: typeof event.delta === 'string' ? event.delta : '' };
  if (type === 'tool.call') {
    const tool = typeof event.tool === 'string' ? event.tool : 'tool';
    return { type, text: t('Hosted tool call: {tool}', { tool }) };
  }
  if (type === 'tool.result') {
    const tool = typeof event.tool === 'string' ? event.tool : 'tool';
    const preview = typeof event.preview === 'string' ? event.preview.slice(0, 160) : '';
    return { type, text: `${t('Hosted tool result: {tool}', { tool })}${preview ? ` — ${preview}` : ''}` };
  }
  if (type === 'run.started') return { type, text: t('Hosted agent is starting') };
  if (type === 'run.succeeded') {
    const text = typeof event.result?.text === 'string' ? event.result.text : t('Hosted agent finished');
    return { type, text };
  }
  if (type === 'run.canceled') return { type, text: t('Hosted agent status: {status}', { status: 'canceled' }) };
  if (type === 'run.failed') {
    const error = typeof event.errorMessage === 'string' ? event.errorMessage : 'failed';
    return { type, text: t('Hosted agent failed: {error}', { error }) };
  }
  return { type, text: t('Hosted agent status: {status}', { status: type }) };
}

/**
 * Self-hosted hosted-agent chat overlay. Creates /agent/runs, consumes the SSE
 * event stream (text deltas, tool calls/results, terminal state) and can cancel
 * an in-flight run. Uses the existing Studio auth session.
 */
export function AgentChatPanel() {
  const { t } = useI18n();
  const [prompt, setPrompt] = useState('');
  const [referenceUrl, setReferenceUrl] = useState('');
  const [runId, setRunId] = useState<string | null>(null);
  const [status, setStatus] = useState('idle');
  const [events, setEvents] = useState<DisplayEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const consumeStream = useCallback(async (id: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const response = await fetch(`/motion-api/agent/runs/${encodeURIComponent(id)}/stream`, {
        headers: { Accept: 'text/event-stream' },
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        setBusy(false);
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          const dataLine = chunk.split('\n').find(line => line.startsWith('data:'));
          if (!dataLine) continue;
          try {
            const parsed = JSON.parse(dataLine.slice(5).trim()) as AgentStreamEvent;
            const described = describeEvent(parsed, t);
            setEvents(previous => [...previous.slice(-199), described]);
            if (parsed.type === 'tool.call' || parsed.type === 'tool.result' || parsed.type === 'run.failed' || parsed.type === 'run.succeeded' || parsed.type === 'run.started') {
              if (typeof parsed.tool === 'string') setStatus(parsed.type === 'tool.call' ? `tool:${parsed.tool}` : status);
            }
            if (parsed.type === 'run.succeeded' || parsed.type === 'run.failed' || parsed.type === 'run.canceled') {
              setStatus(parsed.type === 'run.succeeded' ? 'succeeded' : parsed.type === 'run.canceled' ? 'canceled' : 'failed');
              setBusy(false);
            }
          } catch {
            // ignore malformed stream chunk
          }
        }
      }
      setBusy(false);
    } catch (streamError) {
      if (controller.signal.aborted) return;
      setError(streamError instanceof Error ? streamError.message : 'stream_error');
      setBusy(false);
    }
  }, [status, t]);

  const startRun = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    setEvents([]);
    setStatus('queued');
    setRunId(null);
    try {
      const response = await fetch('/motion-api/agent/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          prompt: trimmed,
          ...(referenceUrl.trim() ? { referenceUrl: referenceUrl.trim() } : {}),
        }),
      });
      const body = await response.json().catch(() => ({})) as { runId?: string; error?: string };
      if (!response.ok || typeof body.runId !== 'string') {
        setError(typeof body.error === 'string' ? body.error : 'agent_request_failed');
        setStatus('failed');
        setBusy(false);
        return;
      }
      setRunId(body.runId);
      void consumeStream(body.runId);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'agent_request_failed');
      setStatus('failed');
      setBusy(false);
    }
  };

  const cancelRun = async () => {
    if (!runId) return;
    try {
      await fetch(`/motion-api/agent/runs/${encodeURIComponent(runId)}/cancel`, {
        method: 'POST',
        credentials: 'same-origin',
      });
    } catch {
      // cancellation is best-effort; the stream reports the terminal state
    }
  };

  return (
    <section className="om-card om-card-stack" data-saas-agent="" aria-labelledby="om-saas-agent-title">
      <h2 id="om-saas-agent-title" className="om-subtitle">{t('Hosted agent')}</h2>
      <form
        className="om-card-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void startRun();
        }}
      >
        <label className="om-field">
          {t('Describe the video you want to produce')}
          <textarea
            rows={3}
            maxLength={20000}
            value={prompt}
            disabled={busy}
            onChange={event => setPrompt(event.target.value)}
            aria-label={t('Describe the video you want to produce')}
          />
        </label>
        <label className="om-field">
          {t('Reference video link (optional)')}
          <input
            type="url"
            value={referenceUrl}
            disabled={busy}
            placeholder="https://"
            onChange={event => setReferenceUrl(event.target.value)}
            aria-label={t('Reference video link (optional)')}
          />
        </label>
        <div className="om-settings-row">
          <Button variant="ghost" className="om-button h-auto" data-primary type="submit" disabled={busy || !prompt.trim()}>
            {t('Start hosted agent')}
          </Button>
          {runId && busy ? (
            <Button variant="ghost" className="om-button h-auto" type="button" onClick={() => void cancelRun()}>
              {t('Cancel hosted run')}
            </Button>
          ) : null}
        </div>
      </form>
      <div role="status" aria-live="polite">
        <p className="om-muted">{t('Hosted agent status: {status}', { status })}</p>
        {error ? <p role="alert">{t('Hosted agent failed: {error}', { error })}</p> : null}
      </div>
      {events.length === 0 ? (
        <p className="om-muted">{t('No hosted agent events yet.')}</p>
      ) : (
        <ul className="om-card-stack">
          {events.map((event, index) => (
            <li key={`${index}-${event.type}`}>{event.text}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
