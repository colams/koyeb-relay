import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';

import { createTunnelHub, isAuthorizedHeader, tokenMatches } from '../src/tunnel/tunnel-hub.js';
import type { ConnectTcpFn, LookupFn, LookupRecord } from '../src/tunnel/tunnel-hub.js';
import { decodeDataFrame, encodeDataFrame } from '../src/tunnel/frames.js';
import { createLogger } from '../src/infra/logger.js';
import type { AppLogger } from '../src/infra/logger.js';
import { LIMITS } from '../src/config.js';
import type { RelayConfig, RelayLimits } from '../src/config.js';

const TOKEN = 'unit-test-token-0123456789abcdef';
const COLAMS = 'unit-test-colams';
const PUBLIC_V4 = '93.184.216.34';
const cleanups: Array<() => unknown | Promise<unknown>> = [];

afterEach(async () => {
  const fns = cleanups.splice(0).reverse();
  for (const fn of fns) await fn();
});

type MessageEntry = { data: Buffer; isBinary: boolean };
type MessageWaiter = {
  resolve: (entry: MessageEntry) => void;
  reject: (err: Error) => void;
};

function makeConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    port: 0,
    token: TOKEN,
    colams: COLAMS,
    allowedHosts: ['qq.com', 'weixin.qq.com'],
    allowedPorts: new Set([443, 80]),
    maxConns: 20,
    logLevel: 'silent',
    docsEnabled: true,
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

const publicLookup: LookupFn = async () => [{ address: PUBLIC_V4, family: 4 }];

function silentLogger() {
  return createLogger('silent');
}

/** 捕获 logger 写出的 JSON 行，供断言日志字段。 */
function captureLogger(): { logger: AppLogger; events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  const stream = {
    write(chunk: string | Uint8Array): boolean {
      events.push(JSON.parse(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')));
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  return { logger: createLogger('debug', { stdout: stream, stderr: stream }), events };
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

interface StartRelayOptions {
  config?: RelayConfig;
  lookup?: LookupFn;
  connectTcp?: ConnectTcpFn;
  limits?: Partial<RelayLimits>;
  logger?: AppLogger;
}

async function startRelay(options: StartRelayOptions = {}) {
  const config = options.config ?? makeConfig();
  const relay = createTunnelHub({
    config,
    lookup: options.lookup ?? publicLookup,
    connectTcp: options.connectTcp,
    limits: options.limits,
    logger: options.logger ?? silentLogger(),
  });
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    relay.closeConnections();
    for (const ws of relay.tunnels) ws.terminate();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { ...relay, server, port, wsUrl: 'ws://127.0.0.1:' + port + '/tunnel' };
}

type RelayHandle = Awaited<ReturnType<typeof startRelay>>;

async function startEcho() {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket: net.Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => socket.write(chunk));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port, server };
}

function echoConnector(echoPort: number, calls: Array<{ address: string; port: number; timeoutMs: number }> = []): ConnectTcpFn {
  return (address, port, timeoutMs) => new Promise((resolve, reject) => {
    calls.push({ address, port, timeoutMs });
    const socket = net.connect({ host: '127.0.0.1', port: echoPort });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      socket.destroy();
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    }, Math.max(1, timeoutMs));
    socket.once('connect', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function createMessageQueue(ws: WebSocket) {
  const queue: MessageEntry[] = [];
  const waiters: MessageWaiter[] = [];
  let closeInfo: { code: number; reason: string } | null = null;

  ws.on('message', (data: RawData, isBinary: boolean) => {
    const entry = { data: rawDataToBuffer(data), isBinary };
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(entry);
    else queue.push(entry);
  });
  ws.on('close', (code: number, reason: Buffer) => {
    closeInfo = { code, reason: reason?.toString?.() ?? '' };
    for (const waiter of waiters.splice(0)) waiter.reject(new Error('WebSocket closed (' + code + ')'));
  });

  return {
    next(timeoutMs = 2000): Promise<MessageEntry> {
      if (queue.length > 0) return Promise.resolve(queue.shift() as MessageEntry);
      if (closeInfo) return Promise.reject(new Error('WebSocket closed (' + closeInfo.code + ')'));
      return new Promise<MessageEntry>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>;
        const waiter: MessageWaiter = {
          resolve: (entry) => { clearTimeout(timer); resolve(entry); },
          reject: (err) => { clearTimeout(timer); reject(err); },
        };
        timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('等待 WebSocket 消息超时（' + timeoutMs + 'ms）'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    get closeInfo() { return closeInfo; },
  };
}

type MessageQueue = ReturnType<typeof createMessageQueue>;
type ControlFrame = { type: string; id?: number; code?: string; message?: string; [key: string]: unknown };

function newWs(url: string, headers: Record<string, string> = {}): WebSocket {
  return new WebSocket(url, { headers: { 'X-Relay-Colams': COLAMS, ...headers } });
}

function bearerHeaders(): Record<string, string> {
  return { Authorization: 'Bearer ' + TOKEN };
}

async function openAuthorized(url: string, extraHeaders: Record<string, string> = {}): Promise<WebSocket> {
  const ws = newWs(url, { ...bearerHeaders(), ...extraHeaders });
  await once(ws, 'open');
  return ws;
}

function wsHandshakeStatus(url: string, headers: Record<string, string> = {}, withColams = true): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = withColams ? newWs(url, headers) : new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ws.terminate();
      reject(new Error('等待 WebSocket 升级结果超时'));
    }, 2000);
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res.statusCode);
    });
    ws.on('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      reject(new Error('本应被拒绝，但 WebSocket 升级成功'));
    });
    ws.on('error', () => {});
  });
}

async function expectJson(messages: MessageQueue, timeoutMs = 2000): Promise<ControlFrame> {
  const message = await messages.next(timeoutMs);
  assert.equal(message.isBinary, false, '应为文本控制帧');
  return JSON.parse(message.data.toString('utf8')) as ControlFrame;
}

function sendControl(ws: WebSocket, frame: Record<string, unknown>): void {
  ws.send(JSON.stringify(frame));
}

