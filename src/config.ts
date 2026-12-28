import type { LogLevel } from './infra/logger.js';
import { parseHostSuffixes } from './security/host-policy.js';
import { loadRegionRouting } from './gateway/region-router.js';
import type { RegionRoutingConfig } from './gateway/region-router.js';

export interface RelayLimits {
  handshakeTimeoutMs: number;
  connectTimeoutMs: number;
  pingIntervalMs: number;
  maxPayloadBytes: number;
  /** 协议层：一条连接内所有流共享的 client→target 待写字节上限；超限只结束触发流（BACKPRESSURE）。 */
  wsHighWaterBytes: number;
  /** Node 实现：target→client 方向 ws.bufferedAmount 达到该值时暂停读取该目标 socket。 */
  wsSendHighWaterBytes: number;
  /** Node 实现：target→client 方向 ws.bufferedAmount 降到该值以下后恢复读取目标 socket。 */
  wsSendLowWaterBytes: number;
  /** 单条 WebSocket 连接内同时活动（opening + open）的流上限（协议常量）。 */
  maxStreamsPerConnection: number;
  maxAddressesPerHost: number;
}

/** 协议层与资源限制常量。connectTimeoutMs 15s：跨境 DNS+TCP 建连实测 3–10s，留足缓冲避免擦边超时。 */
export const LIMITS: RelayLimits = Object.freeze({
  handshakeTimeoutMs: 10_000,
  connectTimeoutMs: 15_000,
  pingIntervalMs: 25_000,
  maxPayloadBytes: 32 * 1024,
  wsHighWaterBytes: 1024 * 1024,
  wsSendHighWaterBytes: 1024 * 1024,
  wsSendLowWaterBytes: 256 * 1024,
  maxStreamsPerConnection: 64,
  maxAddressesPerHost: 16,
});

export interface RelayConfig {
  port: number;
  token: string;
  colams: string;
  /** null = 允许所有合法域名（未设置或 *）；string[] = 后缀白名单。 */
  allowedHosts: string[] | null;
  allowedPorts: Set<number>;
  maxConns: number;
  logLevel: LogLevel;
  docsEnabled: boolean;
  /** 是否挂载 /debug/egress 诊断路由（默认关闭；仍需要 X-Relay-Colams 门禁）。 */
  debugEnabled: boolean;
  /** /debug/egress 向部署方配置的通用出网探针 URL 发起请求；空字符串表示未配置（路由 404）。 */
  egressCheckUrl: string;
  /** /debug/egress 请求探针时使用的方法。 */
  egressCheckMethod: 'GET' | 'POST';
  /** 每个客户端 IP 的最大活动连接数；0 = 不限制。 */
  maxConnsPerIp: number;
  /** 全局最大活动流数（opening + open，跨所有 WebSocket）；0 = 不限制。 */
  maxStreams: number;
  /** 每个客户端 IP 的最大活动流数（opening + open）；0 = 不限制。 */
  maxStreamsPerIp: number;
  /** 每个客户端 IP 每分钟最大升级尝试数；0 = 不限制。 */
  connectRatePerMinute: number;
  /** 信任的反向代理层数（从 X-Forwarded-For 右侧数）；0 = 仅使用 socket 地址。 */
  trustProxyHops: number;
  /** 可选上游出口代理（http://[user:pass@]host:port）；空数组 = 直连目标。 */
  egressProxies: string[];
  /** 仅这些域名后缀走出口代理；null = 配置了代理时所有目标都走。 */
  egressProxyHosts: string[] | null;
  /** 区域网关路由配置（RELAY_REGIONS / RELAY_REGION_PARAM）；routes 为空表示本机处理。 */
  regionRouting: RegionRoutingConfig;
}

/** NestJS DI 的配置注入 token（AppModule.forRoot 提供）。 */
export const RELAY_CONFIG = Symbol('RELAY_CONFIG');

export const DEFAULT_MAX_CONNS = 64;
export const DEFAULT_MAX_STREAMS = 256;
export const DEFAULT_MAX_STREAMS_PER_IP = 128;
export const DEFAULT_ALLOWED_PORTS = '443,80';
export const DEFAULT_COLAMS = 'colams';

const LOG_LEVELS: ReadonlySet<LogLevel> = new Set(['debug', 'info', 'warn', 'error', 'silent']);

