import type { MiddlewareHandler } from 'hono';
import type { AuthEnv } from '../auth/middleware.ts';

type LabelValue = string | number;
type Labels = Record<string, LabelValue>;

function escapeLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
}

function labelString(labels: Labels): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  return `{${keys.map(key => `${key}="${escapeLabel(String(labels[key]))}"`).join(',')}}`;
}

function metricName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_:]/g, '_');
}

interface CounterSeries {
  help: string;
  values: Map<string, { labels: Labels; value: number }>;
}

interface GaugeSeries {
  help: string;
  values: Map<string, { labels: Labels; value: number }>;
}

interface HistogramSeries {
  help: string;
  buckets: number[];
  values: Map<string, { labels: Labels; counts: number[]; sum: number; count: number }>;
}

const DEFAULT_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

/** Minimal dependency-free Prometheus text exposition registry. */
export class MetricsRegistry {
  private readonly counters = new Map<string, CounterSeries>();
  private readonly gauges = new Map<string, GaugeSeries>();
  private readonly histograms = new Map<string, HistogramSeries>();

  inc(name: string, labels: Labels = {}, value = 1, help = ''): void {
    const key = metricName(name);
    let series = this.counters.get(key);
    if (!series) {
      series = { help: help || `${key} counter`, values: new Map() };
      this.counters.set(key, series);
    }
    const labelKey = JSON.stringify(Object.keys(labels).sort().map(k => [k, labels[k]]));
    const entry = series.values.get(labelKey);
    if (entry) entry.value += value;
    else series.values.set(labelKey, { labels: { ...labels }, value });
  }

  setGauge(name: string, value: number, labels: Labels = {}, help = ''): void {
    const key = metricName(name);
    let series = this.gauges.get(key);
    if (!series) {
      series = { help: help || `${key} gauge`, values: new Map() };
      this.gauges.set(key, series);
    }
    const labelKey = JSON.stringify(Object.keys(labels).sort().map(k => [k, labels[k]]));
    series.values.set(labelKey, { labels: { ...labels }, value });
  }

  observe(name: string, value: number, labels: Labels = {}, buckets: number[] = DEFAULT_BUCKETS, help = ''): void {
    const key = metricName(name);
    let series = this.histograms.get(key);
    if (!series) {
      series = { help: help || `${key} histogram`, buckets: [...buckets].sort((a, b) => a - b), values: new Map() };
      this.histograms.set(key, series);
    }
    const labelKey = JSON.stringify(Object.keys(labels).sort().map(k => [k, labels[k]]));
    let entry = series.values.get(labelKey);
    if (!entry) {
      entry = { labels: { ...labels }, counts: new Array(series.buckets.length).fill(0), sum: 0, count: 0 };
      series.values.set(labelKey, entry);
    }
    entry.count += 1;
    entry.sum += value;
    for (let index = 0; index < series.buckets.length; index += 1) {
      if (value <= series.buckets[index]) entry.counts[index] += 1;
    }
  }

  counterValue(name: string, labels: Labels = {}): number {
    const series = this.counters.get(metricName(name));
    if (!series) return 0;
    const labelKey = JSON.stringify(Object.keys(labels).sort().map(k => [k, labels[k]]));
    return series.values.get(labelKey)?.value ?? 0;
  }

  render(): string {
    const lines: string[] = [];
    for (const [name, series] of [...this.counters.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`# HELP ${name} ${series.help}`, `# TYPE ${name} counter`);
      for (const { labels, value } of series.values.values()) {
        lines.push(`${name}${labelString(labels)} ${value}`);
      }
    }
    for (const [name, series] of [...this.gauges.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`# HELP ${name} ${series.help}`, `# TYPE ${name} gauge`);
      for (const { labels, value } of series.values.values()) {
        lines.push(`${name}${labelString(labels)} ${Number.isFinite(value) ? value : 0}`);
      }
    }
    for (const [name, series] of [...this.histograms.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`# HELP ${name} ${series.help}`, `# TYPE ${name} histogram`);
      for (const { labels, counts, sum, count } of series.values.values()) {
        for (let index = 0; index < series.buckets.length; index += 1) {
          lines.push(`${name}_bucket${labelString({ ...labels, le: String(series.buckets[index]) })} ${counts[index]}`);
        }
        lines.push(`${name}_bucket${labelString({ ...labels, le: '+Inf' })} ${count}`);
        lines.push(`${name}_sum${labelString(labels)} ${sum}`);
        lines.push(`${name}_count${labelString(labels)} ${count}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

/** Normalize high-cardinality path segments into stable route labels. */
export function normalizeMetricsPath(rawPath: string, routePath?: string): string {
  if (routePath && routePath !== '/*' && routePath !== '*') return routePath;
  return rawPath
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '/:id')
    .replace(/\/[0-9a-f]{16,}/gi, '/:id')
    .replace(/\/\d+(?=\/|$)/g, '/:n')
    .slice(0, 160);
}

export function createMetricsMiddleware(metrics: MetricsRegistry): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    if (c.req.path === '/metrics') return next();
    const startedAt = Date.now();
    let threw = false;
    try {
      await next();
    } catch (error) {
      threw = true;
      throw error;
    } finally {
      const durationMs = Math.max(0, Date.now() - startedAt);
      let status = 500;
      if (!threw) {
        try {
          status = c.res?.status ?? 200;
        } catch {
          status = 500;
        }
      }
      const routePath = (c.req as unknown as { routePath?: string }).routePath;
      const route = normalizeMetricsPath(c.req.path, routePath);
      metrics.inc('openmotion_http_requests_total', { method: c.req.method, status: String(status), route }, 1, 'Total HTTP requests');
      metrics.observe('openmotion_http_request_duration_ms', durationMs, { method: c.req.method, route }, DEFAULT_BUCKETS, 'HTTP request duration in milliseconds');
    }
  };
}
