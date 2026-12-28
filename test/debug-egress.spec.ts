import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../src/app.module.js';
import { installColamsGate } from '../src/security/colams-gate.js';
import type { RelayConfig } from '../src/config.js';

const COLAMS = 'debug-test-colams';
const SECRET_QUERY = 'secret-probe-token';

let probeServer: http.Server;
let probeUrl: string;
let probeMode: 'ok' | 'teapot' = 'ok';
const received: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders }> = [];

function makeConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    port: 0,
    token: '',
    colams: COLAMS,
    allowedHosts: ['qq.com'],
    allowedPorts: new Set([443, 80]),
    maxConns: 20,
    logLevel: 'silent',
    docsEnabled: false,
    debugEnabled: false,
    egressCheckUrl: '',
    egressCheckMethod: 'GET',
    maxConnsPerIp: 0,
    maxStreams: 0,
    maxStreamsPerIp: 0,
    connectRatePerMinute: 0,
    trustProxyHops: 0,
    egressProxies: [],
    egressProxyHosts: null,
    regionRouting: { param: 'region', routes: {} },
    ...overrides,
  };
}

async function startApp(config: RelayConfig): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  installColamsGate(app, config.colams);
  await app.init();
  return app;
}

beforeAll(async () => {
  probeServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers });
      if (probeMode === 'teapot') {
        res.statusCode = 418;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end('teapot');
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ip: '203.0.113.10', country: 'US' }));
    });
  });
  await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  const port = (probeServer.address() as AddressInfo).port;
  probeUrl = `http://127.0.0.1:${port}/egress?token=${SECRET_QUERY}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => probeServer.close(() => resolve()));
});

describe('/debug/egress 通用出网探针（Node 版）', () => {
  it('未开启调试或未配置探针 URL 时路由为 404', async () => {
    const disabled = await startApp(makeConfig());
    await request(disabled.getHttpServer()).get('/debug/egress').set('X-Relay-Colams', COLAMS).expect(404);
    await disabled.close();

    const unconfigured = await startApp(makeConfig({ debugEnabled: true }));
    await request(unconfigured.getHttpServer()).get('/debug/egress').set('X-Relay-Colams', COLAMS).expect(404);
    await unconfigured.close();
  });

  it('不走门禁豁免：缺/错 X-Relay-Colams → 403', async () => {
    const app = await startApp(makeConfig({ debugEnabled: true, egressCheckUrl: probeUrl }));
    await request(app.getHttpServer()).get('/debug/egress').expect(403);
    await request(app.getHttpServer()).get('/debug/egress').set('X-Relay-Colams', 'wrong').expect(403);
    await app.close();
  });

  it('按配置方法请求探针，原样返回状态码/正文并加 no-store，不转发门禁头', async () => {
    const app = await startApp(makeConfig({ debugEnabled: true, egressCheckUrl: probeUrl }));
    received.length = 0;
    probeMode = 'ok';
    const res = await request(app.getHttpServer()).get('/debug/egress').set('X-Relay-Colams', COLAMS).expect(200);
    expect(res.body).toEqual({ ip: '203.0.113.10', country: 'US' });
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(received).toHaveLength(1);
    expect(received[0].method).toBe('GET');
    expect(received[0].url).toBe(`/egress?token=${SECRET_QUERY}`);
    expect(received[0].headers['x-relay-colams']).toBeUndefined();
    expect(res.text).not.toContain(SECRET_QUERY);
    await app.close();
  });

  it('RELAY_EGRESS_CHECK_METHOD=POST 时上游收到 POST；非 2xx 状态码也原样返回', async () => {
    const app = await startApp(makeConfig({ debugEnabled: true, egressCheckUrl: probeUrl, egressCheckMethod: 'POST' }));
    received.length = 0;
    probeMode = 'teapot';
    const res = await request(app.getHttpServer()).get('/debug/egress').set('X-Relay-Colams', COLAMS).expect(418);
    expect(res.text).toBe('teapot');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(received).toHaveLength(1);
    expect(received[0].method).toBe('POST');
    probeMode = 'ok';
    await app.close();
  });

  it('探针不可达时 502 debug_egress_failed，不泄露内部异常或探针 URL', async () => {
    const tmp = http.createServer();
    await new Promise<void>((resolve) => tmp.listen(0, '127.0.0.1', resolve));
    const deadPort = (tmp.address() as AddressInfo).port;
    await new Promise<void>((resolve) => tmp.close(() => resolve()));

    const app = await startApp(makeConfig({
      debugEnabled: true,
      egressCheckUrl: `http://127.0.0.1:${deadPort}/egress?token=${SECRET_QUERY}`,
    }));
    const res = await request(app.getHttpServer()).get('/debug/egress').set('X-Relay-Colams', COLAMS).expect(502);
    expect(res.body).toEqual({ error: 'debug_egress_failed' });
    expect(res.text).not.toContain('ECONNREFUSED');
    expect(res.text).not.toContain(SECRET_QUERY);
    await app.close();
  });
});
