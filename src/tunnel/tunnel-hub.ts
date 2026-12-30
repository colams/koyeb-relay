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
import { MAX_STREAM_ID, STREAM_HEADER_BYTES, decodeDataFrame, encodeDataFrame, isValidStreamId } from './frames.js';

/** 连接级错误码到 WebSocket close code 的映射（与 protocol.json 的 connectionErrorCloseCodes 对齐）。 */
export const CONNECTION_ERROR_CLOSE_CODES = {
  INVALID_JSON: 1002,
  INVALID_MESSAGE: 1002,
  HANDSHAKE_TIMEOUT: 1008,
  INTERNAL_ERROR: 1011,
} as const;

export type ConnectionErrorCode = keyof typeof CONNECTION_ERROR_CLOSE_CODES;

/** 流级错误码：只结束对应流，不关闭 WebSocket（与 protocol.json 的 streamErrorCodes 对齐）。 */
export const STREAM_ERROR_CODES = [
  'HOST_NOT_ALLOWED',
  'PORT_NOT_ALLOWED',
  'DNS_FAILED',
  'PRIVATE_ADDRESS',
  'CONNECT_TIMEOUT',
  'CONNECT_FAILED',
  'NOT_CONNECTED',
  'TARGET_ERROR',
  'BACKPRESSURE',
  'STREAM_EXISTS',
  'STREAM_LIMIT',
  'INTERNAL_ERROR',
] as const;

export type StreamErrorCode = (typeof STREAM_ERROR_CODES)[number];

/** 入站消息超过协议上限时的 close code（不发 error 帧）。 */
export const MESSAGE_TOO_BIG_CLOSE_CODE = 1009;
/** 正常关停使用的 close code。 */
export const SHUTDOWN_CLOSE_CODE = 1001;
/** 服务端发起 close 后等待对端完成 close 握手的兜底时长。 */
export const CLOSE_HANDSHAKE_FALLBACK_MS = 2000;
/** 目标有多个 DNS 结果时，每个地址族拨号通道中第一个地址获得的连接预算比例。 */
export const FIRST_ADDRESS_BUDGET_RATIO = 0.6;
/** 可选会话粘性标识 Header；同一 sessionId 会选到同一上游出口代理。 */
export const SESSION_HEADER = 'x-relay-session';
export const MAX_SESSION_ID_LENGTH = 128;
const SESSION_ID_RE = new RegExp('^[\\x21-\\x7e]{1,' + MAX_SESSION_ID_LENGTH + '}$');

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

interface StreamState {
  id: number;
  host: string;
  port: number;
  state: 'opening' | 'open' | 'closed';
  socket: net.Socket | null;
  /** 尚未交给 socket.write 的待发帧。 */
  queue: Buffer[];
  /** queue 中尚未提交的字节数。 */
  queuedBytes: number;
  drainWaiting: boolean;
  /** 已提交给 socket.write、尚待回调的字节释放函数。 */
  pendingReleases: Set<() => void>;
  startedAt: number;
}

