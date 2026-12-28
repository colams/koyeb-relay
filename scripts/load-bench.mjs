#!/usr/bin/env node
// 本地离线压测：直接驱动 dist 中的 TunnelHub，目标 TCP 用本地 echo server（不访问外网）。
// 用法：npm run build && node scripts/load-bench.mjs [connections=4] [streamsPerConnection=28] [bytesPerStream=262144]
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { WebSocket } from 'ws';

import { loadConfig } from '../dist/config.js';
import { createTunnelHub } from '../dist/tunnel/tunnel-hub.js';
import { encodeDataFrame, decodeDataFrame } from '../dist/tunnel/frames.js';

function intArg(index, fallback) {
  const raw = process.argv[index];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error('invalid numeric argument: ' + raw);
  return value;
}
const connections = intArg(2, 4);
const streamsPerConnection = intArg(3, 28);
const bytesPerStream = intArg(4, 256 * 1024);
if (streamsPerConnection > 64) throw new Error('streamsPerConnection 不能超过协议上限 64');

const COLAMS = 'load-bench-colams';
const config = loadConfig({
  RELAY_COLAMS: COLAMS,
  RELAY_MAX_CONNS: String(connections + 2),
  RELAY_MAX_CONNS_PER_IP: '0',
  RELAY_CONNECT_RATE_PER_MINUTE: '0',
  RELAY_TRUST_PROXY_HOPS: '0',
  LOG_LEVEL: 'silent',
});

const echoSockets = new Set();
const echoServer = net.createServer((socket) => {
  echoSockets.add(socket);
  socket.on('close', () => echoSockets.delete(socket));
  socket.on('error', () => {});
  socket.pipe(socket);
});
await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
const echoPort = echoServer.address().port;

let streamOpens = 0;
const hub = createTunnelHub({
  config,
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  connectTcp: async () => { streamOpens += 1; return net.connect({ host: '127.0.0.1', port: echoPort }); },
});
const httpServer = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
httpServer.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));
await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
const port = httpServer.address().port;
const wsUrl = 'ws://127.0.0.1:' + port + '/tunnel';

const payloads = new Map();
function makePayload(id) {
  const buf = Buffer.alloc(bytesPerStream);
  for (let i = 0; i < buf.length; i += 1) buf[i] = (i * 31 + id * 17) % 251;
  return buf;
}

let maxFrameBytes = 0;
let maxBufferedAmount = 0;
let totalReceived = 0;
const errors = [];

