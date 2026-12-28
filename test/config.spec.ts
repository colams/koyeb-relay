import { test } from 'vitest';
import assert from 'node:assert/strict';

import { loadConfig, parsePortList, LIMITS } from '../src/config.js';

const TOKEN = '0123456789abcdef0123456789abcdef';

test('loadConfig: 读取必需变量，端口列表与并发数有默认值', () => {
  const config = loadConfig({
    RELAY_TOKEN: TOKEN,
    RELAY_ALLOWED_HOSTS: 'qq.com,*.workbuddy.cn',
  });
  assert.equal(config.port, 8000);
  assert.equal(config.token, TOKEN);
  assert.equal(config.colams, 'colams');
  assert.deepEqual(config.allowedHosts, ['qq.com', 'workbuddy.cn']);
  assert.deepEqual([...config.allowedPorts], [443, 80]);
  assert.equal(config.maxConns, 64);
  assert.equal(config.logLevel, 'info');
  assert.equal(config.docsEnabled, true);
  assert.equal(config.maxConnsPerIp, 32);
  assert.equal(config.maxStreams, 256);
  assert.equal(config.maxStreamsPerIp, 128);
  assert.equal(config.connectRatePerMinute, 120);
  assert.equal(config.trustProxyHops, 1);
  assert.deepEqual(config.egressProxies, []);
  assert.equal(config.egressProxyHosts, null);
  assert.deepEqual(config.regionRouting, { param: 'region', routes: {} });
});

test('loadConfig: 环境变量覆盖与边界输入', () => {
  const config = loadConfig({
    PORT: '9999',
    RELAY_TOKEN: `  ${TOKEN}  `,
    RELAY_COLAMS: '  custom-colams  ',
    RELAY_ALLOWED_HOSTS: 'QQ.COM',
    RELAY_ALLOWED_PORTS: '443, 8443',
    RELAY_MAX_CONNS: '7',
    LOG_LEVEL: 'DEBUG',
    RELAY_DOCS_ENABLED: 'false',
  });
  assert.equal(config.port, 9999);
  assert.equal(config.token, TOKEN);
  assert.equal(config.colams, 'custom-colams');
  assert.deepEqual([...config.allowedPorts], [443, 8443]);
  assert.equal(config.maxConns, 7);
  assert.equal(config.logLevel, 'debug');
  assert.equal(config.docsEnabled, false);
});

test('loadConfig: 只设置 RELAY_COLAMS 即可启动；未设 RELAY_ALLOWED_HOSTS 时允许所有合法域名', () => {
  const config = loadConfig({ RELAY_COLAMS: 'my-colams' });
  assert.equal(config.colams, 'my-colams');
  assert.equal(config.token, '');
  assert.equal(config.allowedHosts, null);
  assert.deepEqual([...config.allowedPorts], [443, 80]);
});

test('loadConfig: 调试出口探针默认关闭且 URL/方法受校验', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.debugEnabled, false);
  assert.equal(defaults.egressCheckUrl, '');
  assert.equal(defaults.egressCheckMethod, 'GET');

  const enabled = loadConfig({
    RELAY_DEBUG_ENABLED: 'true',
    RELAY_EGRESS_CHECK_URL: 'https://probe.example.com/egress?k=v',
    RELAY_EGRESS_CHECK_METHOD: 'post',
  });
  assert.equal(enabled.debugEnabled, true);
  assert.equal(enabled.egressCheckUrl, 'https://probe.example.com/egress?k=v');
  assert.equal(enabled.egressCheckMethod, 'POST');

  assert.throws(() => loadConfig({ RELAY_EGRESS_CHECK_URL: 'not a url' }), /RELAY_EGRESS_CHECK_URL/);
  assert.throws(() => loadConfig({ RELAY_EGRESS_CHECK_URL: 'ftp://probe.example.com/egress' }), /只支持 http 或 https/);
  assert.throws(() => loadConfig({ RELAY_EGRESS_CHECK_METHOD: 'PUT' }), /RELAY_EGRESS_CHECK_METHOD/);
  assert.throws(() => loadConfig({ RELAY_DEBUG_ENABLED: 'maybe' }), /RELAY_DEBUG_ENABLED/);
});

test('loadConfig: RELAY_ALLOWED_HOSTS=* 或空串等价于允许所有；具体清单仍按后缀解析', () => {
  assert.equal(loadConfig({ RELAY_COLAMS: 'c', RELAY_ALLOWED_HOSTS: '*' }).allowedHosts, null);
  assert.equal(loadConfig({ RELAY_COLAMS: 'c', RELAY_ALLOWED_HOSTS: '   ' }).allowedHosts, null);
  assert.deepEqual(loadConfig({ RELAY_COLAMS: 'c', RELAY_ALLOWED_HOSTS: 'qq.com,*.workbuddy.cn' }).allowedHosts, ['qq.com', 'workbuddy.cn']);
});

test('loadConfig: 缺省可选变量与非法配置时抛错', () => {
  // token 不设最小长度（用户可能用 6 字符的短 token），只要非空且无空白即可。
  assert.equal(loadConfig({ RELAY_TOKEN: '123456', RELAY_ALLOWED_HOSTS: 'qq.com' }).token, '123456');
  assert.throws(() => loadConfig({ RELAY_TOKEN: 'has space in token', RELAY_ALLOWED_HOSTS: 'qq.com' }), /空白/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_COLAMS: '   ' }), /RELAY_COLAMS/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_COLAMS: 'has space' }), /空白/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', PORT: '70000' }), /PORT/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_ALLOWED_PORTS: '0' }), /端口/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_MAX_CONNS: '0' }), /RELAY_MAX_CONNS/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', LOG_LEVEL: 'verbose' }), /LOG_LEVEL/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_DOCS_ENABLED: 'sometimes' }), /RELAY_DOCS_ENABLED/);
});

