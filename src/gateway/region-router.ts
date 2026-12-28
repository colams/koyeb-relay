import * as http from 'node:http';
import * as https from 'node:https';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import type { Duplex } from 'node:stream';
import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import type { AppLogger } from '../infra/logger.js';

export const DEFAULT_REGION_PARAM = 'region';
export const REGION_FORWARD_TIMEOUT_MS = 30_000;

export interface RegionRoutingConfig {
  param: string;
  /** region id → 区域 relay 基础 URL（http/https，无路径/查询/凭据）。 */
  routes: Record<string, string>;
}

export type RegionDecision =
  | { kind: 'local' }
  | { kind: 'region'; region: string; baseUrl: string }
  | { kind: 'unknown'; region: string };

const REGION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export function loadRegionRouting(env: { RELAY_REGIONS?: string; RELAY_REGION_PARAM?: string } = {}): RegionRoutingConfig {
  const rawParam = typeof env.RELAY_REGION_PARAM === 'string' ? env.RELAY_REGION_PARAM.trim() : '';
  const param = rawParam === '' ? DEFAULT_REGION_PARAM : rawParam;
  if (!PARAM_NAME_RE.test(param)) throw new Error('RELAY_REGION_PARAM 不是合法的查询参数名');
  const raw = typeof env.RELAY_REGIONS === 'string' ? env.RELAY_REGIONS.trim() : '';
  if (raw === '') return { param, routes: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('RELAY_REGIONS 必须是 JSON 对象（region id → 区域 relay URL）');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('RELAY_REGIONS 必须是 JSON 对象（region id → 区域 relay URL）');
  }
  const routes: Record<string, string> = {};
  for (const [region, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!REGION_ID_RE.test(region)) throw new Error(`RELAY_REGIONS 中有非法区域 id: ${region}`);
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`RELAY_REGIONS 中区域 ${region} 的 URL 不能为空`);
    let url: URL;
    try {
      url = new URL(value.trim());
    } catch {
      throw new Error(`RELAY_REGIONS 中区域 ${region} 的 URL 非法`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`RELAY_REGIONS 中区域 ${region} 只支持 http/https`);
    if (url.username !== '' || url.password !== '') throw new Error(`RELAY_REGIONS 中区域 ${region} 的 URL 不能包含凭据`);
    if (url.pathname !== '/' && url.pathname !== '') throw new Error(`RELAY_REGIONS 中区域 ${region} 的 URL 不能带路径`);
    if (url.search !== '' || url.hash !== '') throw new Error(`RELAY_REGIONS 中区域 ${region} 的 URL 不能带查询或片段`);
    routes[region] = url.toString();
  }
  return { param, routes };
}

export function availableRegions(routing: RegionRoutingConfig): string[] {
  return Object.keys(routing.routes).sort();
}

/** 未配置任何区域时始终本地处理（忽略 region 查询参数，兼容旧行为）。 */
export function resolveRegion(url: URL, routing: RegionRoutingConfig): RegionDecision {
  if (Object.keys(routing.routes).length === 0) return { kind: 'local' };
  const raw = url.searchParams.get(routing.param);
  if (raw === null) return { kind: 'local' };
  const region = raw.trim();
  if (region === '') return { kind: 'local' };
  const baseUrl = routing.routes[region];
  if (baseUrl === undefined) return { kind: 'unknown', region };
  return { kind: 'region', region, baseUrl };
}

/** 构造转发目标：保留原始 path/查询参数，但剔除网关自己的 region 查询参数。 */
export function buildRegionTargetUrl(baseUrl: string, requestUrl: string | undefined, param: string): URL {
  const inbound = new URL(requestUrl ?? '/', 'http://relay.local');
  const target = new URL(baseUrl);
  target.pathname = inbound.pathname;
  const search = new URLSearchParams();
  for (const [key, value] of inbound.searchParams) {
    if (key !== param) search.append(key, value);
  }
  const query = search.toString();
  target.search = query === '' ? '' : `?${query}`;
  target.hash = '';
  return target;
}

function cloneForwardHeaders(headers: IncomingMessage['headers'], targetHost: string): OutgoingHttpHeaders {
  const forwarded: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (lower === 'host' || HOP_BY_HOP_HEADERS.has(lower)) continue;
    forwarded[name] = value;
  }
  forwarded.host = targetHost;
  return forwarded;
}

function forwardHttp(req: Request, res: Response, decision: Extract<RegionDecision, { kind: 'region' }>, routing: RegionRoutingConfig, logger?: AppLogger): void {
  let target: URL;
  try {
    target = buildRegionTargetUrl(decision.baseUrl, req.originalUrl || req.url || '/', routing.param);
  } catch {
    res.status(500).json({ error: 'region_route_invalid', region: decision.region });
    return;
  }
  const transport = target.protocol === 'https:' ? https : http;
  const headers = cloneForwardHeaders(req.headers, target.host);
  const upstreamReq = transport.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      res.status(upstreamRes.statusCode ?? 502);
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue;
        if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
        res.setHeader(name, value);
      }
      upstreamRes.on('error', () => res.destroy());
      upstreamRes.pipe(res);
    },
  );
  upstreamReq.setTimeout(REGION_FORWARD_TIMEOUT_MS, () => {
    upstreamReq.destroy(Object.assign(new Error('region forward timeout'), { code: 'ETIMEDOUT' }));
  });
  upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
    logger?.warn('region_forward_failed', { region: decision.region, code: err.code ?? 'UNKNOWN' });
    if (!res.headersSent) res.status(502).json({ error: 'region_forward_failed', region: decision.region });
    else res.destroy();
  });
  res.on('close', () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });
  req.pipe(upstreamReq);
}

