import * as crypto from 'node:crypto';
import * as net from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';

import { LIMITS } from '../config.js';
import type { RelayConfig, RelayLimits } from '../config.js';
import { COLAMS_HEADER, colamsMatches, isColamsExemptPath } from '../security/colams-gate.js';
import { ConnectionLimiter, resolveClientIp } from '../gateway/connection-limits.js';
import { connectViaHttpProxy, selectEgressProxy, shouldUseEgressProxy } from '../gateway/egress-proxy.js';
import { canonicalizeHost, isHostAllowed } from '../security/host-policy.js';
import { isPublicAddress } from '../security/ip.js';
import { createLogger } from '../infra/logger.js';
import type { AppLogger, LogFields, LogLevel } from '../infra/logger.js';
import { Metrics } from '../infra/metrics.js';
import { forwardUpgrade, resolveRegion } from '../gateway/region-router.js';

/** 协议 v1 错误码到 WebSocket close code 的唯一映射（与 protocol-v1.json 的 errorCodes 对齐）。 */
export const ERROR_CLOSE_CODES = {
  HOST_NOT_ALLOWED: 1008,
  PORT_NOT_ALLOWED: 1008,
  DNS_FAILED: 1008,
  PRIVATE_ADDRESS: 1008,
  CONNECT_TIMEOUT: 1008,
  CONNECT_FAILED: 1008,
  HANDSHAKE_TIMEOUT: 1008,
  INVALID_MESSAGE: 1002,
  INVALID_JSON: 1002,
  NOT_CONNECTED: 1002,
  UNEXPECTED_TEXT: 1002,
  TARGET_ERROR: 1011,
  INTERNAL_ERROR: 1011,
  BACKPRESSURE: 1013,
} as const;

export type TunnelErrorCode = keyof typeof ERROR_CLOSE_CODES;

/** 正常关停使用的 close code；见协议规范「其它关闭码」。 */
export const SHUTDOWN_CLOSE_CODE = 1001;
/** 服务端发起 close 后等待对端完成 close 握手的兜底时长。 */
export const CLOSE_HANDSHAKE_FALLBACK_MS = 2000;
/** 目标有多个 DNS 结果时，第一个地址获得的连接预算比例。 */
export const FIRST_ADDRESS_BUDGET_RATIO = 0.6;
/** 可选会话粘性标识 Header；同一 sessionId 会选到同一上游出口代理。 */
export const SESSION_HEADER = 'x-relay-session';
export const MAX_SESSION_ID_LENGTH = 128;
const SESSION_ID_RE = new RegExp(`^[\\x21-\\x7e]{1,${MAX_SESSION_ID_LENGTH}}$`);

export type LookupRecord = { address: string; family?: number };
export type LookupFn = (
  host: string,
  options: { all: true; verbatim: true },
) => Promise<LookupRecord[]>;
export type ConnectTcpFn = (address: string, port: number, timeoutMs: number) => Promise<net.Socket>;

export interface TunnelHubOptions {
  config: RelayConfig;
  limits?: Partial<RelayLimits>;
  logger?: AppLogger;
  lookup?: LookupFn;
  connectTcp?: ConnectTcpFn;
  metrics?: Metrics;
  now?: () => number;
}

export interface TunnelHub {
  config: RelayConfig;
  limits: RelayLimits;
  logger: AppLogger;
  wss: WebSocketServer;
  tunnels: Set<WebSocket>;
  metrics: Metrics;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  closeConnections(): void;
}

