import * as net from 'node:net';

/** 规范化 IP（去掉 IPv4-mapped 前缀与 IPv6 zone），非法时返回 null。 */
export function normalizeIp(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  let ip = value.trim();
  if (!ip) return null;
  if (ip.startsWith('::ffff:') && net.isIP(ip.slice(7)) === 4) ip = ip.slice(7);
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);
  return net.isIP(ip) ? ip : null;
}

/**
 * 从连接与 X-Forwarded-For 解析客户端 IP。trustProxyHops=0 时忽略 XFF；
 * 否则从 XFF 链右侧数第 trustProxyHops 项（只信任由边缘代理追加的那部分）。
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustProxyHops: number,
): string {
  const remote = normalizeIp(remoteAddress) ?? remoteAddress ?? 'unknown';
  if (trustProxyHops > 0 && forwardedFor !== undefined) {
    const raw = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor;
    const chain = raw.split(',').map((item) => normalizeIp(item)).filter((ip): ip is string => ip !== null);
    const index = chain.length - trustProxyHops;
    if (index >= 0) return chain[index];
  }
  return remote;
}

export interface LimiterOptions {
  /** 每个客户端 IP 的最大活动连接数；0 = 不限制。 */
  maxConnsPerIp: number;
  /** 每个客户端 IP 每分钟最大升级尝试数；0 = 不限制。 */
  ratePerMinute: number;
  now?: () => number;
}

export type AcquireResult =
  | { ok: true; release(): void }
  | { ok: false; reason: 'rate_limited' | 'max_connections_per_ip' };

interface RateRecord {
  windowStartedAt: number;
  count: number;
}

const RATE_WINDOW_MS = 60_000;
const CLEANUP_INTERVAL_MS = 10_000;
const CLEANUP_MIN_ENTRIES = 1_000;
const MAX_WINDOW_ENTRIES = 50_000;

export class ConnectionLimiter {
  private readonly active = new Map<string, number>();
  private readonly windows = new Map<string, RateRecord>();
  private readonly now: () => number;
  private lastCleanupAt = 0;

  constructor(private readonly options: LimiterOptions) {
    this.now = options.now ?? Date.now;
  }

  tryAcquire(clientIp: string): AcquireResult {
    const now = this.now();
    this.maintain(now);
    if (this.options.ratePerMinute > 0) {
      const record = this.windows.get(clientIp);
      if (!record || now - record.windowStartedAt >= RATE_WINDOW_MS) {
        // 重新插入到 Map 末尾，让淘汰时按窗口开始时间保留最新记录。
        if (record) this.windows.delete(clientIp);
        this.windows.set(clientIp, { windowStartedAt: now, count: 1 });
        this.trimWindows();
      } else if (record.count >= this.options.ratePerMinute) {
        return { ok: false, reason: 'rate_limited' };
      } else {
        record.count += 1;
      }
    }
    const current = this.active.get(clientIp) ?? 0;
    if (this.options.maxConnsPerIp > 0 && current >= this.options.maxConnsPerIp) {
      return { ok: false, reason: 'max_connections_per_ip' };
    }
    this.active.set(clientIp, current + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        const count = this.active.get(clientIp) ?? 0;
        if (count <= 1) this.active.delete(clientIp);
        else this.active.set(clientIp, count - 1);
      },
    };
  }

  /** 当前保留的每分钟速率窗口条目数（诊断/测试用）。 */
  get trackedRateWindows(): number {
    return this.windows.size;
  }

  /**
   * 控制 windows Map 的内存：
   * - 每 CLEANUP_INTERVAL_MS 最多做一次全量过期扫描（不再依赖是否触发限流）；
   * - 另外保持硬上限 MAX_WINDOW_ENTRIES：超限时淘汰最旧窗口，避免大量不同 IP 导致无界增长。
   */
  private maintain(now: number): void {
    if (now - this.lastCleanupAt >= CLEANUP_INTERVAL_MS) {
      this.lastCleanupAt = now;
      if (this.windows.size >= CLEANUP_MIN_ENTRIES) {
        for (const [ip, record] of this.windows) {
          if (now - record.windowStartedAt >= RATE_WINDOW_MS) this.windows.delete(ip);
        }
      }
    }
    this.trimWindows();
  }

  private trimWindows(): void {
    while (this.windows.size > MAX_WINDOW_ENTRIES) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}