function registerHubMetrics(metrics: Metrics): void {
  metrics.register('relay_connections_total', 'counter', 'Accepted WebSocket tunnel connections');
  metrics.register('relay_connections_active', 'gauge', 'Currently active WebSocket tunnel connections');
  metrics.register('relay_streams_total', 'counter', 'Accepted target streams across tunnel connections');
  metrics.register('relay_streams_active', 'gauge', 'Currently active target streams (opening + open)');
  metrics.register('relay_upgrade_rejections_total', 'counter', 'Rejected WebSocket upgrade requests by reason');
  metrics.register('relay_tunnel_errors_total', 'counter', 'Tunnel protocol errors by code');
  metrics.register('relay_bytes_total', 'counter', 'Relayed bytes by direction');
  metrics.register('relay_dns_lookups_total', 'counter', 'DNS lookups by result');
  metrics.register('relay_connect_attempts_total', 'counter', 'Target TCP/IP connect attempts by result');
  metrics.register('relay_heartbeat_timeouts_total', 'counter', 'Heartbeat timeouts that terminated connections');
  metrics.register('relay_backpressure_events_total', 'counter', 'Backpressure events by kind');
  metrics.register('relay_egress_proxy_connections_total', 'counter', 'Egress proxy CONNECT attempts by result');
  metrics.set('relay_connections_active', {}, 0);
  metrics.set('relay_streams_active', {}, 0);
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
    'HTTP/1.1 ' + status + ' ' + (STATUS_REASONS[status] ?? 'Error'),
    ...Object.entries(extraHeaders).map(([name, value]) => name + ': ' + value),
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Length: ' + Buffer.byteLength(body),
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
    'HTTP/1.1 ' + status + ' ' + reason,
    ...Object.entries(extraHeaders).map(([name, value]) => name + ': ' + value),
    'Connection: close',
    'Content-Type: application/json; charset=utf-8',
    'Content-Length: ' + Buffer.byteLength(body),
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
 * TunnelHub 只负责原始 WebSocket 升级与统一多路复用隧道状态机，不创建 HTTP server。
 * 一条 WebSocket 可同时承载多条目标 TCP 流：文本控制帧 open/fin/opened/error +
 * 二进制数据帧 [4 字节大端 streamId][payload]（protocol.json 契约）。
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
  let activeStreams = 0;
  // 每客户端 IP 的当前活动流数；连接关闭/流结束时同步回收。
  const streamsByIp = new Map<string, number>();
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    // ws 库的 maxPayload 是整条消息字节数：二进制帧 = 4 字节 streamId + payload。
    maxPayload: limits.maxPayloadBytes + STREAM_HEADER_BYTES,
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

    // 与 HTTP 门禁一致：除豁免路径外，所有 Upgrade 也先要求 X-Relay-Colams。
    if (!isColamsExemptPath(pathname) && !colamsMatches(req.headers[COLAMS_HEADER], config.colams)) {
      logger.warn('upgrade_rejected', { reason: 'invalid_colams' });
      metrics.inc('relay_upgrade_rejections_total', { reason: 'invalid_colams' });
      rejectUpgrade(socket, 403);
      return;
    }

    // 区域网关：先过 colams，再按 ?<param>=<id> 转发给区域 relay。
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

    // 只有 active 连接触发上限时拒绝。连接加入 tunnels 发生在 handleUpgrade 的回调里。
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
          handleConnection(ws, headerSessionId, clientIp);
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

  function handleConnection(ws: WebSocket, headerSessionId: string | null, clientIp: string): void {
    const connId = crypto.randomBytes(4).toString('hex');
    const openedAt = Date.now();
    tunnels.add(ws);
    metrics.inc('relay_connections_total');
    metrics.set('relay_connections_active', {}, tunnels.size);

    let closed = false;
    let handshakeDone = false;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let isAlive = true;
    let sessionId = headerSessionId;
    // 一条连接内所有流的 client→target 待写字节（队列中 + 已提交等待回调）。
    let queuedBytes = 0;
    const streams = new Map<number, StreamState>();

    function connLog(level: Exclude<LogLevel, 'silent'>, event: string, extra: LogFields = {}): void {
      logger[level](event, { conn: connId, ...extra });
    }

    function streamLog(stream: StreamState, level: Exclude<LogLevel, 'silent'>, event: string, extra: LogFields = {}): void {
      logger[level](event, { conn: connId, stream: stream.id, host: stream.host, port: stream.port, ...extra });
    }

    function clearHandshakeTimer(): void {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
    }

    function clearTimers(): void {
      clearHandshakeTimer();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }

    function sendJson(payload: unknown): boolean {
      if (closed || ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(JSON.stringify(payload));
        return true;
      } catch {
        return false;
      }
    }

    function releaseStream(stream: StreamState): void {
      if (stream.state === 'closed') return;
      stream.state = 'closed';
      if (streams.get(stream.id) === stream) streams.delete(stream.id);
      const socket = stream.socket;
      stream.socket = null;
      // 扣掉尚未提交的待写帧，再释放已提交等待回调的字节，让连接级 queuedBytes 准确回落。
      queuedBytes -= stream.queuedBytes;
      stream.queuedBytes = 0;
      stream.queue = [];
      for (const release of [...stream.pendingReleases]) release();
      stream.pendingReleases.clear();
      stream.drainWaiting = false;
      if (socket) {
        try { socket.destroy(); } catch {}
      }
      activeStreams = Math.max(0, activeStreams - 1);
      const ipStreams = streamsByIp.get(clientIp) ?? 0;
      if (ipStreams <= 1) streamsByIp.delete(clientIp);
      else streamsByIp.set(clientIp, ipStreams - 1);
      metrics.set('relay_streams_active', {}, activeStreams);
    }

    function rejectStreamOpen(id: number, code: StreamErrorCode, message: string, logFields: LogFields = {}): void {
      connLog('warn', 'stream_open_rejected', { stream: id, code, message, ...logFields });
      metrics.inc('relay_tunnel_errors_total', { code });
      sendJson({ type: 'error', id, code, message });
    }

    function streamError(stream: StreamState, code: StreamErrorCode, message: string): void {
      if (stream.state === 'closed') return;
      streamLog(stream, 'warn', 'stream_error', { code, message });
      metrics.inc('relay_tunnel_errors_total', { code });
      releaseStream(stream);
      sendJson({ type: 'error', id: stream.id, code, message });
    }

    function finishStream(stream: StreamState): void {
      if (stream.state === 'closed') return;
      streamLog(stream, 'info', 'stream_finished', { durationMs: Date.now() - stream.startedAt });
      releaseStream(stream);
      sendJson({ type: 'fin', id: stream.id });
    }

    function closeConnection(code: number, reason: string): void {
      if (closed) return;
      closed = true;
      clearTimers();
      for (const stream of [...streams.values()]) releaseStream(stream);
      tunnels.delete(ws);
      metrics.set('relay_connections_active', {}, tunnels.size);
      try {
        ws.close(code, reason);
      } catch {
        try { ws.terminate(); } catch {}
      }
      connLog('info', 'tunnel_closed', { durationMs: Date.now() - openedAt });
    }

    function connectionError(code: ConnectionErrorCode, message: string): void {
      if (closed) return;
      connLog('warn', 'connection_error', { code, message });
      metrics.inc('relay_tunnel_errors_total', { code });
      sendJson({ type: 'error', code, message });
      closeConnection(CONNECTION_ERROR_CLOSE_CODES[code], code);
    }

    /** ws 自身 close/error 后的清理（幂等，不再次 close ws）。 */
    function cleanup(): void {
      if (closed) return;
      closed = true;
      clearTimers();
      for (const stream of [...streams.values()]) releaseStream(stream);
      tunnels.delete(ws);
      metrics.set('relay_connections_active', {}, tunnels.size);
      connLog('info', 'tunnel_closed', { durationMs: Date.now() - openedAt });
    }

    function submitWrite(stream: StreamState, bytes: Buffer): void {
      const socket = stream.socket;
      if (!socket || socket.destroyed || stream.state !== 'open') return;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        stream.pendingReleases.delete(release);
        queuedBytes -= bytes.length;
      };
      stream.pendingReleases.add(release);
      let ok: boolean;
      try {
        ok = socket.write(bytes, () => { release(); });
      } catch {
        release();
        streamError(stream, 'TARGET_ERROR', 'Target connection error');
        return;
      }
      if (!ok && stream.state === 'open' && stream.socket === socket) {
        metrics.inc('relay_backpressure_events_total', { kind: 'target_write_false' });
        stream.drainWaiting = true;
        socket.once('drain', () => {
          stream.drainWaiting = false;
          flushStreamQueue(stream);
        });
      }
    }

    function flushStreamQueue(stream: StreamState): void {
      if (stream.state !== 'open' || !stream.socket || stream.socket.destroyed) return;
      while (!stream.drainWaiting && stream.queue.length > 0 && stream.state === 'open') {
        const next = stream.queue.shift() as Buffer;
        stream.queuedBytes -= next.length;
        submitWrite(stream, next);
      }
    }

    function writeToTarget(stream: StreamState, bytes: Buffer): void {
      if (stream.state !== 'open' || !stream.socket || stream.socket.destroyed) return;
      if (bytes.length === 0) return;
      if (queuedBytes + bytes.length > limits.wsHighWaterBytes) {
        metrics.inc('relay_backpressure_events_total', { kind: 'queue_limit' });
        // 只终止这一条流，同一 WS 上的其他流继续可用。
        streamError(stream, 'BACKPRESSURE', 'Too much client data queued for target');
        return;
      }
      queuedBytes += bytes.length;
      if (stream.queue.length > 0 || stream.drainWaiting) {
        stream.queue.push(bytes);
        stream.queuedBytes += bytes.length;
        return;
      }
      submitWrite(stream, bytes);
    }

    function attachTarget(stream: StreamState, socket: net.Socket): void {
      socket.setNoDelay(true);
      socket.on('data', (chunk: Buffer) => {
        if (stream.state !== 'open' || stream.socket !== socket) return;
        if (ws.readyState !== WebSocket.OPEN) return;
        metrics.inc('relay_bytes_total', { direction: 'target_to_client' }, chunk.length);
        for (let offset = 0; offset < chunk.length; offset += limits.maxPayloadBytes) {
          if (stream.state !== 'open' || ws.readyState !== WebSocket.OPEN) return;
          const slice = chunk.subarray(offset, Math.min(chunk.length, offset + limits.maxPayloadBytes));
          let frame: Buffer;
          try {
            frame = encodeDataFrame(stream.id, slice);
          } catch {
            streamError(stream, 'INTERNAL_ERROR', 'Internal relay error');
            return;
          }
          try {
            ws.send(frame, { binary: true }, (err?: Error) => {
              if (err) return;
              if (socket.isPaused() && ws.bufferedAmount <= limits.wsSendLowWaterBytes) socket.resume();
            });
          } catch {
            connectionError('INTERNAL_ERROR', 'Internal relay error');
            return;
          }
          if (ws.bufferedAmount >= limits.wsSendHighWaterBytes && !socket.isPaused()) {
            metrics.inc('relay_backpressure_events_total', { kind: 'ws_high_water' });
            socket.pause();
          }
        }
      });
      socket.on('end', () => {
        if (stream.state === 'open') finishStream(stream);
      });
      socket.on('close', () => {
        if (stream.state === 'open') finishStream(stream);
      });
      socket.on('error', () => {
        if (stream.state === 'open') streamError(stream, 'TARGET_ERROR', 'Target connection error');
      });
    }

    async function openStream(stream: StreamState): Promise<void> {
      const deadline = stream.startedAt + limits.connectTimeoutMs;
      const dnsStartedAt = Date.now();
      let records: LookupRecord[];
      try {
        records = await withTimeout(
          lookup(stream.host, { all: true, verbatim: true }),
          Math.max(1, deadline - Date.now()),
        );
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        metrics.inc('relay_dns_lookups_total', { result: 'failed' });
        streamLog(stream, 'warn', 'dns_lookup_failed', {
          durationMs: Date.now() - dnsStartedAt,
          code: error?.code ?? 'UNKNOWN',
          message: error?.message ?? '',
        });
        if (stream.state === 'opening') streamError(stream, 'DNS_FAILED', 'Failed to resolve target host');
        return;
      }
      const dnsMs = Date.now() - dnsStartedAt;
      if (stream.state !== 'opening') return;
      if (!Array.isArray(records) || records.length === 0) {
        metrics.inc('relay_dns_lookups_total', { result: 'failed' });
        streamLog(stream, 'warn', 'dns_lookup_empty', { durationMs: dnsMs });
        streamError(stream, 'DNS_FAILED', 'Failed to resolve target host');
        return;
      }
      const resolved = records.map((record) => ({
        address: typeof record?.address === 'string' ? record.address : null,
        family: record?.family ?? null,
      }));
      streamLog(stream, 'debug', 'dns_lookup_ok', { durationMs: dnsMs, addressCount: records.length, addresses: resolved });
      metrics.inc('relay_dns_lookups_total', { result: 'ok' });

      const addresses: string[] = [];
      for (const record of records) {
        const address = record && record.address;
        if (typeof address !== 'string' || !isPublicAddress(address)) {
          // 解析结果中只要有一个私网/保留地址就整条流拒绝，避免只检查第一个的绕过。
          streamLog(stream, 'warn', 'private_address_rejected', {
            durationMs: dnsMs,
            addressCount: records.length,
            addresses: resolved,
            blocked: resolved.filter((r) => r.address === null || !isPublicAddress(r.address)),
          });
          streamError(stream, 'PRIVATE_ADDRESS', 'Target resolves to a non-public address');
          return;
        }
        if (!addresses.includes(address)) addresses.push(address);
      }
      if (addresses.length === 0) {
        streamError(stream, 'DNS_FAILED', 'Failed to resolve target host');
        return;
      }
      // Happy Eyeballs 地址排序：IPv4 / IPv6 交替排列（IPv4 先），保证截断到上限时两族地址都有代表，
      // 后续 IPv4 与 IPv6 各走一条并行拨号通道。
      const v4Addresses = addresses.filter((address) => net.isIP(address) === 4);
      const v6Addresses = addresses.filter((address) => net.isIP(address) === 6);
      const interleaved: string[] = [];
      for (let i = 0; i < Math.max(v4Addresses.length, v6Addresses.length); i += 1) {
        if (i < v4Addresses.length) interleaved.push(v4Addresses[i]);
        if (i < v6Addresses.length) interleaved.push(v6Addresses[i]);
      }
      addresses.length = 0;
      addresses.push(...interleaved);
      // CDN 常同时返回大量 A + AAAA（例如 9 个 IPv4 + 9 个 IPv6 = 18 条）。
      // 此时上面已经校验全部解析结果都是公网地址，不应因为记录多就判 DNS 失败：
      // 交替保留两族地址并截断到上限，只限制实际连接尝试次数。
      if (addresses.length > limits.maxAddressesPerHost) {
        streamLog(stream, 'warn', 'dns_too_many_addresses', {
          durationMs: dnsMs,
          addressCount: records.length,
          uniqueAddressCount: addresses.length,
          maxAddressesPerHost: limits.maxAddressesPerHost,
          addresses: resolved,
          selected: addresses.slice(0, limits.maxAddressesPerHost),
        });
        addresses.length = limits.maxAddressesPerHost;
      }

      let lastError: (Error & { code?: string }) | null = null;
      let attemptCount = 0;
      let winnerAddress: string | null = null;
      const useProxy = shouldUseEgressProxy(stream.host, config.egressProxies, config.egressProxyHosts);
      const egressProxy = useProxy ? selectEgressProxy(config.egressProxies, sessionId) : null;
      // 每条通道的第一个地址给足时间（总预算的 60%），同族后续地址平分剩余。
      const firstAttemptBudget = Math.max(1, Math.floor(limits.connectTimeoutMs * FIRST_ADDRESS_BUDGET_RATIO));

      // Happy Eyeballs：IPv4 与 IPv6 各一条拨号通道并行竞速，任一通道先连上即使用。
      // 双栈 CDN 域名常出现某一族地址从机房整体不可达：串行拨号要等前面 9 个 IPv4 全部
      // 超时后才轮到 IPv6（实测 ~14s），容易拖过客户端超时表现为“无法访问”。
      // 每条通道内部仍按 DNS 顺序尝试本族地址，并保留“首个地址 60% 预算、其余平分剩余”的语义。
      const lanes: string[][] = [
        addresses.filter((address) => net.isIP(address) === 4),
        addresses.filter((address) => net.isIP(address) === 6),
      ].filter((lane) => lane.length > 0);

      let raceFinished = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      let resolveRace: ((socket: net.Socket | null) => void) | null = null;
      const race = new Promise<net.Socket | null>((resolve) => { resolveRace = resolve; });
      const finishRace = (socket: net.Socket | null): void => {
        if (raceFinished) {
          if (socket) {
            try { socket.destroy(); } catch {}
          }
          return;
        }
        raceFinished = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        resolveRace?.(socket);
      };
      deadlineTimer = setTimeout(() => finishRace(null), Math.max(1, deadline - Date.now()));
      deadlineTimer.unref?.();

      const dialLane = async (lane: string[]): Promise<void> => {
        for (let i = 0; i < lane.length; i += 1) {
          if (raceFinished || stream.state !== 'opening') return;
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) return;
          const attemptTimeout = i === 0
            ? Math.min(firstAttemptBudget, remainingMs)
            : Math.max(1, Math.floor(remainingMs / (lane.length - i)));
          const address = lane[i];
          attemptCount += 1;
          const attemptStartedAt = Date.now();
          try {
            const dial = egressProxy !== null
              ? connectViaHttpProxy(egressProxy, address, stream.port, attemptTimeout)
              : connectImpl(address, stream.port, attemptTimeout);
            const socket = await withConnectTimeout(dial, attemptTimeout);
            if (useProxy) metrics.inc('relay_egress_proxy_connections_total', { result: 'ok' });
            metrics.inc('relay_connect_attempts_total', { result: 'ok' });
            if (raceFinished || stream.state !== 'opening') {
              try { socket.destroy(); } catch {}
              return;
            }
            winnerAddress = address;
            finishRace(socket);
            return;
          } catch (err) {
            if (useProxy) metrics.inc('relay_egress_proxy_connections_total', { result: 'failed' });
            metrics.inc('relay_connect_attempts_total', { result: 'failed' });
            lastError = err as Error & { code?: string };
            streamLog(stream, 'debug', 'connect_attempt_failed', {
              address,
              attempt: attemptCount,
              attemptCount: lane.length,
              timeoutMs: attemptTimeout,
              durationMs: Date.now() - attemptStartedAt,
              code: lastError.code ?? 'UNKNOWN',
              message: lastError.message,
            });
          }
        }
      };

      let lanesLeft = lanes.length;
      const laneTasks = lanes.map((lane) => dialLane(lane).finally(() => {
        lanesLeft -= 1;
        if (lanesLeft === 0) finishRace(null);
      }));
      void Promise.all(laneTasks).catch(() => {});

      const socket = await race;
      if (socket === null) {
        if (stream.state !== 'opening') return;
        // lastError 在拨号闭包里赋值，这里显式断言类型，避免 TS 把闭包外的变量收窄为初始值 null。
        const failure = lastError as (Error & { code?: string }) | null;
        streamLog(stream, 'warn', 'connect_attempts_exhausted', {
          attemptCount,
          addressCount: addresses.length,
          lastCode: failure?.code ?? null,
          lastMessage: failure?.message ?? null,
          durationMs: Date.now() - stream.startedAt,
        });
        if ((failure && failure.code === 'ETIMEDOUT') || Date.now() >= deadline) {
          streamError(stream, 'CONNECT_TIMEOUT', 'Timed out connecting to target');
        } else {
          streamError(stream, 'CONNECT_FAILED', 'Could not connect to target');
        }
        return;
      }
      if (stream.state !== 'opening' || ws.readyState !== WebSocket.OPEN) {
        try { socket.destroy(); } catch {}
        return;
      }

      stream.socket = socket;
      stream.state = 'open';
      attachTarget(stream, socket);
      if (!sendJson({ type: 'opened', id: stream.id })) {
        releaseStream(stream);
        return;
      }
      streamLog(stream, 'info', 'connect_ok', {
        durationMs: Date.now() - stream.startedAt,
        address: winnerAddress,
        attempt: attemptCount,
        attemptCount: addresses.length,
      });
    }

    function handleOpen(message: Record<string, unknown>): void {
      const id = message.id;
      if (!isValidStreamId(id)) {
        connectionError('INVALID_MESSAGE', 'open.id must be an integer from 1 to ' + MAX_STREAM_ID);
        return;
      }
      // Koyeb 扩展：允许在 open 帧带可选 sessionId（旧 connect 帧语义）；升级头 X-Relay-Session 优先。
      if (message.sessionId !== undefined) {
        const candidate = normalizeSessionId(message.sessionId);
        if (!candidate) {
          connectionError('INVALID_MESSAGE', 'sessionId must be 1-' + MAX_SESSION_ID_LENGTH + ' printable non-space characters');
          return;
        }
        if (sessionId === null) sessionId = candidate;
      }
      if (streams.has(id)) {
        rejectStreamOpen(id, 'STREAM_EXISTS', 'Stream id is already in use');
        return;
      }
      if (streams.size >= limits.maxStreamsPerConnection) {
        rejectStreamOpen(id, 'STREAM_LIMIT', 'Too many active streams on this connection');
        return;
      }
      // 多路复用下连接限流不再等价于目标连接限流：另加全局 / 每 IP 的活动流配额（0 关闭）。
      if (config.maxStreams > 0 && activeStreams >= config.maxStreams) {
        rejectStreamOpen(id, 'STREAM_LIMIT', 'Server-wide active stream limit reached');
        return;
      }
      if (config.maxStreamsPerIp > 0 && (streamsByIp.get(clientIp) ?? 0) >= config.maxStreamsPerIp) {
        rejectStreamOpen(id, 'STREAM_LIMIT', 'Per-IP active stream limit reached');
        return;
      }

      const normalizedHost = typeof message.host === 'string' ? canonicalizeHost(message.host) : null;
      if (!normalizedHost || !isHostAllowed(normalizedHost, config.allowedHosts)) {
        const msg = config.allowedHosts === null
          ? 'Host must be a valid DNS name; IP literals are not allowed'
          : 'Host is not allowed by RELAY_ALLOWED_HOSTS';
        rejectStreamOpen(id, 'HOST_NOT_ALLOWED', msg, { host: normalizedHost, port: message.port });
        return;
      }
      const portValue = message.port;
      if (typeof portValue !== 'number' || !Number.isInteger(portValue) || !config.allowedPorts.has(portValue)) {
        rejectStreamOpen(id, 'PORT_NOT_ALLOWED', 'Port is not allowed by RELAY_ALLOWED_PORTS', {
          host: normalizedHost,
          port: portValue,
        });
        return;
      }

      // 第一条通过校验并真正开始建连的 open：停止握手超时；之后连接可空闲等待新的 open。
      handshakeDone = true;
      clearHandshakeTimer();
      const stream: StreamState = {
        id,
        host: normalizedHost,
        port: portValue,
        state: 'opening',
        socket: null,
        queue: [],
        queuedBytes: 0,
        drainWaiting: false,
        pendingReleases: new Set(),
        startedAt: Date.now(),
      };
      streams.set(id, stream);
      activeStreams += 1;
      streamsByIp.set(clientIp, (streamsByIp.get(clientIp) ?? 0) + 1);
      metrics.inc('relay_streams_total');
      metrics.set('relay_streams_active', {}, activeStreams);
      streamLog(stream, 'info', 'connect_request');
      void openStream(stream).catch((err: unknown) => {
        logger.error('connect_internal_error', {
          conn: connId,
          stream: id,
          host: normalizedHost,
          port: portValue,
          code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN',
        });
        streamError(stream, 'INTERNAL_ERROR', 'Internal relay error');
      });
    }

    function handleFin(message: Record<string, unknown>): void {
      const id = message.id;
      if (!isValidStreamId(id)) {
        connectionError('INVALID_MESSAGE', 'fin.id must be an integer from 1 to ' + MAX_STREAM_ID);
        return;
      }
      const stream = streams.get(id);
      if (!stream) return;
      streamLog(stream, 'info', 'stream_closed_by_client', { durationMs: Date.now() - stream.startedAt });
      releaseStream(stream);
    }

    function handleText(text: string): void {
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        connectionError('INVALID_JSON', 'Control message must be valid JSON');
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        connectionError('INVALID_MESSAGE', 'Control message must be a JSON object');
        return;
      }
      const record = message as Record<string, unknown>;
      if (record.type === 'open') {
        handleOpen(record);
        return;
      }
      if (record.type === 'fin') {
        handleFin(record);
        return;
      }
      connectionError('INVALID_MESSAGE', 'Unknown control message type');
    }

    function handleBinary(frame: Buffer): void {
      let decoded;
      try {
        decoded = decodeDataFrame(frame);
      } catch {
        connectionError('INVALID_MESSAGE', 'Binary data frame has an invalid stream id');
        return;
      }
      if (!decoded) {
        connectionError('INVALID_MESSAGE', 'Binary data frame must start with a 4-byte stream id');
        return;
      }
      const stream = streams.get(decoded.streamId);
      // 已结束 / 未知的 streamId：忽略在途的迟到帧，不升级为连接级错误。
      if (!stream) return;
      if (stream.state === 'opening') {
        streamError(stream, 'NOT_CONNECTED', 'No data is allowed before opened');
        return;
      }
      if (stream.state !== 'open') return;
      writeToTarget(stream, decoded.payload);
      metrics.inc('relay_bytes_total', { direction: 'client_to_target' }, decoded.payload.length);
    }

    function handleMessage(raw: Buffer, isBinary: boolean): void {
      if (closed) return;
      if (isBinary) {
        if (raw.byteLength > limits.maxPayloadBytes + STREAM_HEADER_BYTES) {
          connLog('warn', 'message_too_large', { bytes: raw.byteLength, isBinary: true });
          closeConnection(MESSAGE_TOO_BIG_CLOSE_CODE, 'Message too big');
          return;
        }
        handleBinary(raw);
        return;
      }
      if (raw.byteLength > limits.maxPayloadBytes) {
        connLog('warn', 'message_too_large', { bytes: raw.byteLength, isBinary: false });
        closeConnection(MESSAGE_TOO_BIG_CLOSE_CODE, 'Message too big');
        return;
      }
      handleText(raw.toString('utf8'));
    }

    ws.on('pong', () => {
      isAlive = true;
    });
    ws.on('error', (err: Error) => connLog('warn', 'ws_error', { code: (err as NodeJS.ErrnoException).code ?? 'ERROR' }));
    ws.on('close', cleanup);
    ws.on('message', (data: RawData, isBinary: boolean) => {
      handleMessage(rawDataToBuffer(data), isBinary);
    });

    connLog('info', 'tunnel_opened');

    // 10s 内必须收到第一条通过校验的 open，否则连接级 HANDSHAKE_TIMEOUT / 1008。
    handshakeTimer = setTimeout(() => {
      handshakeTimer = null;
      if (!closed && !handshakeDone) connectionError('HANDSHAKE_TIMEOUT', 'No open message received');
    }, Math.max(1, limits.handshakeTimeoutMs));
    handshakeTimer.unref?.();

    // Node/ws 特有的传输层心跳（WS ping/pong 控制帧，不是应用层协议帧）：识别半开连接。
    heartbeatTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!isAlive) {
        connLog('warn', 'heartbeat_timeout');
        metrics.inc('relay_heartbeat_timeouts_total');
        ws.terminate();
        return;
      }
      isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }, limits.pingIntervalMs);
    heartbeatTimer.unref?.();
  }

  /** 正常关停时给现有隧道发 1001（Going Away）；HTTP server 的 close 由 Nest 负责。 */
  function closeConnections(): void {
    for (const ws of tunnels) {
      try {
        ws.close(SHUTDOWN_CLOSE_CODE, 'server shutting down');
      } catch {
        ws.terminate();
      }
      // 对端不配合 close 握手时最多等 2 秒，避免 server.close() 无限挂起。
      const force = setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
      }, CLOSE_HANDSHAKE_FALLBACK_MS);
      force.unref?.();
    }
  }

  return { config, limits, logger, wss, tunnels, metrics, handleUpgrade, closeConnections };
}