function registerHubMetrics(metrics: Metrics): void {
  metrics.register('relay_connections_total', 'counter', 'Accepted WebSocket tunnel connections');
  metrics.register('relay_connections_active', 'gauge', 'Currently active WebSocket tunnel connections');
  metrics.register('relay_upgrade_rejections_total', 'counter', 'Rejected WebSocket upgrade requests by reason');
  metrics.register('relay_tunnel_errors_total', 'counter', 'Tunnel errors by protocol error code');
  metrics.register('relay_bytes_total', 'counter', 'Relayed bytes by direction');
  metrics.register('relay_dns_lookups_total', 'counter', 'DNS lookups by result');
  metrics.register('relay_connect_attempts_total', 'counter', 'Target TCP/IP connect attempts by result');
  metrics.register('relay_heartbeat_timeouts_total', 'counter', 'Heartbeat timeouts that terminated connections');
  metrics.register('relay_backpressure_events_total', 'counter', 'Backpressure events by kind');
  metrics.register('relay_egress_proxy_connections_total', 'counter', 'Egress proxy CONNECT attempts by result');
  metrics.set('relay_connections_active', {}, 0);
}

function normalizeSessionId(value: unknown): string | null {
  return typeof value === 'string' && SESSION_ID_RE.test(value) ? value : null;
}

function timeoutError(): Error & { code: string } {
  return Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), Math.max(1, ms));
    timer.unref?.();
  });
  return Promise.race([Promise.resolve().then(() => promise), timeout]).finally(() => clearTimeout(timer));
}

// 连接尝试超时后，如果 socket 才迟到成功，要立刻销毁它，避免泄漏。
function withConnectTimeout(promise: Promise<net.Socket>, ms: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(timeoutError());
    }, Math.max(1, ms));
    timer.unref?.();
    Promise.resolve(promise).then(
      (socket) => {
        if (settled) {
          try { socket.destroy(); } catch {}
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(socket);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** 对已通过 DNS+IP 校验的地址发起直接 TCP 连接（不传 hostname，避免再次解析）。 */
export function connectTcp(address: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port, allowHalfOpen: false });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(timeoutError());
    }, Math.max(1, timeoutMs));
    timer.unref?.();

    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    // 这个监听器在 settle 后保留：避免 resolve 之后、调用方挂 error 监听之前的空档抛 unhandled error。
    socket.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

function parseBearerHeader(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header.trim());
  return match ? match[1] : null;
}

/** 双方都先做 SHA-256 再 timingSafeEqual，避免比较长度泄漏。 */
export function tokenMatches(expectedToken: string, providedToken: string): boolean {
  if (typeof providedToken !== 'string' || providedToken.length === 0) return false;
  const expected = crypto.createHash('sha256').update(expectedToken).digest();
  const provided = crypto.createHash('sha256').update(providedToken).digest();
  return crypto.timingSafeEqual(expected, provided);
}

export function isAuthorizedHeader(header: unknown, expectedToken: string): boolean {
  const provided = parseBearerHeader(header);
  return provided !== null && tokenMatches(expectedToken, provided);
}

const STATUS_REASONS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  426: 'Upgrade Required',
  429: 'Too Many Requests',
  503: 'Service Unavailable',
};

function rejectUpgrade(socket: Duplex, status: number, extraHeaders: Record<string, string> = {}): void {
  if (socket.destroyed) return;
  const body = (STATUS_REASONS[status] ?? 'Error') + '\n';
  const lines = [
    `HTTP/1.1 ${status} ${STATUS_REASONS[status] ?? 'Error'}`,
    ...Object.entries(extraHeaders).map(([name, value]) => `${name}: ${value}`),
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
  ];
  try {
    socket.end(lines.join('\r\n') + '\r\n\r\n' + body);
  } catch {
    socket.destroy();
  }
}