async function runConnection(index) {
  const ws = new WebSocket(wsUrl, {
    headers: { 'X-Relay-Colams': COLAMS },
    perMessageDeflate: false,
    maxPayload: config && 32772 ? 32772 : 32772,
  });
  await once(ws, 'open');
  const opened = new Set();
  const doneWaiters = new Map();
  const received = new Map();
  const openedWaiters = [];
  ws.on('message', (data, isBinary) => {
    if (!isBinary) {
      const msg = JSON.parse(data.toString('utf8'));
      if (msg.type === 'opened') {
        opened.add(msg.id);
        for (const waiter of openedWaiters.splice(0)) waiter();
      } else if (msg.type === 'error') {
        errors.push({ connection: index, id: msg.id, code: msg.code, message: msg.message });
      }
      return;
    }
    maxFrameBytes = Math.max(maxFrameBytes, data.length);
    let decoded;
    try { decoded = decodeDataFrame(data); } catch (error) { errors.push({ connection: index, error: String(error) }); return; }
    if (!decoded) return;
    const entry = received.get(decoded.streamId);
    if (!entry) return;
    decoded.payload.copy(entry.buffer, entry.offset);
    entry.offset += decoded.payload.length;
    if (entry.offset === bytesPerStream) {
      const resolve = doneWaiters.get(decoded.streamId);
      doneWaiters.delete(decoded.streamId);
      if (resolve) resolve();
    }
  });
  await new Promise((resolve) => {
    let openedCount = 0;
    const check = () => {
      if (opened.size === streamsPerConnection) resolve();
      else openedWaiters.push(check);
    };
    for (let id = 1; id <= streamsPerConnection; id += 1) {
      ws.send(JSON.stringify({ type: 'open', id, host: 'bench.example', port: 443 }));
    }
    openedWaiters.push(check);
    void openedCount;
  });
  for (let id = 1; id <= streamsPerConnection; id += 1) {
    const payload = makePayload(id);
    payloads.set(index + ':' + id, payload);
    received.set(id, { buffer: Buffer.alloc(bytesPerStream), offset: 0 });
  }
  const completions = [];
  for (let id = 1; id <= streamsPerConnection; id += 1) {
    completions.push(new Promise((resolve) => doneWaiters.set(id, resolve)));
  }
  for (let id = 1; id <= streamsPerConnection; id += 1) {
    const payload = payloads.get(index + ':' + id);
    for (let offset = 0; offset < payload.length; offset += 32 * 1024) {
      while (ws.bufferedAmount > 1024 * 1024) {
        maxBufferedAmount = Math.max(maxBufferedAmount, ws.bufferedAmount);
        await new Promise((r) => setTimeout(r, 1));
      }
      ws.send(encodeDataFrame(id, payload.subarray(offset, offset + 32 * 1024)));
    }
  }
  await Promise.all(completions);
  for (let id = 1; id <= streamsPerConnection; id += 1) {
    const entry = received.get(id);
    const expected = payloads.get(index + ':' + id);
    if (entry.offset !== bytesPerStream || !entry.buffer.equals(expected)) {
      errors.push({ connection: index, id, error: 'payload mismatch' });
    }
    totalReceived += entry.offset;
  }
  ws.close(1000, 'bench done');
  await once(ws, 'close');
}

const started = performance.now();
const rssBefore = process.memoryUsage().rss;
await Promise.all(Array.from({ length: connections }, (_, index) => runConnection(index + 1)));
const elapsedMs = performance.now() - started;
// 等所有 WS close 在服务端处理完，便于核对连接/流活跃指标已归零（不计入吞吐耗时）。
await new Promise((resolve) => setTimeout(resolve, 80));
const rssAfter = process.memoryUsage().rss;
const expectedTotal = connections * streamsPerConnection * bytesPerStream;
const payloadMiB = expectedTotal / (1024 * 1024);
const seconds = elapsedMs / 1000;
const result = {
  config: { connections, streamsPerConnection, bytesPerStream, totalStreams: connections * streamsPerConnection },
  elapsedMs: Math.round(elapsedMs),
  payloadMiBEachDirection: Number(payloadMiB.toFixed(2)),
  throughputMiBPerSecondBothDirections: Number(((payloadMiB * 2) / seconds).toFixed(2)),
  receivedAllBytes: totalReceived === expectedTotal,
  streamOpens,
  maxFrameBytes,
  maxWsBufferedAmount: maxBufferedAmount,
  rssBeforeMiB: Number((rssBefore / (1024 * 1024)).toFixed(1)),
  rssAfterMiB: Number((rssAfter / (1024 * 1024)).toFixed(1)),
  rssDeltaMiB: Number(((rssAfter - rssBefore) / (1024 * 1024)).toFixed(1)),
  errors,
  metrics: {
    connectionsActive: /relay_connections_active (\d+)/.exec(hub.metrics.render())?.[1] ?? null,
    streamsActive: /relay_streams_active (\d+)/.exec(hub.metrics.render())?.[1] ?? null,
  },
};
console.log(JSON.stringify(result, null, 2));

// 清理
for (const socket of echoSockets) socket.destroy();
hub.closeConnections();
httpServer.closeAllConnections?.();
await new Promise((resolve) => httpServer.close(() => resolve()));
await new Promise((resolve) => echoServer.close(() => resolve()));
if (errors.length > 0 || totalReceived !== expectedTotal) process.exitCode = 1;
