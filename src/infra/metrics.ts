export type MetricType = 'counter' | 'gauge';

interface SeriesValue {
  labels: Array<[string, string]>;
  value: number;
}

interface Series {
  type: MetricType;
  help: string;
  values: Map<string, SeriesValue>;
}

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function normalizeLabels(labels: Record<string, string>): Array<[string, string]> {
  return Object.keys(labels).sort().map((key) => {
    if (!LABEL_NAME_RE.test(key)) throw new Error(`非法指标标签名: ${key}`);
    return [key, labels[key]] as [string, string];
  });
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

/** 极简 Prometheus 文本格式注册表；不引入任何运行时依赖。 */
export class Metrics {
  private readonly series = new Map<string, Series>();

  register(name: string, type: MetricType, help: string): void {
    if (!METRIC_NAME_RE.test(name)) throw new Error(`非法指标名: ${name}`);
    const existing = this.series.get(name);
    if (existing) {
      if (existing.type !== type) throw new Error(`指标类型冲突: ${name}`);
      return;
    }
    this.series.set(name, { type, help, values: new Map() });
  }

  inc(name: string, labels: Record<string, string> = {}, value = 1): void {
    const series = this.require(name);
    if (!Number.isFinite(value)) return;
    const normalized = normalizeLabels(labels);
    const key = JSON.stringify(normalized);
    const entry = series.values.get(key);
    if (entry) entry.value += value;
    else series.values.set(key, { labels: normalized, value });
  }

  set(name: string, labels: Record<string, string>, value: number): void {
    const series = this.require(name);
    if (!Number.isFinite(value)) return;
    const normalized = normalizeLabels(labels);
    series.values.set(JSON.stringify(normalized), { labels: normalized, value });
  }

  private require(name: string): Series {
    const series = this.series.get(name);
    if (!series) throw new Error(`未注册指标: ${name}`);
    return series;
  }

  render(): string {
    const lines: string[] = [];
    for (const name of [...this.series.keys()].sort()) {
      const series = this.series.get(name) as Series;
      lines.push(`# HELP ${name} ${series.help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')}`);
      lines.push(`# TYPE ${name} ${series.type}`);
      const entries = [...series.values.entries()].sort(([a], [b]) => a.localeCompare(b));
      for (const [, entry] of entries) {
        const labelText = entry.labels.length
          ? `{${entry.labels.map(([key, value]) => `${key}="${escapeLabelValue(value)}"`).join(',')}}`
          : '';
        lines.push(`${name}${labelText} ${entry.value}`);
      }
    }
    return lines.length > 0 ? lines.join('\n') + '\n' : '';
  }
}
