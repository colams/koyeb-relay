import * as crypto from 'node:crypto';
import * as net from 'node:net';

import { isHostAllowed } from '../security/host-policy.js';

export function shouldUseEgressProxy(
  host: string,
  proxies: readonly string[],
  proxyHosts: readonly string[] | null,
): boolean {
  if (proxies.length === 0) return false;
  return proxyHosts === null || isHostAllowed(host, proxyHosts);
}

/**
 * 会话粘性选择：以 sessionId 做 rendezvous hashing；没有 sessionId 时固定用第一个代理。
 * proxies 非空。
 */
export function selectEgressProxy(proxies: readonly string[], sessionId: string | null | undefined): string {
  if (proxies.length === 1 || !sessionId) return proxies[0];
  let bestIndex = 0;
  let bestScore = '';
  for (let i = 0; i < proxies.length; i += 1) {
    const score = crypto.createHash('sha256').update(`${i}:${sessionId}`).digest('hex');
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  return proxies[bestIndex];
}

function timeoutError(): Error & { code: string } {
  return Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
}

/**
 * 通过 HTTP CONNECT 代理连接已校验的 IP:port。
 * 代理 URL 支持 http://[user:pass@]host:port；只连代理，不在本地泄露目标域名。
 */
export function connectViaHttpProxy(
  proxyUrl: string,
  address: string,
  port: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(proxyUrl);
    } catch {
      reject(Object.assign(new Error('invalid egress proxy URL'), { code: 'EINVAL' }));
      return;
    }
    if (url.protocol !== 'http:' || !url.hostname) {
      reject(Object.assign(new Error('unsupported egress proxy'), { code: 'EINVAL' }));
      return;
    }
    const proxyPort = url.port ? Number(url.port) : 80;
    const socket = net.connect({ host: url.hostname, port: proxyPort, allowHalfOpen: false });
    let settled = false;
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(timeoutError()), Math.max(1, timeoutMs));
    timer.unref?.();

    function finish(err?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (err) {
        socket.destroy();
        reject(err);
        return;
      }
      socket.setNoDelay(true);
      if (buffer.length > 0) socket.unshift(buffer);
      resolve(socket);
    }
    function onError(err: Error): void { finish(err); }
    function onClose(): void { finish(Object.assign(new Error('egress proxy closed'), { code: 'ECONNRESET' })); }
    function onData(chunk: Buffer): void {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buffer.length > 16 * 1024) finish(Object.assign(new Error('egress proxy response too large'), { code: 'EPROTO' }));
        return;
      }
      const head = buffer.subarray(0, headerEnd).toString('latin1');
      buffer = buffer.subarray(headerEnd + 4);
      const statusLine = head.split('\r\n')[0] ?? '';
      const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
      if (!match || match[1] !== '200') {
        finish(Object.assign(new Error('egress proxy CONNECT failed'), { code: 'EPROXYCONNECT' }));
        return;
      }
      finish();
    }
    socket.once('connect', () => {
      if (settled) return;
      const authority = net.isIPv6(address) ? `[${address}]:${port}` : `${address}:${port}`;
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
      if (url.username !== '' || url.password !== '') {
        let credentials: string;
        try {
          credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
        } catch {
          credentials = `${url.username}:${url.password}`;
        }
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(credentials).toString('base64')}`);
      }
      lines.push('', '');
      socket.write(lines.join('\r\n'));
    });
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}
