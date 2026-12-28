import { test } from 'vitest';
import assert from 'node:assert/strict';

import { ConnectionLimiter, normalizeIp, resolveClientIp } from '../src/gateway/connection-limits.js';

test('normalizeIp: 规范化 IPv4-mapped / zone 并拒绝非法值', () => {
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('fe80::1%eth0'), 'fe80::1');
  assert.equal(normalizeIp(' 203.0.113.5 '), '203.0.113.5');
  assert.equal(normalizeIp('not-an-ip'), null);
  assert.equal(normalizeIp(undefined), null);
});

test('resolveClientIp: trustProxyHops 只取边缘代理追加的 IP，忽略伪造前缀', () => {
  assert.equal(resolveClientIp('10.0.0.1', '198.51.100.7, 203.0.113.9', 1), '203.0.113.9');
  assert.equal(resolveClientIp('10.0.0.1', '198.51.100.7, 203.0.113.9', 2), '198.51.100.7');
  assert.equal(resolveClientIp('10.0.0.1', 'top-secret-spoof, 203.0.113.9', 1), '203.0.113.9');
});

test('resolveClientIp: 0 跳时忽略 XFF，回退 socket 地址', () => {
  assert.equal(resolveClientIp('::ffff:127.0.0.1', '203.0.113.9', 0), '127.0.0.1');
  assert.equal(resolveClientIp('198.51.100.2', undefined, 1), '198.51.100.2');
  assert.equal(resolveClientIp('198.51.100.2', 'not-ip', 1), '198.51.100.2');
});

test('ConnectionLimiter: 每 IP 并发上限与可重复 release', () => {
  const limiter = new ConnectionLimiter({ maxConnsPerIp: 1, ratePerMinute: 0 });
  const first = limiter.tryAcquire('203.0.113.1');
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const second = limiter.tryAcquire('203.0.113.1');
  assert.deepEqual(second, { ok: false, reason: 'max_connections_per_ip' });
  assert.equal(limiter.tryAcquire('203.0.113.2').ok, true);
  first.release();
  first.release();
  assert.equal(limiter.tryAcquire('203.0.113.1').ok, true);
});

test('ConnectionLimiter: 每分钟建连速率窗口与跨窗口恢复', () => {
  let now = 1_000_000;
  const limiter = new ConnectionLimiter({ maxConnsPerIp: 0, ratePerMinute: 2, now: () => now });
  for (let i = 0; i < 2; i += 1) {
    const acquired = limiter.tryAcquire('203.0.113.1');
    assert.equal(acquired.ok, true);
    if (acquired.ok) acquired.release();
  }
  assert.deepEqual(limiter.tryAcquire('203.0.113.1'), { ok: false, reason: 'rate_limited' });
  assert.equal(limiter.tryAcquire('203.0.113.2').ok, true);
  now += 60_000;
  const next = limiter.tryAcquire('203.0.113.1');
  assert.equal(next.ok, true);
  if (next.ok) next.release();
});

test('ConnectionLimiter: 大量不同 IP 的速率窗口会被过期清理，不依赖是否触发限流', () => {
  let now = 10_000_000;
  const limiter = new ConnectionLimiter({ maxConnsPerIp: 0, ratePerMinute: 100, now: () => now });
  for (let i = 0; i < 6000; i += 1) {
    const acquired = limiter.tryAcquire('198.51.' + Math.floor(i / 250) + '.' + (i % 250 + 1));
    assert.equal(acquired.ok, true);
    if (acquired.ok) acquired.release();
  }
  assert.equal(limiter.trackedRateWindows, 6000);
  now += 60_000 + 10_000;
  const after = limiter.tryAcquire('203.0.113.250');
  assert.equal(after.ok, true);
  if (after.ok) after.release();
  // 旧窗口全部过期并被一次扫描清掉，只剩本次新窗口。
  assert.equal(limiter.trackedRateWindows, 1);
});

test('ConnectionLimiter: 速率窗口 Map 有硬上限，海量不同 IP 不会无限增长', () => {
  const now = 20_000_000;
  const limiter = new ConnectionLimiter({ maxConnsPerIp: 0, ratePerMinute: 1000, now: () => now });
  for (let i = 0; i < 51_000; i += 1) {
    const octet = Math.floor(i / 250) % 250;
    const acquired = limiter.tryAcquire('10.' + octet + '.' + Math.floor(i / 65536) + '.' + (i % 250 + 1));
    assert.equal(acquired.ok, true);
    if (acquired.ok) acquired.release();
  }
  assert.ok(limiter.trackedRateWindows <= 50_000, '窗口条目应受硬上限约束');
  assert.ok(limiter.trackedRateWindows > 0);
});
