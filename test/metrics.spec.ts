import { test, expect } from 'vitest';
import request from 'supertest';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module.js';
import { installColamsGate } from '../src/security/colams-gate.js';
import type { RelayConfig } from '../src/config.js';
import { Metrics } from '../src/infra/metrics.js';

test('Metrics: Prometheus 文本输出含 HELP/TYPE、排序标签与转义', () => {
  const metrics = new Metrics();
  metrics.register('demo_total', 'counter', 'demo counter');
  metrics.register('demo_gauge', 'gauge', 'demo gauge');
  metrics.inc('demo_total', { z: 'last', a: 'first' });
  metrics.inc('demo_total', { z: 'last', a: 'first' }, 2);
  metrics.inc('demo_total', { a: 'second', z: 'q"x' });
  metrics.set('demo_gauge', {}, 3);
  const text = metrics.render();
  expect(text).toContain('# HELP demo_total demo counter');
  expect(text).toContain('# TYPE demo_total counter');
  expect(text).toContain('demo_total{a="first",z="last"} 3');
  expect(text).toContain('demo_total{a="second",z="q\\"x"} 1');
  expect(text).toContain('demo_gauge 3');
  expect(() => metrics.inc('missing_total')).toThrow();
});

test('Metrics: 单标签/空标签快速路径与多标签通用路径输出一致', () => {
  const metrics = new Metrics();
  metrics.register('t_total', 'counter', 't');
  metrics.register('u_total', 'counter', 'u');
  for (let i = 0; i < 1000; i += 1) metrics.inc('t_total', { direction: 'client_to_target' });
  metrics.inc('t_total', { z: '1', a: '2' });
  metrics.inc('u_total');
  metrics.set('u_total', {}, 5);
  const text = metrics.render();
  expect(text).toContain('t_total{direction="client_to_target"} 1000');
  expect(text).toContain('t_total{a="2",z="1"} 1');
  expect(text).toContain('u_total 5');
});

test('GET /metrics：需要 X-Relay-Colams，返回 Prometheus 文本', async () => {
  const config: RelayConfig = {
    port: 0, token: '', colams: 'metrics-colams', allowedHosts: ['qq.com'], allowedPorts: new Set([443]), maxConns: 10,
    logLevel: 'silent', docsEnabled: false, debugEnabled: false, egressCheckUrl: '', egressCheckMethod: 'GET',
    maxConnsPerIp: 0, connectRatePerMinute: 0, trustProxyHops: 0, egressProxies: [], egressProxyHosts: null,
    maxStreams: 0, maxStreamsPerIp: 0,
    regionRouting: { param: 'region', routes: {} },
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  installColamsGate(app, config.colams);
  await app.init();
  try {
    await request(app.getHttpServer()).get('/metrics').expect(403);
    const res = await request(app.getHttpServer()).get('/metrics').set('X-Relay-Colams', config.colams).expect(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('# TYPE relay_connections_active gauge');
    expect(res.text).toContain('relay_connections_active 0');
    expect(res.text).toContain('# TYPE relay_upgrade_rejections_total counter');
    expect(res.text).toContain('# TYPE relay_egress_proxy_connections_total counter');
  } finally {
    await app.close();
  }
});