function sendData(ws: WebSocket, id: number, payload: Buffer | string): void {
  ws.send(encodeDataFrame(id, Buffer.isBuffer(payload) ? payload : Buffer.from(payload)));
}

async function openOk(ws: WebSocket, messages: MessageQueue, id: number, host = 'www.qq.com', port = 443): Promise<void> {
  sendControl(ws, { type: 'open', id, host, port });
  const frame = await expectJson(messages);
  assert.equal(frame.type, 'opened', JSON.stringify(frame));
  assert.equal(frame.id, id);
}
/** 释放流后重试 open，直到服务端归还配额；避免对固定延迟的依赖。 */
async function openWhenCapacity(ws: WebSocket, messages: MessageQueue, id: number, host = 'www.qq.com', port = 443): Promise<void> {
  const deadline = Date.now() + 3000;
  for (;;) {
    sendControl(ws, { type: 'open', id, host, port });
    const frame = await expectJson(messages);
    if (frame.type === 'opened') {
      assert.equal(frame.id, id);
      return;
    }
    assert.equal(frame.type, 'error');
    assert.equal(frame.code, 'STREAM_LIMIT');
    if (Date.now() > deadline) throw new Error('等待流配额释放超时');
    await delay(20);
  }
}

async function openError(ws: WebSocket, messages: MessageQueue, id: number, host: string, port: number, code: string): Promise<ControlFrame> {
  sendControl(ws, { type: 'open', id, host, port });
  const frame = await expectJson(messages);
  assert.equal(frame.type, 'error');
  assert.equal(frame.id, id);
  assert.equal(frame.code, code);
  return frame;
}

async function expectData(messages: MessageQueue, expectedId: number, timeoutMs = 2000): Promise<Buffer> {
  const message = await messages.next(timeoutMs);
  assert.equal(message.isBinary, true, '应为二进制数据帧');
  const decoded = decodeDataFrame(message.data);
  assert.ok(decoded, '二进制帧不足 4 字节');
  assert.equal(decoded.streamId, expectedId);
  return decoded.payload;
}

async function expectFin(messages: MessageQueue, id: number): Promise<void> {
  const frame = await expectJson(messages);
  assert.equal(frame.type, 'fin', JSON.stringify(frame));
  assert.equal(frame.id, id);
}

async function connectExpectError(relay: Pick<RelayHandle, 'wsUrl'>, payload: unknown): Promise<{ error: ControlFrame; closeCode: number }> {
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  const closed = once(ws, 'close') as Promise<[number, Buffer]>;
  if (Buffer.isBuffer(payload) || typeof payload === 'string') ws.send(payload);
  else ws.send(JSON.stringify(payload));
  const error = await expectJson(messages);
  const [closeCode] = await closed;
  return { error, closeCode };
}

async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await delay(5);
  }
}

test('tokenMatches / isAuthorizedHeader：只接受标准 Bearer 头', () => {
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches(TOKEN, TOKEN + 'x'), false);
  assert.equal(tokenMatches(TOKEN, ''), false);
  assert.equal(isAuthorizedHeader('Bearer ' + TOKEN, TOKEN), true);
  assert.equal(isAuthorizedHeader('bearer ' + TOKEN, TOKEN), true);
  assert.equal(isAuthorizedHeader('Bearer   ' + TOKEN + '  ', TOKEN), true);
  assert.equal(isAuthorizedHeader('Basic ' + Buffer.from(TOKEN).toString('base64'), TOKEN), false);
  assert.equal(isAuthorizedHeader(undefined, TOKEN), false);
  assert.equal(isAuthorizedHeader('Bearer wrong', TOKEN), false);
});

test('WebSocket 鉴权：缺失 / 错误 / 查询串 token 都 401，正确 Bearer 可升级', async () => {
  const echo = await startEcho();
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port) });

  assert.equal(await wsHandshakeStatus(relay.wsUrl), 401);
  assert.equal(await wsHandshakeStatus(relay.wsUrl, { Authorization: 'Bearer wrong-token' }), 401);
  assert.equal(await wsHandshakeStatus(relay.wsUrl + '?token=' + TOKEN), 401);
  assert.equal(await wsHandshakeStatus(relay.wsUrl, { Authorization: 'Basic ' + Buffer.from('x:y').toString('base64') }), 401);

  const ws = await openAuthorized(relay.wsUrl);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('X-Relay-Colams 门禁：缺失/错误 403，先于 Bearer；带对 colams 才继续到 401/101', async () => {
  const relay = await startRelay({ lookup: publicLookup });

  assert.equal(await wsHandshakeStatus(relay.wsUrl, {}, false), 403, '缺失 colams → 403');
  assert.equal(await wsHandshakeStatus(relay.wsUrl, bearerHeaders(), false), 403, '只有 Bearer 没有 colams → 403');
  assert.equal(await wsHandshakeStatus(relay.wsUrl, { ...bearerHeaders(), 'X-Relay-Colams': 'wrong-colams' }, false), 403, '错误 colams → 403');
  assert.equal(await wsHandshakeStatus(relay.wsUrl, {}), 401, 'colams 通过后才轮到 Bearer 401');

  const ws = await openAuthorized(relay.wsUrl);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('RELAY_TOKEN 未设置（空）时只靠 X-Relay-Colams 门禁：无 Authorization 也能升级', async () => {
  const relay = await startRelay({ config: makeConfig({ token: '' }) });

  assert.equal(await wsHandshakeStatus(relay.wsUrl, {}, false), 403, '缺 colams 仍 403');

  const ws = newWs(relay.wsUrl);
  await once(ws, 'open');
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('统一协议：open → opened → 双向 streamId 帧回显，连接用已校验 IP 而不是域名', async () => {
  const echo = await startEcho();
  const calls: Array<{ address: string; port: number; timeoutMs: number }> = [];
  const lookups: string[] = [];
  const lookup: LookupFn = async (host) => { lookups.push(host); return [{ address: PUBLIC_V4, family: 4 }]; };
  const relay = await startRelay({ lookup, connectTcp: echoConnector(echo.port, calls) });

  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  await openOk(ws, messages, 1, 'WWW.QQ.COM.', 443);
  assert.deepEqual(lookups, ['www.qq.com']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].address, PUBLIC_V4);
  assert.equal(calls[0].port, 443);

  const payload = Buffer.from('hello raw tcp');
  sendData(ws, 1, payload);
  const echoed = await expectData(messages, 1);
  assert.equal(echoed.toString(), 'hello raw tcp');

  const metrics = relay.metrics.render();
  assert.match(metrics, /relay_streams_total 1/);
  assert.match(metrics, /relay_streams_active 1/);
  assert.ok(metrics.includes('relay_bytes_total{direction="client_to_target"} ' + payload.length));
  assert.ok(metrics.includes('relay_bytes_total{direction="target_to_client"} ' + payload.length));

  const closed = once(ws, 'close');
  ws.close();
  await closed;
});

test('多路复用：同一连接两条流互不串流，fin 只结束对应流、不影响其他流', async () => {
  const echo = await startEcho();
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port) });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  await openOk(ws, messages, 1);
  await openOk(ws, messages, 2);
  sendData(ws, 1, 'one');
  sendData(ws, 2, 'two');
  const seen = new Map<number, string>();
  while (seen.size < 2) {
    const message = await messages.next();
    assert.equal(message.isBinary, true);
    const decoded = decodeDataFrame(message.data);
    assert.ok(decoded);
    seen.set(decoded.streamId, decoded.payload.toString());
  }
  assert.equal(seen.get(1), 'one');
  assert.equal(seen.get(2), 'two');

  // 客户端结束流 1（整个流，不是半关闭）：服务端释放它，不再响应其迟到数据。
  sendControl(ws, { type: 'fin', id: 1 });
  sendData(ws, 1, 'late-after-fin');
  sendData(ws, 2, 'still-two');
  assert.equal((await expectData(messages, 2)).toString(), 'still-two');
  assert.equal(ws.readyState, WebSocket.OPEN);

  sendControl(ws, { type: 'fin', id: 2 });
  await openOk(ws, messages, 3);
  sendData(ws, 3, 'three');
  assert.equal((await expectData(messages, 3)).toString(), 'three');
  ws.terminate();
});

