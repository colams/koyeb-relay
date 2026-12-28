export type MetricType = 'counter' | 'gauge';

interface SeriesValue {
  labels: Array<[string, string]>;
  value: number;
}

interface Series {
  type: MetricType;
  help: string;
  values: Map<string, SeriesValue>;
  /** 无标签的单一序列（避免每次 JSON.stringify([])）。 */
  emptyEntry?: SeriesValue;
  /** 单标签热路径缓存：key = name + \0 + value。 */
  singleLabelCache?: Map<string, SeriesValue>;
}

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const EMPTY_LABEL_KEY = '[]';
const MAX_SINGLE_LABEL_CACHE = 512;

function normalizeLabels(labels: Record<string, string>): Array<[string, string]> {
  return Object.keys(labels).sort().map((key) => {
    if (!LABEL_NAME_RE.test(key)) throw new Error('非法指标标签名: ' + key);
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
    if (!METRIC_NAME_RE.test(name)) throw new Error('非法指标名: ' + name);
    const existing = this.series.get(name);
    if (existing) {
      if (existing.type !== type) throw new Error('指标类型冲突: ' + name);
      return;
    }
    this.series.set(name, { type, help, values: new Map() });
  }

  inc(name: string, labels: Record<string, string> = {}, value = 1): void {
    const series = this.require(name);
    if (!Number.isFinite(value)) return;
    this.entryFor(series, labels).value += value;
  }

  set(name: string, labels: Record<string, string>, value: number): void {
    const series = this.require(name);
    if (!Number.isFinite(value)) return;
    this.entryFor(series, labels).value = value;
  }

  /** 热路径：数据帧级 inc 每次都会调用；0/1 个标签避免排序、数组分配与 JSON.stringify。 */
  private entryFor(series: Series, labels: Record<string, string>): SeriesValue {
    const keys = Object.keys(labels);
    if (keys.length === 0) {
      if (!series.emptyEntry) {
        const entry: SeriesValue = { labels: [], value: 0 };
        series.emptyEntry = entry;
        series.values.set(EMPTY_LABEL_KEY, entry);
      }
      return series.emptyEntry;
    }
    if (keys.length === 1) {
      const labelName = keys[0];
      if (!LABEL_NAME_RE.test(labelName)) throw new Error('非法指标标签名: ' + labelName);
      const labelValue = labels[labelName];
      const cacheKey = labelName + '\u0000' + labelValue;
      let cache = series.singleLabelCache;
      if (!cache) {
        cache = new Map();
        series.singleLabelCache = cache;
      }
      const cached = cache.get(cacheKey);
      if (cached) return cached;
      if (cache.size < MAX_SINGLE_LABEL_CACHE) {
        const entry: SeriesValue = { labels: [[labelName, labelValue]], value: 0 };
        cache.set(cacheKey, entry);
        series.values.set(JSON.stringify(entry.labels), entry);
        return entry;
      }
      // 标签取值过多时退回通用路径，避免缓存无限增长。
      const normalized: Array<[string, string]> = [[labelName, labelValue]];
      const key = JSON.stringify(normalized);
      let entry = series.values.get(key);
      if (!entry) {
        entry = { labels: normalized, value: 0 };
        series.values.set(key, entry);
      }
      return entry;
    }
    const normalized = normalizeLabels(labels);
    const key = JSON.stringify(normalized);
    let entry = series.values.get(key);
    if (!entry) {
      entry = { labels: normalized, value: 0 };
      series.values.set(key, entry);
    }
    return entry;
  }

  private require(name: string): Series {
    const series = this.series.get(name);
    if (!series) throw new Error('未注册指标: ' + name);
    return series;
  }

  render(): string {
    const lines: string[] = [];
    for (const name of [...this.series.keys()].sort()) {
      const series = this.series.get(name) as Series;
      lines.push('# HELP ' + name + ' ' + series.help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n'));
      lines.push('# TYPE ' + name + ' ' + series.type);
      const entries = [...series.values.entries()].sort(([a], [b]) => a.localeCompare(b));
      for (const [, entry] of entries) {
        const labelText = entry.labels.length
          ? '{' + entry.labels.map(([key, value]) => key + '="' + escapeLabelValue(value) + '"').join(',') + '}'
          : '';
        lines.push(name + labelText + ' ' + entry.value);
      }
    }
    return lines.length > 0 ? lines.join('\n') + '\n' : '';
  }
}
