import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import request from 'supertest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';

import { AppModule } from '../src/app.module.js';
import { installColamsGate } from '../src/security/colams-gate.js';
import type { RelayConfig } from '../src/config.js';
import {
  buildRegionTargetUrl,
  installRegionRouting,
  loadRegionRouting,
  resolveRegion,
} from '../src/gateway/region-router.js';
import type { RegionRoutingConfig } from '../src/gateway/region-router.js';

test('loadRegionRouting: 空配置、合法配置与校验失败', () => {
  expect(loadRegionRouting({})).toEqual({ param: 'region', routes: {} });
  expect(loadRegionRouting({ RELAY_REGION_PARAM: ' reg ' })).toEqual({ param: 'reg', routes: {} });
  const routing = loadRegionRouting({
    RELAY_REGIONS: JSON.stringify({ us: 'https://relay-us.example.com', sg: 'http://relay-sg.example.com:8080' }),
  });
  expect(routing.routes).toEqual({
    us: 'https://relay-us.example.com/',
    sg: 'http://relay-sg.example.com:8080/',
  });
  expect(() => loadRegionRouting({ RELAY_REGIONS: 'not-json' })).toThrow(/RELAY_REGIONS/);
  expect(() => loadRegionRouting({ RELAY_REGIONS: '[]' })).toThrow(/RELAY_REGIONS/);
  expect(() => loadRegionRouting({ RELAY_REGIONS: JSON.stringify({ US: 'https://x.example.com' }) })).toThrow(/非法区域 id/);
  expect(() => loadRegionRouting({ RELAY_REGIONS: JSON.stringify({ us: 'ftp://x.example.com' }) })).toThrow(/http\/https/);
  expect(() => loadRegionRouting({ RELAY_REGIONS: JSON.stringify({ us: 'https://u:p@x.example.com' }) })).toThrow(/凭据/);
  expect(() => loadRegionRouting({ RELAY_REGIONS: JSON.stringify({ us: 'https://x.example.com/base' }) })).toThrow(/路径/);
  expect(() => loadRegionRouting({ RELAY_REGIONS: JSON.stringify({ us: 'https://x.example.com/?a=1' }) })).toThrow(/查询/);
  expect(() => loadRegionRouting({ RELAY_REGION_PARAM: 'bad param' })).toThrow(/RELAY_REGION_PARAM/);
});

test('resolveRegion / buildRegionTargetUrl: 无路由时忽略 region，带路由时匹配并剔除网关参数', () => {
  const empty: RegionRoutingConfig = { param: 'region', routes: {} };
  expect(resolveRegion(new URL('http://relay.local/tunnel?region=us'), empty)).toEqual({ kind: 'local' });
  const routing: RegionRoutingConfig = {
    param: 'region',
    routes: { us: 'http://relay-us.example.com/' },
  };
  expect(resolveRegion(new URL('http://relay.local/tunnel'), routing)).toEqual({ kind: 'local' });
  expect(resolveRegion(new URL('http://relay.local/tunnel?region='), routing)).toEqual({ kind: 'local' });
  expect(resolveRegion(new URL('http://relay.local/tunnel?region=us'), routing)).toEqual({
    kind: 'region',
    region: 'us',
    baseUrl: 'http://relay-us.example.com/',
  });
  expect(resolveRegion(new URL('http://relay.local/tunnel?region=eu'), routing)).toEqual({ kind: 'unknown', region: 'eu' });
  const target = buildRegionTargetUrl('https://relay-us.example.com/', '/tunnel?region=us&x=1&x=2', 'region');
  expect(target.toString()).toBe('https://relay-us.example.com/tunnel?x=1&x=2');
});