test('parsePortList: 只接受逗号分隔的 1–65535 整数', () => {
  assert.deepEqual([...parsePortList('443,80, 443')], [443, 80]);
  assert.throws(() => parsePortList(''), /不能为空/);
  assert.throws(() => parsePortList('443-445'), /端口/);
  assert.throws(() => parsePortList('70000'), /端口/);
  assert.throws(() => parsePortList('http'), /端口/);
});

test('限制常量符合统一协议契约（32 KiB 帧、64 流、15s 连接超时）', () => {
  assert.equal(LIMITS.connectTimeoutMs, 15_000);
  assert.equal(LIMITS.maxPayloadBytes, 32 * 1024);
  assert.equal(LIMITS.maxStreamsPerConnection, 64);
  assert.equal(LIMITS.wsHighWaterBytes, 1024 * 1024);
  assert.equal(LIMITS.wsSendLowWaterBytes, 256 * 1024);
  assert.ok(LIMITS.pingIntervalMs >= 20_000 && LIMITS.pingIntervalMs <= 30_000);
});

test('loadConfig: 每 IP 限流、出口代理与区域路由配置解析', () => {
  const config = loadConfig({
    RELAY_COLAMS: 'c',
    RELAY_MAX_CONNS_PER_IP: '5',
    RELAY_MAX_STREAMS: '300',
    RELAY_MAX_STREAMS_PER_IP: '40',
    RELAY_CONNECT_RATE_PER_MINUTE: '0',
    RELAY_TRUST_PROXY_HOPS: '0',
    RELAY_EGRESS_PROXIES: 'http://user:pass@proxy1.example.com:3128,http://proxy2.example.com:8080',
    RELAY_EGRESS_PROXY_HOSTS: 'example.com,*.foo.com',
    RELAY_REGIONS: JSON.stringify({ us: 'https://relay-us.example.com', sg: 'https://relay-sg.example.com:8443' }),
    RELAY_REGION_PARAM: 'reg',
  });
  assert.equal(config.maxConnsPerIp, 5);
  assert.equal(config.maxStreams, 300);
  assert.equal(config.maxStreamsPerIp, 40);
  assert.equal(config.connectRatePerMinute, 0);
  assert.equal(config.trustProxyHops, 0);
  assert.equal(config.egressProxies.length, 2);
  assert.equal(config.egressProxies[0], 'http://user:pass@proxy1.example.com:3128');
  assert.deepEqual(config.egressProxyHosts, ['example.com', 'foo.com']);
  assert.equal(config.regionRouting.param, 'reg');
  assert.deepEqual(config.regionRouting.routes, {
    us: 'https://relay-us.example.com/',
    sg: 'https://relay-sg.example.com:8443/',
  });
  // RELAY_EGRESS_PROXY_HOSTS 设为 * 等价于“所有目标都走代理”。
  assert.equal(loadConfig({ RELAY_COLAMS: 'c', RELAY_EGRESS_PROXY_HOSTS: '*' }).egressProxyHosts, null);
});

test('loadConfig: 非法限流、出口代理与区域路由配置抛错且不泄露凭据', () => {
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_MAX_CONNS_PER_IP: '-1' }), /RELAY_MAX_CONNS_PER_IP/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_MAX_STREAMS: '-1' }), /RELAY_MAX_STREAMS/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_MAX_STREAMS_PER_IP: 'many' }), /RELAY_MAX_STREAMS_PER_IP/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_CONNECT_RATE_PER_MINUTE: 'many' }), /RELAY_CONNECT_RATE_PER_MINUTE/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_TRUST_PROXY_HOPS: '11' }), /RELAY_TRUST_PROXY_HOPS/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_EGRESS_PROXIES: 'https://proxy.example.com:443' }), /只支持 http/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_EGRESS_PROXIES: 'http://proxy.example.com:3128/path' }), /不能包含路径/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_EGRESS_PROXIES: 'not a url' }), /非法代理 URL/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_REGIONS: 'not json' }), /RELAY_REGIONS/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_REGIONS: '[]' }), /RELAY_REGIONS/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_REGIONS: JSON.stringify({ US: 'https://relay.example.com' }) }), /非法区域 id/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_REGIONS: JSON.stringify({ us: 'ftp://relay.example.com' }) }), /只支持 http/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_REGIONS: JSON.stringify({ us: 'https://user:pass@relay.example.com' }) }), /不能包含凭据/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_REGIONS: JSON.stringify({ us: 'https://relay.example.com/path' }) }), /不能带路径/);
  assert.throws(() => loadConfig({ RELAY_COLAMS: 'c', RELAY_REGION_PARAM: 'bad param' }), /RELAY_REGION_PARAM/);
});

test('loadConfig: NODE_ENV=production 强制非默认 colams，并默认关闭在线文档', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /RELAY_COLAMS/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production', RELAY_COLAMS: 'colams' }), /RELAY_COLAMS/);
  const prod = loadConfig({ NODE_ENV: 'production', RELAY_COLAMS: 'prod-random-colams' });
  assert.equal(prod.docsEnabled, false);
  const prodDocs = loadConfig({ NODE_ENV: 'production', RELAY_COLAMS: 'prod-random-colams', RELAY_DOCS_ENABLED: 'true' });
  assert.equal(prodDocs.docsEnabled, true);
  // 非生产环境保持原默认值：colams 可用默认值、文档默认开启。
  const dev = loadConfig({});
  assert.equal(dev.colams, 'colams');
  assert.equal(dev.docsEnabled, true);
});
