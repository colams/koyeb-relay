import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';

import { connectViaHttpProxy, selectEgressProxy, shouldUseEgressProxy } from '../src/gateway/egress-proxy.js';

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test('selectEgressProxy: 同一 sessionId 固定同一代理，无 sessionId 用第一个', () => {
  const proxies = ['http://proxy-a.example.com:3128', 'http://proxy-b.example.com:3128', 'http://proxy-c.example.com:3128'];
  assert.equal(selectEgressProxy(proxies, null), proxies[0]);
  assert.equal(selectEgressProxy(proxies, undefined), proxies[0]);
  for (const session of ['sess-1', 'sess-2', 'sess-3']) {
    assert.equal(selectEgressProxy(proxies, session), selectEgressProxy(proxies, session));
  }
  const hits = new Set<string>();
  for (let i = 0; i < 32; i += 1) hits.add(selectEgressProxy(proxies, `session-${i}`));
  assert.ok(hits.size > 1, '多个会话应分布到多个代理');
  assert.equal(selectEgressProxy(['http://only.example.com:3128'], 'x'), 'http://only.example.com:3128');
});

test('shouldUseEgressProxy: 无代理/域名白名单过滤', () => {
  assert.equal(shouldUseEgressProxy('www.qq.com', [], null), false);
  assert.equal(shouldUseEgressProxy('www.qq.com', ['http://proxy:3128'], null), true);
  assert.equal(shouldUseEgressProxy('www.qq.com', ['http://proxy:3128'], ['qq.com']), true);
  assert.equal(shouldUseEgressProxy('example.com', ['http://proxy:3128'], ['qq.com']), false);
});

async function startConnectProxy(echoPort: number, status = 200) {
  const requests: string[] = [];
  const server = net.createServer((client) => {
    let buffer = Buffer.alloc(0);
    client.on('error', () => {});
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const head = buffer.subarray(0, headerEnd).toString('latin1');
      const rest = buffer.subarray(headerEnd + 4);
      requests.push(head);
      client.off('data', onData);
      if (status !== 200) {
        client.end(`HTTP/1.1 ${status} Forbidden\r\n\r\n`);
        return;
      }
      const upstream = net.connect({ host: '127.0.0.1', port: echoPort });
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) upstream.write(rest);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on('error', () => client.destroy());
    };
    client.on('data', onData);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port: (server.address() as AddressInfo).port, requests };
}

async function startEcho() {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (chunk) => socket.write(chunk));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port };
}

test('connectViaHttpProxy: 发送 CONNECT + Basic 认证并按目标 IP 连接', async () => {
  const echo = await startEcho();
  const proxy = await startConnectProxy(echo.port);
  const socket = await connectViaHttpProxy(`http://user:p%40ss@127.0.0.1:${proxy.port}`, '93.184.216.34', 443, 2000);
  const echoed = new Promise<string>((resolve) => socket.once('data', (data) => resolve(data.toString())));
  socket.write('hello-proxy');
  assert.equal(await echoed, 'hello-proxy');
  socket.destroy();
  assert.equal(proxy.requests.length, 1);
  assert.match(proxy.requests[0], /^CONNECT 93\.184\.216\.34:443 HTTP\/1\.1/);
  assert.match(proxy.requests[0], new RegExp('Proxy-Authorization: Basic ' + Buffer.from('user:p@ss').toString('base64')));
});

test('connectViaHttpProxy: 代理返回非 200 时拒绝且不泄露详情', async () => {
  const echo = await startEcho();
  const proxy = await startConnectProxy(echo.port, 403);
  await assert.rejects(
    connectViaHttpProxy(`http://127.0.0.1:${proxy.port}`, '93.184.216.34', 443, 2000),
    (err: NodeJS.ErrnoException) => err.code === 'EPROXYCONNECT' && !err.message.includes('127.0.0.1'),
  );
});