describe('区域网关 HTTP / Upgrade 转发', () => {
  const COLAMS = 'region-test-colams';
  let app: INestApplication;
  let gatewayPort: number;
  let upstreamPort: number;
  let upstreamServer: http.Server;
  let upstreamWss: WebSocketServer;
  const upstreamRequests: Array<{ url?: string; headers: http.IncomingHttpHeaders }> = [];

  beforeAll(async () => {
    upstreamServer = http.createServer((req, res) => {
      upstreamRequests.push({ url: req.url, headers: req.headers });
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({
        upstream: 'us',
        url: req.url,
        colams: req.headers['x-relay-colams'] ?? null,
        xff: req.headers['x-forwarded-for'] ?? null,
      }));
    });
    upstreamWss = new WebSocketServer({ noServer: true });
    upstreamServer.on('upgrade', (req, socket, head) => {
      upstreamRequests.push({ url: req.url, headers: req.headers });
      upstreamWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const tmp = http.createServer();
    await new Promise<void>((resolve) => tmp.listen(0, '127.0.0.1', resolve));
    const deadPort = (tmp.address() as AddressInfo).port;
    await new Promise<void>((resolve) => tmp.close(() => resolve()));

    const regionRouting: RegionRoutingConfig = {
      param: 'region',
      routes: {
        us: `http://127.0.0.1:${upstreamPort}/`,
        down: `http://127.0.0.1:${deadPort}/`,
      },
    };
    const config: RelayConfig = {
      port: 0, token: '', colams: COLAMS, allowedHosts: ['qq.com'], allowedPorts: new Set([443, 80]), maxConns: 20,
      logLevel: 'silent', docsEnabled: false, debugEnabled: false, egressCheckUrl: '', egressCheckMethod: 'GET',
      maxConnsPerIp: 0, connectRatePerMinute: 0, trustProxyHops: 1, egressProxies: [], egressProxyHosts: null,
      maxStreams: 0, maxStreamsPerIp: 0,
      regionRouting,
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    installColamsGate(app, config.colams);
    installRegionRouting(app, regionRouting);
    await app.init();
    await app.listen(0, '127.0.0.1');
    gatewayPort = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
    for (const client of upstreamWss.clients) client.terminate();
    upstreamWss.close();
    upstreamServer.closeAllConnections?.();
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  test('不带 region 在本机处理；带 us 时 HTTP 转发（剔除 region，保留其他参数与门禁头）', async () => {
    const local = await request(app.getHttpServer()).get('/healthz').expect(200);
    expect(local.body).toEqual({ ok: true });

    upstreamRequests.length = 0;
    const forwarded = await request(app.getHttpServer())
      .get('/debug/egress?region=us&x=1&x=2')
      .set('X-Relay-Colams', COLAMS)
      .set('X-Forwarded-For', '198.51.100.5')
      .expect(200);
    expect(forwarded.body).toMatchObject({
      upstream: 'us',
      url: '/debug/egress?x=1&x=2',
      colams: COLAMS,
      xff: '198.51.100.5',
    });
  });

  test('未知 region → 400 unknown_region；区域不可达 → 502 region_forward_failed', async () => {
    const unknown = await request(app.getHttpServer()).get('/healthz?region=nope').expect(400);
    expect(unknown.body).toEqual({ error: 'unknown_region', region: 'nope', available: ['down', 'us'] });

    const failed = await request(app.getHttpServer()).get('/healthz?region=down').expect(502);
    expect(failed.body).toEqual({ error: 'region_forward_failed', region: 'down' });
  });

  test('Upgrade 原样转发到区域 relay（保留 colams、剔除 region），响应与双向帧可回传', async () => {
    upstreamRequests.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}/tunnel?region=us`, {
      headers: { 'X-Relay-Colams': COLAMS },
    });
    await once(ws, 'open');
    const message = once(ws, 'message') as Promise<[Buffer | string, boolean]>;
    ws.send('hello-region');
    const [data] = await message;
    expect(data.toString()).toBe('hello-region');
    ws.terminate();
    await delay(30);
    const upgrade = upstreamRequests.find((r) => r.headers.upgrade === 'websocket');
    expect(upgrade?.url).toBe('/tunnel');
    expect(upgrade?.headers['x-relay-colams']).toBe(COLAMS);
  });

  test('Upgrade 未知 region → HTTP 400', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}/tunnel?region=nope`, {
        headers: { 'X-Relay-Colams': COLAMS },
      });
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('等待升级响应超时')); }, 2000);
      ws.on('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        res.resume();
        ws.terminate();
        resolve(res.statusCode);
      });
      ws.on('error', () => {});
    });
    expect(status).toBe(400);
  });
});