export function parsePortList(raw: string | number): Set<number> {
  const text = String(raw ?? '');
  const ports = new Set<number>();
  for (const part of text.split(',')) {
    const item = part.trim();
    if (!item) continue;
    if (!/^[0-9]+$/.test(item)) {
      throw new Error(`端口不是 1–65535 的整数: ${item}`);
    }
    const port = Number(item);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error(`端口不是 1–65535 的整数: ${item}`);
    }
    ports.add(port);
  }
  if (ports.size === 0) throw new Error('端口白名单不能为空');
  return ports;
}

function parsePositiveInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} 必须是正整数`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100000) {
    throw new Error(`${name} 必须是 1–100000 的正整数`);
  }
  return value;
}

function parseNonNegativeInt(raw: string | undefined, name: string, fallback: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]+$/.test(raw.trim())) throw new Error(`${name} 必须是非负整数`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error(`${name} 必须是 0–${max} 的整数`);
  }
  return value;
}

function parseBoolean(raw: string | undefined, name: string, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`${name} 只能是 true 或 false`);
}

/**
 * 从环境变量读取配置。默认只需设置 RELAY_COLAMS（对应 X-Relay-Colams 请求头）：
 * - RELAY_TOKEN 不设置时，/tunnel 不再要求 Authorization Bearer，只靠 X-Relay-Colams 门禁；
 * - RELAY_ALLOWED_HOSTS 不设置（或设为 *）时，允许所有合法域名（仍拒绝 IP 字面量与非法 host）；
 *   设置具体逗号分隔的后缀清单时，只允许清单内的域名及其子域。
 * 任何非法配置都会抛出错误，由 main.ts 打印后退出。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const production = String(env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  const port = parsePositiveInt(env.PORT, 'PORT', 8000);
  if (port > 65535) throw new Error('PORT 必须是 1–65535 的整数');

  const token = String(env.RELAY_TOKEN ?? '').trim();
  if (/\s/.test(token)) throw new Error('RELAY_TOKEN 不能包含空白字符');

  const colams = String(env.RELAY_COLAMS ?? DEFAULT_COLAMS).trim();
  if (!colams) throw new Error('RELAY_COLAMS 不能为空');
  if (/\s/.test(colams)) throw new Error('RELAY_COLAMS 不能包含空白字符');
  if (production && colams === DEFAULT_COLAMS) {
    throw new Error('生产环境（NODE_ENV=production）不允许使用默认 RELAY_COLAMS，请设置为随机值');
  }

  const allowedHostsRaw = typeof env.RELAY_ALLOWED_HOSTS === 'string' ? env.RELAY_ALLOWED_HOSTS.trim() : '';
  // 未设置或显式 * → 允许所有合法域名；否则按逗号分隔的后缀清单解析。
  const allowedHosts: string[] | null = allowedHostsRaw === '' || allowedHostsRaw === '*' ? null : parseHostSuffixes(allowedHostsRaw);
  const allowedPorts = parsePortList(env.RELAY_ALLOWED_PORTS ?? DEFAULT_ALLOWED_PORTS);

  const maxConns = parsePositiveInt(env.RELAY_MAX_CONNS, 'RELAY_MAX_CONNS', DEFAULT_MAX_CONNS);
  const logLevelRaw = String(env.LOG_LEVEL ?? 'info').trim().toLowerCase() || 'info';
  if (!LOG_LEVELS.has(logLevelRaw as LogLevel)) {
    throw new Error(`LOG_LEVEL 只能是: ${[...LOG_LEVELS].join(', ')}`);
  }
  // 生产环境默认关闭在线文档；本地/开发环境保持默认开启，便于调试。
  const docsEnabled = parseBoolean(env.RELAY_DOCS_ENABLED, 'RELAY_DOCS_ENABLED', !production);

  const debugEnabled = parseBoolean(env.RELAY_DEBUG_ENABLED, 'RELAY_DEBUG_ENABLED', false);

  // 通用出网探针：不内置任何第三方地址，由部署方通过环境变量提供。
  const egressCheckUrl = String(env.RELAY_EGRESS_CHECK_URL ?? '').trim();
  if (egressCheckUrl !== '') {
    let parsed: URL;
    try {
      parsed = new URL(egressCheckUrl);
    } catch {
      throw new Error('RELAY_EGRESS_CHECK_URL 不是合法的 URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('RELAY_EGRESS_CHECK_URL 只支持 http 或 https');
    }
  }
  const egressCheckMethodRaw = String(env.RELAY_EGRESS_CHECK_METHOD ?? 'GET').trim().toUpperCase() || 'GET';
  if (egressCheckMethodRaw !== 'GET' && egressCheckMethodRaw !== 'POST') {
    throw new Error('RELAY_EGRESS_CHECK_METHOD 只能是 GET 或 POST');
  }

  const maxConnsPerIp = parseNonNegativeInt(env.RELAY_MAX_CONNS_PER_IP, 'RELAY_MAX_CONNS_PER_IP', 32, 100000);
  // 统一多路复用后，一条 WebSocket 最多承载 64 条流：连接限流保持不变，另加全局 / 每 IP 活动流配额。
  const maxStreams = parseNonNegativeInt(env.RELAY_MAX_STREAMS, 'RELAY_MAX_STREAMS', DEFAULT_MAX_STREAMS, 100000);
  const maxStreamsPerIp = parseNonNegativeInt(
    env.RELAY_MAX_STREAMS_PER_IP,
    'RELAY_MAX_STREAMS_PER_IP',
    DEFAULT_MAX_STREAMS_PER_IP,
    100000,
  );
  const connectRatePerMinute = parseNonNegativeInt(
    env.RELAY_CONNECT_RATE_PER_MINUTE,
    'RELAY_CONNECT_RATE_PER_MINUTE',
    120,
    100000,
  );
  const trustProxyHops = parseNonNegativeInt(env.RELAY_TRUST_PROXY_HOPS, 'RELAY_TRUST_PROXY_HOPS', 1, 10);

  // 可选上游出口代理：固定/多出口；按会话粘性选择，不记录含凭据的 URL。
  const egressProxiesRaw = typeof env.RELAY_EGRESS_PROXIES === 'string' ? env.RELAY_EGRESS_PROXIES.trim() : '';
  const egressProxies: string[] = [];
  if (egressProxiesRaw !== '') {
    for (const entry of egressProxiesRaw.split(',')) {
      const item = entry.trim();
      if (!item) continue;
      let parsed: URL;
      try {
        parsed = new URL(item);
      } catch {
        throw new Error('RELAY_EGRESS_PROXIES 中有非法代理 URL');
      }
      if (parsed.protocol !== 'http:' || !parsed.hostname) {
        throw new Error('RELAY_EGRESS_PROXIES 只支持 http://host:port 代理');
      }
      if (parsed.pathname !== '/' && parsed.pathname !== '') {
        throw new Error('RELAY_EGRESS_PROXIES 的代理 URL 不能包含路径');
      }
      if (parsed.search !== '' || parsed.hash !== '') {
        throw new Error('RELAY_EGRESS_PROXIES 的代理 URL 不能包含查询或片段');
      }
      egressProxies.push(item);
    }
  }
  const egressProxyHostsRaw = typeof env.RELAY_EGRESS_PROXY_HOSTS === 'string' ? env.RELAY_EGRESS_PROXY_HOSTS.trim() : '';
  const egressProxyHosts = egressProxyHostsRaw === '' || egressProxyHostsRaw === '*'
    ? null
    : parseHostSuffixes(egressProxyHostsRaw);

  let regionRouting: RegionRoutingConfig;
  try {
    regionRouting = loadRegionRouting({
      RELAY_REGIONS: env.RELAY_REGIONS,
      RELAY_REGION_PARAM: env.RELAY_REGION_PARAM,
    });
  } catch (err) {
    throw new Error((err as Error).message);
  }

  return {
    port,
    token,
    colams,
    allowedHosts,
    allowedPorts,
    maxConns,
    logLevel: logLevelRaw as LogLevel,
    docsEnabled,
    debugEnabled,
    egressCheckUrl,
    egressCheckMethod: egressCheckMethodRaw,
    maxConnsPerIp,
    maxStreams,
    maxStreamsPerIp,
    connectRatePerMinute,
    trustProxyHops,
    egressProxies,
    egressProxyHosts,
    regionRouting,
  };
}