function rejectUpgradeJson(
  socket: Duplex,
  status: number,
  reason: string,
  payload: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  if (socket.destroyed) return;
  const body = JSON.stringify(payload);
  const lines = [
    `HTTP/1.1 ${status} ${reason}`,
    ...Object.entries(extraHeaders).map(([name, value]) => `${name}: ${value}`),
    'Connection: close',
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
  ];
  try {
    socket.end(lines.join('\r\n') + '\r\n\r\n' + body);
  } catch {
    socket.destroy();
  }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function defaultLookup(host: string): Promise<LookupRecord[]> {
  return dnsLookup(host, { all: true, verbatim: true });
}

/**
 * TunnelHub 只负责原始 WebSocket 升级与隧道状态机，不创建 HTTP server。
 * NestJS 的 RelayService 会把 handleUpgrade 挂到 Nest 的 http.Server 'upgrade' 事件上；
 * /healthz、/tunnel 的普通 HTTP 响应与文档由 Nest controller 负责。
 */
export function createTunnelHub(options: TunnelHubOptions): TunnelHub {
  const config = options.config;
  const limits: RelayLimits = { ...LIMITS, ...(options.limits ?? {}) };
  const logger = options.logger ?? createLogger(config.logLevel);
  const lookup = options.lookup ?? defaultLookup;
  const connectImpl = options.connectTcp ?? connectTcp;
  const metrics = options.metrics ?? new Metrics();
  registerHubMetrics(metrics);
  const limiter = new ConnectionLimiter({
    maxConnsPerIp: config.maxConnsPerIp,
    ratePerMinute: config.connectRatePerMinute,
    now: options.now,
  });

  const tunnels = new Set<WebSocket>();
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: limits.maxPayloadBytes,
  });

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // 先挂 error 监听，避免握手阶段 socket 出错变成未捕获异常。
    socket.on('error', (err: NodeJS.ErrnoException) => logger.debug('socket_error', { code: err.code ?? 'ERROR' }));
    const reqUrl = req.url ?? '/';
    let parsedUrl: URL;
    let pathname: string;
    try {
      parsedUrl = new URL(reqUrl, 'http://relay.local');
      pathname = parsedUrl.pathname;
    } catch {
      metrics.inc('relay_upgrade_rejections_total', { reason: 'invalid_url' });
      rejectUpgrade(socket, 400);
      return;
    }

    // 与 HTTP 门禁一致：除 /healthz 外，所有 Upgrade 也先要求 X-Relay-Colams。
    if (!isColamsExemptPath(pathname) && !colamsMatches(req.headers[COLAMS_HEADER], config.colams)) {
      logger.warn('upgrade_rejected', { reason: 'invalid_colams' });
      metrics.inc('relay_upgrade_rejections_total', { reason: 'invalid_colams' });
      rejectUpgrade(socket, 403);
      return;
    }

    // 区域网关：与 Workers 版顺序一致，先过 colams，再按 ?<param>=<id> 转发给区域 relay。
    const regionDecision = resolveRegion(parsedUrl, config.regionRouting);
    if (regionDecision.kind === 'unknown') {
      logger.warn('upgrade_rejected', { reason: 'unknown_region', region: regionDecision.region });
      metrics.inc('relay_upgrade_rejections_total', { reason: 'unknown_region' });
      rejectUpgradeJson(socket, 400, 'Bad Request', {
        error: 'unknown_region',
        region: regionDecision.region,
        available: Object.keys(config.regionRouting.routes).sort(),
      });
      return;
    }
    const clientIp = resolveClientIp(
      req.socket?.remoteAddress,
      req.headers['x-forwarded-for'],
      config.trustProxyHops,
    );
    if (regionDecision.kind === 'region') {
      const permit = limiter.tryAcquire(clientIp);
      if (!permit.ok) {
        logger.warn('upgrade_rejected', { reason: permit.reason });
        metrics.inc('relay_upgrade_rejections_total', { reason: permit.reason });
        rejectUpgradeJson(socket, 429, 'Too Many Requests', { error: permit.reason }, { 'Retry-After': '60' });
        return;
      }
      socket.once('close', permit.release);
      forwardUpgrade(req, socket, head, regionDecision, config.regionRouting, logger);
      return;
    }

    if (pathname !== '/tunnel') {
      metrics.inc('relay_upgrade_rejections_total', { reason: 'not_found' });
      rejectUpgrade(socket, 404);
      return;
    }

    if (config.token !== '' && !isAuthorizedHeader(req.headers.authorization, config.token)) {
      logger.warn('upgrade_rejected', { reason: 'unauthorized' });
      metrics.inc('relay_upgrade_rejections_total', { reason: 'unauthorized' });
      rejectUpgrade(socket, 401, { 'WWW-Authenticate': 'Bearer' });
      return;
    }

    // 只有 active conn 触发上限时拒绝。连接加入 tunnels 发生在 handleUpgrade 的回调里。
    if (tunnels.size >= config.maxConns) {
      logger.warn('upgrade_rejected', { reason: 'max_connections' });
      metrics.inc('relay_upgrade_rejections_total', { reason: 'max_connections' });
      rejectUpgrade(socket, 503, { 'Retry-After': '5' });
      return;
    }

    // 每 IP 并发与建连速率限制：只有通过了鉴权与全局并发检查的本地隧道才计数。
    const permit = limiter.tryAcquire(clientIp);
    if (!permit.ok) {
      logger.warn('upgrade_rejected', { reason: permit.reason });
      metrics.inc('relay_upgrade_rejections_total', { reason: permit.reason });
      rejectUpgradeJson(socket, 429, 'Too Many Requests', { error: permit.reason }, { 'Retry-After': '60' });
      return;
    }
    socket.once('close', permit.release);
    const headerSessionId = normalizeSessionId(req.headers[SESSION_HEADER]);

    try {
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        try {
          handleConnection(ws, headerSessionId);
        } catch (err) {
          logger.error('connection_handler_error', { code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' });
          ws.terminate();
        }
      });
    } catch (err) {
      logger.error('upgrade_error', { code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' });
      socket.destroy();
    }
  }

  function handleConnection(ws: WebSocket, headerSessionId: string | null): void {
    const connId = crypto.randomBytes(4).toString('hex');
    const openedAt = Date.now();
    const awaitingDeadline = openedAt + limits.awaitingMaxLifetimeMs;
    tunnels.add(ws);
    metrics.inc('relay_connections_total');
    metrics.set('relay_connections_active', {}, tunnels.size);

    let phase: 'awaiting_connect' | 'connecting' | 'open' | 'closing' | 'closed' = 'awaiting_connect';
    let host: string | null = null;
    let port: number | null = null;
    let target: net.Socket | null = null;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
    let poolPingTimer: ReturnType<typeof setInterval> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let isAlive = true;
    let sessionId = headerSessionId;
    // client → target 背压：数据入队等 target 'drain'，绝不 ws.pause()，
    // 否则 ws 会停止读取入站控制帧（pong），导致心跳误杀健康连接（F2）。
    let clientQueue: Buffer[] = [];
    let clientQueuedBytes = 0;
    let targetDrainWaiting = false;

    function log(level: Exclude<LogLevel, 'silent'>, event: string, extra: LogFields = {}): void {
      logger[level](event, { conn: connId, host, port, ...extra });
    }

    function clearTimers(): void {
      if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
      if (poolPingTimer) { clearInterval(poolPingTimer); poolPingTimer = null; }
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    }

    function stopAwaitingTimers(): void {
      if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
      if (poolPingTimer) { clearInterval(poolPingTimer); poolPingTimer = null; }
    }

    /** awaiting_connect 的空闲超时：每次收到 pong 后重新开始计时，但不会超过绝对最大存活时长。 */
    function scheduleHandshakeTimeout(): void {
      if (phase !== 'awaiting_connect') return;
      if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
      const remaining = awaitingDeadline - Date.now();
      if (remaining <= 0) {
        fail('HANDSHAKE_TIMEOUT', 'Awaiting connect exceeded max lifetime');
        return;
      }
      handshakeTimer = setTimeout(() => {
        if (phase !== 'awaiting_connect') return;
        if (Date.now() >= awaitingDeadline) fail('HANDSHAKE_TIMEOUT', 'Awaiting connect exceeded max lifetime');
        else fail('HANDSHAKE_TIMEOUT', 'No connect message received');
      }, Math.min(limits.handshakeTimeoutMs, remaining));
      handshakeTimer.unref?.();
    }

    function clearClientQueue(): void {
      clientQueue = [];
      clientQueuedBytes = 0;
      targetDrainWaiting = false;
    }

    function sendErrorAndClose(code: string, message: string, closeCode: number): void {
      if (phase === 'closing' || phase === 'closed') return;
      phase = 'closing';
      clearTimers();
      clearClientQueue();
      if (target) { target.destroy(); target = null; }
      log('warn', 'tunnel_error', { code, message });
      metrics.inc('relay_tunnel_errors_total', { code });
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', code, message }));
          ws.close(closeCode, code);
        } else {
          ws.terminate();
        }
      } catch {
        ws.terminate();
      }
      // 客户端不配合 close 握手时，最多等 2 秒强制清理。
      const force = setTimeout(() => ws.terminate(), CLOSE_HANDSHAKE_FALLBACK_MS);
      force.unref?.();
    }

    function closeGracefully(code: number, reason: string): void {
      if (phase === 'closing' || phase === 'closed') return;
      phase = 'closing';
      clearTimers();
      clearClientQueue();
      try { ws.close(code, reason); } catch { ws.terminate(); }
      // 正常关闭也要兜底：对端迟迟不完成 close 握手时就强制断开。
      const force = setTimeout(() => ws.terminate(), CLOSE_HANDSHAKE_FALLBACK_MS);
      force.unref?.();
    }

    function fail(code: TunnelErrorCode, message: string): void {
      sendErrorAndClose(code, message, ERROR_CLOSE_CODES[code]);
    }

    function cleanup(): void {
      if (phase === 'closed') return;
      phase = 'closed';
      clearTimers();
      clearClientQueue();
      if (target) { target.destroy(); target = null; }
      tunnels.delete(ws);
      metrics.set('relay_connections_active', {}, tunnels.size);
      log('info', 'tunnel_closed', { durationMs: Date.now() - openedAt });
    }

    function flushClientQueue(): void {
      if (phase !== 'open' || !target || target.destroyed) {
        clearClientQueue();
        return;
      }
      while (clientQueue.length > 0) {
        const next = clientQueue.shift() as Buffer;
        clientQueuedBytes -= next.length;
        if (!target.write(next)) {
          if (!targetDrainWaiting) {
            targetDrainWaiting = true;
            target.once('drain', () => {
              targetDrainWaiting = false;
              flushClientQueue();
            });
          }
          return;
        }
      }
    }

    function writeToTarget(data: Buffer): void {
      if (!target || target.destroyed || phase !== 'open') return;
      if (clientQueue.length > 0 || targetDrainWaiting) {
        clientQueuedBytes += data.length;
        clientQueue.push(data);
        if (clientQueuedBytes > limits.clientQueueLimitBytes) {
          metrics.inc('relay_backpressure_events_total', { kind: 'queue_limit' });
          fail('BACKPRESSURE', 'Client-to-target write queue exceeded limit');
        }
        return;
      }
      if (target.write(data)) return;
      // 目标写缓冲已满：把后续数据留在队列，等待 'drain'，不暂停整个 WebSocket。
      metrics.inc('relay_backpressure_events_total', { kind: 'target_write_false' });
      targetDrainWaiting = true;
      target.once('drain', () => {
        targetDrainWaiting = false;
        flushClientQueue();
      });
    }

    function handleConnectMessage(data: Buffer, isBinary: boolean): void {
      if (isBinary) {
        fail('INVALID_MESSAGE', 'First message must be a JSON text frame');
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        fail('INVALID_JSON', 'First message must be valid JSON');
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message) || (message as { type?: unknown }).type !== 'connect') {
        fail('INVALID_MESSAGE', 'First message must be {"type":"connect","host":"...","port":443}');
        return;
      }

      const connectMessage = message as { host?: unknown; port?: unknown; sessionId?: unknown };
      if (connectMessage.sessionId !== undefined) {
        const candidate = normalizeSessionId(connectMessage.sessionId);
        if (!candidate) {
          fail('INVALID_MESSAGE', `sessionId must be 1-${MAX_SESSION_ID_LENGTH} printable non-space characters`);
          return;
        }
        // 升级请求头 X-Relay-Session 优先；没有时才用 connect 帧里的 sessionId。
        if (sessionId === null) sessionId = candidate;
      }
      const normalizedHost = typeof connectMessage.host === 'string' ? canonicalizeHost(connectMessage.host) : null;
      // 拒绝时也要把合法规范化的域名/端口记进日志，便于按实际流量补白名单。
      if (normalizedHost) host = normalizedHost;
      if (Number.isInteger(connectMessage.port)) port = connectMessage.port as number;
      if (!normalizedHost || !isHostAllowed(normalizedHost, config.allowedHosts)) {
        fail(
          'HOST_NOT_ALLOWED',
          config.allowedHosts === null
            ? 'Host must be a valid DNS name; IP literals are not allowed'
            : 'Host is not allowed by RELAY_ALLOWED_HOSTS',
        );
        return;
      }
      if (!Number.isInteger(connectMessage.port) || !config.allowedPorts.has(connectMessage.port as number)) {
        fail('PORT_NOT_ALLOWED', 'Port is not allowed by RELAY_ALLOWED_PORTS');
        return;
      }

      host = normalizedHost;
      port = connectMessage.port as number;
      phase = 'connecting';
      stopAwaitingTimers();
      log('info', 'connect_request');
      openTarget().catch((err: unknown) => {
        logger.error('connect_internal_error', {
          conn: connId,
          host,
          port,
          code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN',
        });
        fail('INTERNAL_ERROR', 'Internal relay error');
      });
    }

    async function openTarget(): Promise<void> {
      const deadline = Date.now() + limits.connectTimeoutMs;
      const dnsStartedAt = Date.now();
      let records: LookupRecord[];
      try {
        records = await withTimeout(lookup(host ?? '', { all: true, verbatim: true }), deadline - Date.now());
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        metrics.inc('relay_dns_lookups_total', { result: 'failed' });
        log('warn', 'dns_lookup_failed', {
          durationMs: Date.now() - dnsStartedAt,
          code: error?.code ?? 'UNKNOWN',
          message: error?.message ?? '',
        });
        if (phase === 'connecting') fail('DNS_FAILED', 'Failed to resolve target host');
        return;
      }
      const dnsMs = Date.now() - dnsStartedAt;
      if (phase !== 'connecting') return;
      if (!Array.isArray(records) || records.length === 0) {
        metrics.inc('relay_dns_lookups_total', { result: 'failed' });
        log('warn', 'dns_lookup_empty', { durationMs: dnsMs });
        fail('DNS_FAILED', 'Failed to resolve target host');
        return;
      }
      // DNS 解析结果是 PRIVATE_ADDRESS / DNS_FAILED 排查时最关键的信息，直接带 address+family 落日志。
      const resolved = records.map((record) => ({
        address: typeof record?.address === 'string' ? record.address : null,
        family: record?.family ?? null,
      }));
      log('debug', 'dns_lookup_ok', { durationMs: dnsMs, addressCount: records.length, addresses: resolved });
      if (records.length > limits.maxAddressesPerHost) {
        metrics.inc('relay_dns_lookups_total', { result: 'failed' });
        log('warn', 'dns_too_many_addresses', {
          durationMs: dnsMs,
          addressCount: records.length,
          maxAddressesPerHost: limits.maxAddressesPerHost,
          addresses: resolved,
        });
        fail('DNS_FAILED', 'Too many DNS results for target host');
        return;
      }
      metrics.inc('relay_dns_lookups_total', { result: 'ok' });

      const addresses: string[] = [];
      for (const record of records) {
        const address = record && record.address;
        if (typeof address !== 'string' || !isPublicAddress(address)) {
          // 解析结果中只要有一个私网/保留地址就整单拒绝，避免只检查第一个的绕过。
          log('warn', 'private_address_rejected', {
            durationMs: dnsMs,
            addressCount: records.length,
            addresses: resolved,
            blocked: resolved.filter((r) => r.address === null || !isPublicAddress(r.address)),
          });
          fail('PRIVATE_ADDRESS', 'Target resolves to a non-public address');
          return;
        }
        if (!addresses.includes(address)) addresses.push(address);
      }
      if (addresses.length === 0) { fail('DNS_FAILED', 'Failed to resolve target host'); return; }
      // 优先 IPv4，IPv6 作为后备；每个地址平分剩余连接超时预算。
      addresses.sort((a, b) => (net.isIP(a) === 4 ? 0 : 1) - (net.isIP(b) === 4 ? 0 : 1));

      let lastError: (Error & { code?: string }) | null = null;
      let attemptCount = 0;
      const useProxy = shouldUseEgressProxy(host ?? '', config.egressProxies, config.egressProxyHosts);
      const egressProxy = useProxy ? selectEgressProxy(config.egressProxies, sessionId) : null;
      // 第一个地址给足时间（总预算的 60%），后续地址平分剩余。
      // 避免多 IP 场景每个都分到很少时间、全部擦边超时。
      const firstAttemptBudget = Math.max(1, Math.floor(limits.connectTimeoutMs * FIRST_ADDRESS_BUDGET_RATIO));
      for (let i = 0; i < addresses.length; i += 1) {
        if (phase !== 'connecting') return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const attemptTimeout = i === 0
          ? Math.min(firstAttemptBudget, remaining)
          : Math.max(1, Math.floor(remaining / (addresses.length - i)));
        attemptCount += 1;
        const attemptStartedAt = Date.now();
        let socket: net.Socket;
        try {
          const dial = egressProxy !== null
            ? connectViaHttpProxy(egressProxy, addresses[i], port as number, attemptTimeout)
            : connectImpl(addresses[i], port as number, attemptTimeout);
          socket = await withConnectTimeout(dial, attemptTimeout);
          if (useProxy) metrics.inc('relay_egress_proxy_connections_total', { result: 'ok' });
          metrics.inc('relay_connect_attempts_total', { result: 'ok' });
        } catch (err) {
          if (useProxy) metrics.inc('relay_egress_proxy_connections_total', { result: 'failed' });
          metrics.inc('relay_connect_attempts_total', { result: 'failed' });
          lastError = err as Error & { code?: string };
          log('debug', 'connect_attempt_failed', {
            address: addresses[i],
            attempt: attemptCount,
            attemptCount: addresses.length,
            timeoutMs: attemptTimeout,
            durationMs: Date.now() - attemptStartedAt,
            code: lastError.code ?? 'UNKNOWN',
            message: lastError.message,
          });
          continue;
        }
        if (phase !== 'connecting') { socket.destroy(); return; }

        target = socket;
        phase = 'open';
        attachTarget(socket);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'connected' }));
          log('info', 'connect_ok', {
            durationMs: Date.now() - openedAt,
            address: addresses[i],
            attempt: attemptCount,
            attemptCount: addresses.length,
          });
        } else {
          socket.destroy();
        }
        return;
      }

      if (phase !== 'connecting') return;
      log('warn', 'connect_attempts_exhausted', {
        attemptCount,
        addressCount: addresses.length,
        lastCode: lastError?.code ?? null,
        lastMessage: lastError?.message ?? null,
        durationMs: Date.now() - openedAt,
      });
      if ((lastError && lastError.code === 'ETIMEDOUT') || Date.now() >= deadline) {
        fail('CONNECT_TIMEOUT', 'Timed out connecting to target');
      } else {
        fail('CONNECT_FAILED', 'Could not connect to target');
      }
    }

    function attachTarget(socket: net.Socket): void {
      socket.setNoDelay(true);
      socket.on('data', (chunk: Buffer) => {
        if (phase !== 'open' || ws.readyState !== WebSocket.OPEN) return;
        metrics.inc('relay_bytes_total', { direction: 'target_to_client' }, chunk.length);
        // 按 32 KiB 切片，保证单条 WebSocket 消息不超过 maxPayload。
        for (let offset = 0; offset < chunk.length; offset += limits.maxPayloadBytes) {
          const frame = chunk.subarray(offset, offset + limits.maxPayloadBytes);
          ws.send(frame, { binary: true }, (err?: Error) => {
            if (err) return;
            if (socket.isPaused() && ws.bufferedAmount <= limits.wsLowWaterBytes) socket.resume();
          });
          // 每切片都检查高水线：大 chunk 不必整块排入 ws 缓冲后才暂停目标读取。
          if (ws.bufferedAmount >= limits.wsHighWaterBytes && !socket.isPaused()) {
            metrics.inc('relay_backpressure_events_total', { kind: 'ws_high_water' });
            socket.pause();
          }
        }
      });
      socket.on('end', () => closeGracefully(1000, 'target ended'));
      socket.on('close', () => {
        if (phase === 'open' || phase === 'connecting') closeGracefully(1000, 'target closed');
      });
      socket.on('error', () => {
        if (phase === 'open' || phase === 'connecting') fail('TARGET_ERROR', 'Target connection error');
      });
    }

    ws.on('pong', () => {
      isAlive = true;
      if (phase === 'awaiting_connect') scheduleHandshakeTimeout();
    });
    ws.on('error', (err: Error) => log('warn', 'ws_error', { code: (err as NodeJS.ErrnoException).code ?? 'ERROR' }));
    ws.on('close', cleanup);
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buffer = rawDataToBuffer(data);
      if (phase === 'awaiting_connect') {
        handleConnectMessage(buffer, isBinary);
        return;
      }
      if (phase === 'connecting') {
        fail('NOT_CONNECTED', 'No messages are allowed before connected');
        return;
      }
      if (phase === 'open') {
        if (!isBinary) {
          fail('UNEXPECTED_TEXT', 'Only binary frames are allowed after connected');
          return;
        }
        writeToTarget(buffer);
        metrics.inc('relay_bytes_total', { direction: 'client_to_target' }, buffer.length);
      }
    });

    scheduleHandshakeTimeout();

    // 握手阶段池保活：按 poolPingIntervalMs 发 ping，客户端的 pong 会重置空闲计时器；
    // 绝对最长等待时间由 awaitingDeadline 限制，避免连接无限占用。
    if (limits.poolPingIntervalMs > 0) {
      poolPingTimer = setInterval(() => {
        if (phase !== 'awaiting_connect' || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() >= awaitingDeadline) {
          fail('HANDSHAKE_TIMEOUT', 'Awaiting connect exceeded max lifetime');
          return;
        }
        try { ws.ping(); } catch { ws.terminate(); }
      }, limits.poolPingIntervalMs);
      poolPingTimer.unref?.();
    }

    heartbeatTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!isAlive) {
        log('warn', 'heartbeat_timeout');
        metrics.inc('relay_heartbeat_timeouts_total');
        ws.terminate();
        return;
      }
      isAlive = false;
      try { ws.ping(); } catch { ws.terminate(); }
    }, limits.pingIntervalMs);
    heartbeatTimer.unref?.();

    log('info', 'tunnel_opened');
  }

  /** 正常关停时给现有隧道发 1001（Going Away）；HTTP server 的 close 由 Nest 负责。 */
  function closeConnections(): void {
    for (const ws of tunnels) {
      try { ws.close(SHUTDOWN_CLOSE_CODE, 'server shutting down'); } catch { ws.terminate(); }
      // 对端不配合 close 握手时最多等 2 秒，避免 server.close() 无限挂起。
      const force = setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
      }, CLOSE_HANDSHAKE_FALLBACK_MS);
      force.unref?.();
    }
  }

  return { config, limits, logger, wss, tunnels, metrics, handleUpgrade, closeConnections };
}