/** Express 中间件：安装在 colams 门禁之后、Nest/Swagger 路由之前。 */
export function installRegionRouting(app: INestApplication, routing: RegionRoutingConfig, logger?: AppLogger): void {
  if (Object.keys(routing.routes).length === 0) return;
  app.use((req: Request, res: Response, next: NextFunction): void => {
    let inbound: URL;
    try {
      inbound = new URL(req.originalUrl || req.url || '/', 'http://relay.local');
    } catch {
      next();
      return;
    }
    const decision = resolveRegion(inbound, routing);
    if (decision.kind === 'local') {
      next();
      return;
    }
    if (decision.kind === 'unknown') {
      res.status(400).json({ error: 'unknown_region', region: decision.region, available: availableRegions(routing) });
      return;
    }
    forwardHttp(req, res, decision, routing, logger);
  });
}

function writeRawResponse(socket: Duplex, status: number, reason: string, rawHeaders: string[], body?: Buffer): void {
  const lines = [`HTTP/1.1 ${status} ${reason}`];
  for (let i = 0; i < rawHeaders.length; i += 2) lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  if (body && !rawHeaders.some((h, i) => i % 2 === 0 && h.toLowerCase() === 'content-length')) {
    lines.push(`Content-Length: ${body.length}`);
  }
  socket.write(lines.join('\r\n') + '\r\n\r\n');
  if (body) socket.write(body);
}

function rejectSocketJson(socket: Duplex, status: number, reason: string, payload: Record<string, unknown>): void {
  if (socket.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload));
  try {
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n` + body.toString('utf8'),
    );
  } catch {
    socket.destroy();
  }
}

/** 把 WebSocket Upgrade 原样转发给区域 relay（保留 Upgrade 与鉴权头，剔除网关 region 参数）。 */
export function forwardUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  decision: Extract<RegionDecision, { kind: 'region' }>,
  routing: RegionRoutingConfig,
  logger?: AppLogger,
): void {
  let target: URL;
  try {
    target = buildRegionTargetUrl(decision.baseUrl, req.url, routing.param);
  } catch {
    rejectSocketJson(socket, 500, 'Internal Server Error', { error: 'region_route_invalid', region: decision.region });
    return;
  }
  const transport = target.protocol === 'https:' ? https : http;
  const headers = cloneForwardHeaders(req.headers, target.host);
  // 升级请求必须保留 Connection/Upgrade；cloneForwardHeaders 为 HTTP 透传剔除了它们。
  const connection = req.headers.connection;
  const upgrade = req.headers.upgrade;
  if (connection !== undefined) headers.connection = connection;
  if (upgrade !== undefined) headers.upgrade = upgrade;
  let responded = false;
  const upstreamReq = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    path: `${target.pathname}${target.search}`,
    method: req.method,
    headers,
  });
  upstreamReq.setTimeout(REGION_FORWARD_TIMEOUT_MS, () => {
    upstreamReq.destroy(Object.assign(new Error('region forward timeout'), { code: 'ETIMEDOUT' }));
  });
  upstreamReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
    responded = true;
    writeRawResponse(socket, proxyRes.statusCode ?? 101, proxyRes.statusMessage ?? 'Switching Protocols', proxyRes.rawHeaders);
    if (proxyHead.length > 0) socket.write(proxyHead);
    if (head.length > 0) proxySocket.write(head);
    proxySocket.pipe(socket);
    socket.pipe(proxySocket);
    const destroyBoth = (): void => {
      proxySocket.destroy();
      socket.destroy();
    };
    proxySocket.on('error', destroyBoth);
    proxySocket.on('close', destroyBoth);
    socket.on('close', destroyBoth);
  });
  upstreamReq.on('response', (proxyRes) => {
    responded = true;
    writeRawResponse(socket, proxyRes.statusCode ?? 502, proxyRes.statusMessage ?? 'Bad Gateway', proxyRes.rawHeaders);
    proxyRes.pipe(socket);
    proxyRes.on('end', () => socket.end());
    proxyRes.on('error', () => socket.destroy());
  });
  upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
    logger?.warn('region_forward_failed', { region: decision.region, code: err.code ?? 'UNKNOWN' });
    if (!responded) rejectSocketJson(socket, 502, 'Bad Gateway', { error: 'region_forward_failed', region: decision.region });
    else socket.destroy();
  });
  socket.on('close', () => {
    if (!responded) upstreamReq.destroy();
  });
  upstreamReq.end();
}