test('白名单与 SSRF：流级 error（连接不关），之后同一连接仍能打开合法流', async () => {
  const echo = await startEcho();
  let records: LookupRecord[] = [{ address: PUBLIC_V4, family: 4 }];
  let dnsThrows = false;
  let lookupCalls = 0;
  let connectCalls = 0;
  const lookup: LookupFn = async () => {
    lookupCalls += 1;
    if (dnsThrows) throw Object.assign(new Error('dns fail'), { code: 'ENOTFOUND' });
    return records;
  };
  const connectTcp: ConnectTcpFn = async () => {
    connectCalls += 1;
    return net.connect({ host: '127.0.0.1', port: echo.port });
  };
  const relay = await startRelay({ lookup, connectTcp });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  await openError(ws, messages, 1, 'evilqq.com', 443, 'HOST_NOT_ALLOWED');
  assert.equal(lookupCalls, 0);

  await openError(ws, messages, 2, 'www.qq.com', 22, 'PORT_NOT_ALLOWED');
  assert.equal(lookupCalls, 0);

  records = [{ address: '169.254.169.254', family: 4 }];
  await openError(ws, messages, 3, 'www.qq.com', 443, 'PRIVATE_ADDRESS');
  assert.equal(lookupCalls, 1);

  records = [{ address: PUBLIC_V4, family: 4 }, { address: '127.0.0.1', family: 4 }];
  await openError(ws, messages, 4, 'www.qq.com', 443, 'PRIVATE_ADDRESS');

  dnsThrows = true;
  await openError(ws, messages, 5, 'www.qq.com', 443, 'DNS_FAILED');
  assert.equal(connectCalls, 0, '上述拒绝路径都不能调用 connectTcp');

  // 连接仍可用：恢复合法 DNS 后同一 WS 上开新流并回显。
  dnsThrows = false;
  records = [{ address: PUBLIC_V4, family: 4 }];
  await openOk(ws, messages, 6, 'www.qq.com', 443);
  sendData(ws, 6, 'still-usable');
  assert.equal((await expectData(messages, 6)).toString(), 'still-usable');
  assert.equal(connectCalls, 1);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('PRIVATE_ADDRESS 拒绝时日志带完整 DNS 解析结果、blocked 地址与 stream 上下文', async () => {
  const { logger, events } = captureLogger();
  const records: LookupRecord[] = [
    { address: PUBLIC_V4, family: 4 },
    { address: '127.0.0.1', family: 4 },
  ];
  const relay = await startRelay({
    lookup: async () => records,
    connectTcp: async () => { throw new Error('不应 connect'); },
    logger,
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  await openError(ws, messages, 7, 'www.qq.com', 443, 'PRIVATE_ADDRESS');

  const rejected = events.find((e) => e.event === 'private_address_rejected');
  assert.ok(rejected, '应记录 private_address_rejected');
  assert.deepEqual(rejected.addresses, [
    { address: PUBLIC_V4, family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);
  assert.deepEqual(rejected.blocked, [{ address: '127.0.0.1', family: 4 }]);
  assert.equal(rejected.addressCount, 2);
  assert.equal(rejected.host, 'www.qq.com');
  assert.equal(rejected.port, 443);
  assert.equal(rejected.stream, 7);

  const lookupOk = events.find((e) => e.event === 'dns_lookup_ok');
  assert.ok(lookupOk, 'debug 级别应记录 dns_lookup_ok');
  assert.deepEqual(lookupOk.addresses, rejected.addresses);
  ws.terminate();
});

test('DNS 结果超过上限时按 IPv4/IPv6 交替保留并截断，不返回 DNS_FAILED', async () => {
  const records: LookupRecord[] = [
    ...Array.from({ length: 9 }, (_, i) => ({ address: '93.184.216.' + (i + 1), family: 4 })),
    ...Array.from({ length: 9 }, (_, i) => ({
      address: '2606:2800:220:1:248:1893:25c8:' + (i + 1).toString(16).padStart(4, '0'),
      family: 6,
    })),
  ];
  const calls: Array<{ address: string; port: number; timeoutMs: number }> = [];
  const relay = await startRelay({
    lookup: async () => records,
    connectTcp: async (address, port, timeoutMs) => {
      calls.push({ address, port, timeoutMs });
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  await openError(ws, messages, 1, 'www.qq.com', 443, 'CONNECT_FAILED');
  assert.equal(calls.length, LIMITS.maxAddressesPerHost, '超过上限的地址不应全部尝试');
  const called = calls.map((call) => call.address);
  assert.equal(new Set(called).size, LIMITS.maxAddressesPerHost, '同一地址不重复尝试');
  assert.deepEqual(
    called.filter((address) => net.isIP(address) === 4),
    records.slice(0, 8).map((record) => record.address),
    'IPv4 通道按 DNS 顺序尝试前 8 个 IPv4 地址',
  );
  assert.deepEqual(
    called.filter((address) => net.isIP(address) === 6),
    records.slice(9, 17).map((record) => record.address),
    'IPv6 通道按 DNS 顺序尝试前 8 个 IPv6 地址，与 IPv4 交替占满 16 个名额',
  );
  ws.terminate();
});

test('Happy Eyeballs：IPv6 通道先连上时不等待 IPv4 通道超时', async () => {
  const echo = await startEcho();
  const records: LookupRecord[] = [
    { address: '93.184.216.10', family: 4 },
    { address: '93.184.216.11', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:0001', family: 6 },
    { address: '2606:2800:220:1:248:1893:25c8:0002', family: 6 },
  ];
  const calls: string[] = [];
  const relay = await startRelay({
    lookup: async () => records,
    connectTcp: (address, _port, _timeoutMs) => {
      calls.push(address);
      if (net.isIP(address) === 6) {
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            const socket = net.connect({ host: '127.0.0.1', port: echo.port });
            socket.once('connect', () => resolve(socket));
            socket.once('error', reject);
          }, 20);
        });
      }
      // IPv4 通道始终挂起，模拟从机房到 IPv4 地址黑洞（既不成功也不立即拒绝）。
      return new Promise<net.Socket>(() => {});
    },
    limits: { ...LIMITS, connectTimeoutMs: 2000, handshakeTimeoutMs: 1000, pingIntervalMs: 5000 },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  const started = Date.now();
  await openOk(ws, messages, 1, 'www.qq.com', 443);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 600, 'IPv6 已连通，不应等待 IPv4 首个地址 1.2s 预算耗尽（实际 ' + elapsed + 'ms）');
  assert.ok(calls.includes(records[2].address), 'IPv6 通道应已发起连接');
  sendData(ws, 1, 'via-ipv6');
  assert.equal((await expectData(messages, 1)).toString(), 'via-ipv6');
  ws.terminate();
});

test('超过上限的 DNS 结果中只要含私网地址仍整单拒绝', async () => {
  const records: LookupRecord[] = [
    ...Array.from({ length: 17 }, (_, i) => ({ address: '93.184.216.' + (i + 1), family: 4 })),
    { address: '127.0.0.1', family: 4 },
  ];
  let connectCalls = 0;
  const relay = await startRelay({
    lookup: async () => records,
    connectTcp: async () => {
      connectCalls += 1;
      throw new Error('不应 connect');
    },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  await openError(ws, messages, 1, 'www.qq.com', 443, 'PRIVATE_ADDRESS');
  assert.equal(connectCalls, 0);
  ws.terminate();
});

test('DNS 失败与连接失败会记录错误码、地址尝试，且都是流级错误', async () => {
  const { logger, events } = captureLogger();
  let mode = 'dns';
  const lookup: LookupFn = async () => {
    if (mode === 'dns') throw Object.assign(new Error('dns fail'), { code: 'ENOTFOUND' });
    return [{ address: PUBLIC_V4, family: 4 }];
  };
  const connectTcp: ConnectTcpFn = async () => {
    throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  };
  const relay = await startRelay({ lookup, connectTcp, logger });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  await openError(ws, messages, 1, 'www.qq.com', 443, 'DNS_FAILED');
  const dnsFailed = events.find((e) => e.event === 'dns_lookup_failed');
  assert.ok(dnsFailed);
  assert.equal(dnsFailed.code, 'ENOTFOUND');
  assert.equal(dnsFailed.message, 'dns fail');
  assert.equal(dnsFailed.stream, 1);
  assert.equal(typeof dnsFailed.durationMs, 'number');

  mode = 'ok';
  await openError(ws, messages, 2, 'www.qq.com', 443, 'CONNECT_FAILED');
  const attempt = events.find((e) => e.event === 'connect_attempt_failed');
  assert.ok(attempt);
  assert.equal(attempt.address, PUBLIC_V4);
  assert.equal(attempt.code, 'ECONNREFUSED');
  assert.equal(attempt.message, 'refused');
  const exhausted = events.find((e) => e.event === 'connect_attempts_exhausted');
  assert.ok(exhausted);
  assert.equal(exhausted.lastCode, 'ECONNREFUSED');
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('允许所有域名（allowedHosts=null）：任意公网域名通过，IP 字面量与端口白名单仍按流生效', async () => {
  const echo = await startEcho();
  const relay = await startRelay({
    config: makeConfig({ allowedHosts: null }),
    lookup: publicLookup,
    connectTcp: echoConnector(echo.port),
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  await openOk(ws, messages, 1, 'tgalileo.com', 443);
  sendData(ws, 1, 'ok');
  assert.equal((await expectData(messages, 1)).toString(), 'ok');

  await openError(ws, messages, 2, '93.184.216.34', 443, 'HOST_NOT_ALLOWED');
  await openError(ws, messages, 3, 'tgalileo.com', 22, 'PORT_NOT_ALLOWED');
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('连接级协议错误：非法 JSON、未知 type、旧 connect 帧、非法 id、过短二进制帧、streamId=0', async () => {
  const relay = await startRelay({ lookup: publicLookup, connectTcp: async () => { throw new Error('不应 connect'); } });

  let result = await connectExpectError(relay, 'not-json');
  assert.equal(result.error.code, 'INVALID_JSON');
  assert.equal(result.error.id, undefined);
  assert.equal(result.closeCode, 1002);

  result = await connectExpectError(relay, { type: 'hello' });
  assert.equal(result.error.code, 'INVALID_MESSAGE');
  assert.equal(result.closeCode, 1002);

  // 旧协议首帧不再兼容：connect 被当作未知控制消息。
  result = await connectExpectError(relay, { type: 'connect', host: 'www.qq.com', port: 443 });
  assert.equal(result.error.code, 'INVALID_MESSAGE');
  assert.equal(result.closeCode, 1002);

  result = await connectExpectError(relay, { type: 'open', id: 0, host: 'www.qq.com', port: 443 });
  assert.equal(result.error.code, 'INVALID_MESSAGE');
  assert.equal(result.closeCode, 1002);

  result = await connectExpectError(relay, { type: 'open', id: 1.5, host: 'www.qq.com', port: 443 });
  assert.equal(result.error.code, 'INVALID_MESSAGE');

  result = await connectExpectError(relay, { type: 'fin', id: '1' });
  assert.equal(result.error.code, 'INVALID_MESSAGE');

  result = await connectExpectError(relay, Buffer.from([0, 0, 0]));
  assert.equal(result.error.code, 'INVALID_MESSAGE');
  assert.equal(result.closeCode, 1002);

  result = await connectExpectError(relay, Buffer.from([0, 0, 0, 0, 1]));
  assert.equal(result.error.code, 'INVALID_MESSAGE');
  assert.equal(result.closeCode, 1002);
});

test('opened 前发该流数据 → error(id, NOT_CONNECTED) 结束该流，连接仍可开其他流', async () => {
  const echo = await startEcho();
  let hold = true;
  let lookupStartedResolve!: () => void;
  const lookupStarted = new Promise<void>((resolve) => { lookupStartedResolve = resolve; });
  let releaseLookup!: (records: LookupRecord[]) => void;
  const lookup: LookupFn = () => {
    if (!hold) return Promise.resolve([{ address: PUBLIC_V4, family: 4 }]);
    lookupStartedResolve();
    hold = false;
    return new Promise<LookupRecord[]>((resolve) => { releaseLookup = resolve; });
  };
  const relay = await startRelay({ lookup, connectTcp: echoConnector(echo.port) });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  sendControl(ws, { type: 'open', id: 1, host: 'www.qq.com', port: 443 });
  await lookupStarted;
  sendData(ws, 1, 'too-early');
  const frame = await expectJson(messages);
  assert.equal(frame.type, 'error');
  assert.equal(frame.id, 1);
  assert.equal(frame.code, 'NOT_CONNECTED');
  releaseLookup([]);

  // 流 1 已结束；连接仍能开流 2 并正常收发。
  await openOk(ws, messages, 2);
  sendData(ws, 2, 'after-error');
  assert.equal((await expectData(messages, 2)).toString(), 'after-error');
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('流级错误彼此独立：重复 id → STREAM_EXISTS、超限 → STREAM_LIMIT，原流不受影响', async () => {
  const echo = await startEcho();
  const relay = await startRelay({
    lookup: publicLookup,
    connectTcp: echoConnector(echo.port),
    limits: { ...LIMITS, maxStreamsPerConnection: 2 },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  await openOk(ws, messages, 1);
  await openOk(ws, messages, 2);
  await openError(ws, messages, 3, 'www.qq.com', 443, 'STREAM_LIMIT');
  await openError(ws, messages, 1, 'www.qq.com', 443, 'STREAM_EXISTS');

  sendData(ws, 1, 'still-one');
  assert.equal((await expectData(messages, 1)).toString(), 'still-one');
  assert.equal(ws.readyState, WebSocket.OPEN);

  sendControl(ws, { type: 'fin', id: 1 });
  await openOk(ws, messages, 3);
  sendData(ws, 3, 'now-three');
  assert.equal((await expectData(messages, 3)).toString(), 'now-three');
  ws.terminate();
});

test('流连接错误码：DNS 失败、CONNECT_FAILED、CONNECT_TIMEOUT（连接不关闭）', async () => {
  let mode = 'dns';
  const lookup: LookupFn = async () => {
    if (mode === 'dns') throw Object.assign(new Error('dns fail'), { code: 'ENOTFOUND' });
    return [{ address: PUBLIC_V4, family: 4 }];
  };
  const connectTcp: ConnectTcpFn = async () => {
    if (mode === 'fail') throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    return new Promise<net.Socket>(() => {}); // hang，等 withConnectTimeout 超时
  };
  const relay = await startRelay({
    lookup,
    connectTcp,
    limits: { ...LIMITS, connectTimeoutMs: 80, handshakeTimeoutMs: 1000, pingIntervalMs: 5000 },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  await openError(ws, messages, 1, 'www.qq.com', 443, 'DNS_FAILED');

  mode = 'fail';
  await openError(ws, messages, 2, 'www.qq.com', 443, 'CONNECT_FAILED');

  mode = 'hang';
  await openError(ws, messages, 3, 'www.qq.com', 443, 'CONNECT_TIMEOUT');
  assert.equal(ws.readyState, WebSocket.OPEN, '流错误不能关闭连接');
  ws.terminate();
});

test('握手超时：升级后不发 open → HANDSHAKE_TIMEOUT / 1008；非法 open 不解除；合法 open 后连接可空闲', async () => {
  const echo = await startEcho();
  const limits = { ...LIMITS, handshakeTimeoutMs: 60, pingIntervalMs: 5000 };
  const relay = await startRelay({ limits, lookup: publicLookup, connectTcp: echoConnector(echo.port) });

  // 1) 完全不发 open。
  const idle = await openAuthorized(relay.wsUrl);
  const idleMessages = createMessageQueue(idle);
  const idleClosed = once(idle, 'close') as Promise<[number, Buffer]>;
  const timeoutFrame = await expectJson(idleMessages, 1500);
  assert.equal(timeoutFrame.code, 'HANDSHAKE_TIMEOUT');
  assert.equal(timeoutFrame.id, undefined);
  const [timeoutCode] = await idleClosed;
  assert.equal(timeoutCode, 1008);

  // 2) 只发被拒绝的 open：不满足“通过校验并开始建连”，仍会握手超时。
  const rejected = await openAuthorized(relay.wsUrl);
  const rejectedMessages = createMessageQueue(rejected);
  await openError(rejected, rejectedMessages, 1, 'evilqq.com', 443, 'HOST_NOT_ALLOWED');
  const rejectedClosed = once(rejected, 'close') as Promise<[number, Buffer]>;
  const secondTimeout = await expectJson(rejectedMessages, 1500);
  assert.equal(secondTimeout.code, 'HANDSHAKE_TIMEOUT');
  const [rejectedCode] = await rejectedClosed;
  assert.equal(rejectedCode, 1008);

  // 3) 合法 open 后握手计时器停止，空闲超过 handshakeTimeoutMs 仍可再开新流。
  const busy = await openAuthorized(relay.wsUrl);
  const busyMessages = createMessageQueue(busy);
  await openOk(busy, busyMessages, 1);
  await delay(160);
  assert.equal(busy.readyState, WebSocket.OPEN);
  await openOk(busy, busyMessages, 2);
  busy.terminate();
});

test('RELAY_MAX_CONNS：超出上限的升级返回 503，释放后可再连接', async () => {
  const relay = await startRelay({ config: makeConfig({ maxConns: 1 }), lookup: publicLookup });
  const ws1 = await openAuthorized(relay.wsUrl);
  assert.equal(await wsHandshakeStatus(relay.wsUrl, bearerHeaders()), 503);

  ws1.terminate();
  await waitUntil(() => relay.tunnels.size === 0);
  const ws2 = await openAuthorized(relay.wsUrl);
  assert.equal(ws2.readyState, WebSocket.OPEN);
  ws2.terminate();
});

test('大数据：双向数据按 maxPayload 切片为带 streamId 的二进制帧，重组后内容一致', async () => {
  const echo = await startEcho();
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port) });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  await openOk(ws, messages, 9);

  const total = 100_000;
  const payload = Buffer.alloc(total);
  for (let i = 0; i < total; i += 1) payload[i] = i % 251;
  for (let offset = 0; offset < total; offset += LIMITS.maxPayloadBytes) {
    sendData(ws, 9, payload.subarray(offset, offset + LIMITS.maxPayloadBytes));
  }

  const out = Buffer.alloc(total);
  let received = 0;
  let frameCount = 0;
  while (received < total) {
    const message = await messages.next(3000);
    assert.equal(message.isBinary, true);
    const decoded = decodeDataFrame(message.data);
    assert.ok(decoded);
    assert.equal(decoded.streamId, 9);
    assert.ok(decoded.payload.length <= LIMITS.maxPayloadBytes, '帧过大: ' + decoded.payload.length);
    decoded.payload.copy(out, received);
    received += decoded.payload.length;
    frameCount += 1;
  }
  assert.equal(received, total);
  assert.ok(frameCount >= Math.ceil(total / LIMITS.maxPayloadBytes));
  assert.deepEqual(out, payload);
  ws.terminate();
});

test('心跳：relay 周期发 WS ping，客户端自动 pong 后流仍可传数据', async () => {
  const echo = await startEcho();
  const relay = await startRelay({
    lookup: publicLookup,
    connectTcp: echoConnector(echo.port),
    limits: { ...LIMITS, pingIntervalMs: 25, handshakeTimeoutMs: 1000 },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  let pings = 0;
  ws.on('ping', () => { pings += 1; });
  await openOk(ws, messages, 1);
  await waitUntil(() => pings >= 2, 5000);
  sendData(ws, 1, 'still-alive');
  assert.equal((await expectData(messages, 1, 2000)).toString(), 'still-alive');
  ws.terminate();
});

test('F2 回归：持续 client→target 背压下不暂停 WS，pong 可读、心跳不误杀，drain 后继续转发', async () => {
  const pausedSockets = new Set<net.Socket>();
  const targetServer = net.createServer({ pauseOnConnect: true }, (socket) => {
    pausedSockets.add(socket);
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    for (const socket of pausedSockets) socket.destroy();
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  });
  const targetPort = (targetServer.address() as AddressInfo).port;
  const relay = await startRelay({
    lookup: publicLookup,
    connectTcp: async () => net.connect({ host: '127.0.0.1', port: targetPort }),
    limits: { ...LIMITS, pingIntervalMs: 60, handshakeTimeoutMs: 1000, wsHighWaterBytes: 8 * 1024 * 1024 },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  await openOk(ws, messages, 1);

  const hubWs = [...relay.tunnels][0];
  let pings = 0;
  ws.on('ping', () => { pings += 1; });
  const framePayload = Buffer.alloc(LIMITS.maxPayloadBytes, 0x61);
  for (let i = 0; i < 80; i += 1) sendData(ws, 1, framePayload);

  await waitUntil(() => pings >= 4, 3000);
  assert.equal(hubWs.isPaused, false, '背压时不能暂停整个 WebSocket');
  assert.equal(ws.readyState, WebSocket.OPEN, '健康连接不能被心跳误杀');

  const targetSocket = [...pausedSockets][0];
  let received = 0;
  targetSocket.on('data', (chunk: Buffer) => { received += chunk.length; });
  targetSocket.resume();
  await waitUntil(() => received >= LIMITS.maxPayloadBytes, 3000);
  ws.terminate();
});

test('F2 防护：单流 client→target 待写队列超限 → error(id, BACKPRESSURE)，连接与其他流不受影响', async () => {
  const { EventEmitter } = await import('node:events');
  const makeBlockedSocket = (): net.Socket => {
    const emitter = new EventEmitter();
    const socket = {
      ...emitter,
      on: emitter.on.bind(emitter),
      once: emitter.once.bind(emitter),
      off: emitter.off.bind(emitter),
      emit: emitter.emit.bind(emitter),
      destroyed: false,
      setNoDelay: () => {},
      isPaused: () => true,
      resume: () => {},
      write: () => false,
      destroy: () => { (socket as unknown as { destroyed: boolean }).destroyed = true; },
    } as unknown as net.Socket;
    return socket;
  };
  const relay = await startRelay({
    lookup: publicLookup,
    connectTcp: async () => makeBlockedSocket(),
    limits: { ...LIMITS, pingIntervalMs: 1000, handshakeTimeoutMs: 1000, wsHighWaterBytes: 64 * 1024 },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  await openOk(ws, messages, 1);
  const closed = once(ws, 'close').catch(() => null);

  const frame = Buffer.alloc(LIMITS.maxPayloadBytes, 0x62);
  for (let i = 0; i < 20; i += 1) sendData(ws, 1, frame);
  let message = await messages.next(2000);
  assert.equal(message.isBinary, false);
  const error = JSON.parse(message.data.toString());
  assert.equal(error.type, 'error');
  assert.equal(error.id, 1);
  assert.equal(error.code, 'BACKPRESSURE');
  await delay(30);
  assert.equal(ws.readyState, WebSocket.OPEN, '流级 BACKPRESSURE 不能关闭连接');

  // 连接仍可开新流。
  await openOk(ws, messages, 2);
  sendData(ws, 1, 'late-after-backpressure'); // 已结束的流：忽略
  await openOk(ws, messages, 3);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
  await closed;
  assert.ok(ws.readyState !== WebSocket.OPEN);
});

test('边界：端口 443 的允许子域和多个合法域名均按后缀规则匹配（逐流验证）', async () => {
  const echo = await startEcho();
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port) });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  let id = 0;
  for (const host of ['weixin.qq.com', 'a.b.qq.com', 'qq.com']) {
    id += 1;
    await openOk(ws, messages, id, host, 443);
    sendData(ws, id, host);
    assert.equal((await expectData(messages, id)).toString(), host);
    sendControl(ws, { type: 'fin', id });
  }
  ws.terminate();
});

test('目标 EOF → fin(id)（不关 WS）；目标 RST → error(id, TARGET_ERROR)，其他流继续', async () => {
  const targetServer = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (text === 'close') { socket.end(); return; }
      if (text === 'reset') { socket.resetAndDestroy(); return; }
      socket.write(chunk);
    });
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  });
  const targetPort = (targetServer.address() as AddressInfo).port;
  const relay = await startRelay({
    lookup: publicLookup,
    connectTcp: async () => net.connect({ host: '127.0.0.1', port: targetPort }),
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  await openOk(ws, messages, 1);
  sendData(ws, 1, 'close');
  await expectFin(messages, 1);
  assert.equal(ws.readyState, WebSocket.OPEN);

  await openOk(ws, messages, 2);
  sendData(ws, 2, 'reset');
  const resetFrame = await expectJson(messages);
  assert.equal(resetFrame.type, 'error');
  assert.equal(resetFrame.id, 2);
  assert.equal(resetFrame.code, 'TARGET_ERROR');
  assert.equal(ws.readyState, WebSocket.OPEN);

  await openOk(ws, messages, 3);
  sendData(ws, 3, 'echo');
  assert.equal((await expectData(messages, 3)).toString(), 'echo');
  ws.terminate();
});

test('未知 / 已结束 streamId 的二进制与 fin 帧被忽略，不关闭连接', async () => {
  const echo = await startEcho();
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port) });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);

  sendData(ws, 999, 'ghost');
  sendControl(ws, { type: 'fin', id: 999 });
  await openOk(ws, messages, 1);
  sendData(ws, 1, 'real');
  assert.equal((await expectData(messages, 1)).toString(), 'real');

  sendControl(ws, { type: 'fin', id: 1 });
  sendData(ws, 1, 'late');
  sendControl(ws, { type: 'fin', id: 1 });
  await openOk(ws, messages, 2);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('消息过大：文本超过 maxPayload 或二进制超过 maxPayload+4 都以 1009 关闭（不发 error 帧）', async () => {
  const relay = await startRelay({
    lookup: publicLookup,
    limits: { ...LIMITS, maxPayloadBytes: 64, handshakeTimeoutMs: 1000, pingIntervalMs: 5000 },
  });

  // 文本 65 字节：在 ws.maxPayload（68）之内，但超过协议文本上限 64 → 手动 close 1009，无 error 帧。
  const textWs = await openAuthorized(relay.wsUrl);
  const textMessages = createMessageQueue(textWs);
  const textClosed = once(textWs, 'close') as Promise<[number, Buffer]>;
  textWs.send('x'.repeat(65));
  const [textCode] = await textClosed;
  assert.equal(textCode, 1009);
  assert.equal(textMessages.closeInfo?.code, 1009);

  // 二进制 4 + 65 字节：超过 maxPayload+4 → 连接直接 1009 关闭。
  const binWs = await openAuthorized(relay.wsUrl);
  const binClosed = once(binWs, 'close') as Promise<[number, Buffer]>;
  binWs.send(Buffer.alloc(4 + 65, 0x61));
  const [binCode] = await binClosed;
  assert.equal(binCode, 1009);
});

test('每 IP 并发上限：同一 XFF 客户端第二条连接返回 429，其他 IP 不受影响，断开后释放', async () => {
  const relay = await startRelay({
    config: makeConfig({ maxConnsPerIp: 1, connectRatePerMinute: 0, trustProxyHops: 1 }),
  });
  const headersA = { ...bearerHeaders(), 'X-Forwarded-For': '198.51.100.10' };
  const ws1 = await openAuthorized(relay.wsUrl, { 'X-Forwarded-For': '198.51.100.10' });
  assert.equal(await wsHandshakeStatus(relay.wsUrl, headersA), 429);
  const ws2 = await openAuthorized(relay.wsUrl, { 'X-Forwarded-For': '198.51.100.11' });
  ws2.terminate();
  ws1.terminate();
  await delay(120);
  const ws3 = await openAuthorized(relay.wsUrl, { 'X-Forwarded-For': '198.51.100.10' });
  ws3.terminate();
});

test('每 IP 速率限制：超过每分钟尝试上限返回 429', async () => {
  const relay = await startRelay({
    config: makeConfig({ maxConnsPerIp: 0, connectRatePerMinute: 2, trustProxyHops: 0 }),
  });
  const ws1 = await openAuthorized(relay.wsUrl);
  ws1.terminate();
  await delay(30);
  const ws2 = await openAuthorized(relay.wsUrl);
  ws2.terminate();
  await delay(30);
  assert.equal(await wsHandshakeStatus(relay.wsUrl, bearerHeaders()), 429);
});

async function startConnectProxy(echoPort: number) {
  const requests: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const head = buffer.subarray(0, headerEnd).toString('latin1');
      const rest = buffer.subarray(headerEnd + 4);
      requests.push(head);
      client.off('data', onData);
      const upstream = net.connect({ host: '127.0.0.1', port: echoPort });
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.on('error', () => client.destroy());
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) upstream.write(rest);
        upstream.pipe(client);
        client.pipe(upstream);
      });
    };
    client.on('data', onData);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port, requests };
}

test('出口代理：X-Relay-Session 与 open 帧 sessionId 经 CONNECT 代理连接并带 Basic 认证，不调用直连', async () => {
  const echo = await startEcho();
  const proxy = await startConnectProxy(echo.port);
  let directCalls = 0;
  const relay = await startRelay({
    config: makeConfig({ egressProxies: ['http://user:pass@127.0.0.1:' + proxy.port], egressProxyHosts: null }),
    lookup: publicLookup,
    connectTcp: async () => {
      directCalls += 1;
      throw new Error('配置了出口代理时不应直连');
    },
  });

  const ws = await openAuthorized(relay.wsUrl, { 'X-Relay-Session': 'sess-alpha' });
  const messages = createMessageQueue(ws);
  await openOk(ws, messages, 1);
  sendData(ws, 1, 'through-proxy');
  assert.equal((await expectData(messages, 1)).toString(), 'through-proxy');
  assert.equal(directCalls, 0);
  assert.equal(proxy.requests.length, 1);
  assert.match(proxy.requests[0], /^CONNECT 93\.184\.216\.34:443 HTTP\/1\.1/);
  assert.match(proxy.requests[0], /Proxy-Authorization: Basic /);
  assert.match(relay.metrics.render(), /relay_egress_proxy_connections_total\{result="ok"\} 1/);
  ws.terminate();

  // 无 header 时，open 帧的可选 sessionId（Koyeb 扩展）同样生效。
  const ws2 = await openAuthorized(relay.wsUrl);
  const messages2 = createMessageQueue(ws2);
  sendControl(ws2, { type: 'open', id: 1, host: 'www.qq.com', port: 443, sessionId: 'sess-beta' });
  const opened = await expectJson(messages2);
  assert.equal(opened.type, 'opened');
  sendData(ws2, 1, 'frame-session');
  assert.equal((await expectData(messages2, 1)).toString(), 'frame-session');
  assert.equal(proxy.requests.length, 2);
  assert.equal(directCalls, 0);
  ws2.terminate();
});


test('全局活动流配额：超过 RELAY_MAX_STREAMS 的 open 返回流级 STREAM_LIMIT，释放后可重试', async () => {
  const echo = await startEcho();
  const relay = await startRelay({
    config: makeConfig({ maxStreams: 1, maxStreamsPerIp: 0 }),
    lookup: publicLookup,
    connectTcp: echoConnector(echo.port),
  });
  const ws1 = await openAuthorized(relay.wsUrl);
  const messages1 = createMessageQueue(ws1);
  await openOk(ws1, messages1, 1);

  const ws2 = await openAuthorized(relay.wsUrl);
  const messages2 = createMessageQueue(ws2);
  const rejected = await openError(ws2, messages2, 1, 'www.qq.com', 443, 'STREAM_LIMIT');
  assert.match(String(rejected.message), /Server-wide/);
  assert.equal(ws2.readyState, WebSocket.OPEN, '全局流配额拒绝是流级错误，连接保留');

  // 流 1 释放后，另一条连接上的同 id 重试成功。
  sendControl(ws1, { type: 'fin', id: 1 });
  await openWhenCapacity(ws2, messages2, 1);
  sendData(ws2, 1, 'after-release');
  assert.equal((await expectData(messages2, 1)).toString(), 'after-release');
  ws1.terminate();
  ws2.terminate();
});

test('每 IP 活动流配额：同 IP 跨连接也受限，其他 IP 不受影响', async () => {
  const echo = await startEcho();
  const relay = await startRelay({
    config: makeConfig({ maxStreams: 0, maxStreamsPerIp: 1, trustProxyHops: 1 }),
    lookup: publicLookup,
    connectTcp: echoConnector(echo.port),
  });
  const ipA = '198.51.100.10';
  const ipB = '198.51.100.11';
  const wsA1 = await openAuthorized(relay.wsUrl, { 'X-Forwarded-For': ipA });
  const messagesA1 = createMessageQueue(wsA1);
  await openOk(wsA1, messagesA1, 1);

  const wsA2 = await openAuthorized(relay.wsUrl, { 'X-Forwarded-For': ipA });
  const messagesA2 = createMessageQueue(wsA2);
  const rejected = await openError(wsA2, messagesA2, 1, 'www.qq.com', 443, 'STREAM_LIMIT');
  assert.match(String(rejected.message), /Per-IP/);
  assert.equal(wsA2.readyState, WebSocket.OPEN);

  // 不同客户端 IP 不受影响。
  const wsB = await openAuthorized(relay.wsUrl, { 'X-Forwarded-For': ipB });
  const messagesB = createMessageQueue(wsB);
  await openOk(wsB, messagesB, 1);
  assert.equal(wsB.readyState, WebSocket.OPEN);

  // A 的流释放后，A 的第二条连接可以重新 open。
  sendControl(wsA1, { type: 'fin', id: 1 });
  await openWhenCapacity(wsA2, messagesA2, 1);
  wsA1.terminate();
  wsA2.terminate();
  wsB.terminate();
});

test('sessionId 校验：open 帧含非法 sessionId → 连接级 INVALID_MESSAGE / 1002', async () => {
  const relay = await startRelay();
  const { error, closeCode } = await connectExpectError(relay, {
    type: 'open',
    id: 1,
    host: 'www.qq.com',
    port: 443,
    sessionId: 'has space',
  });
  assert.equal(error.code, 'INVALID_MESSAGE');
  assert.equal(error.id, undefined);
  assert.equal(closeCode, 1002);
});
