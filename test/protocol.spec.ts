import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ALLOWED_PORTS,
  DEFAULT_COLAMS,
  DEFAULT_MAX_CONNS,
  DEFAULT_MAX_STREAMS,
  DEFAULT_MAX_STREAMS_PER_IP,
  LIMITS,
} from '../src/config.js';
import { COLAMS_HEADER, isColamsExemptPath } from '../src/security/colams-gate.js';
import {
  CLOSE_HANDSHAKE_FALLBACK_MS,
  CONNECTION_ERROR_CLOSE_CODES,
  FIRST_ADDRESS_BUDGET_RATIO,
  MAX_SESSION_ID_LENGTH,
  MESSAGE_TOO_BIG_CLOSE_CODE,
  SESSION_HEADER,
  SHUTDOWN_CLOSE_CODE,
  STREAM_ERROR_CODES,
} from '../src/tunnel/tunnel-hub.js';
import {
  MAX_STREAM_ID,
  STREAM_HEADER_BYTES,
  decodeDataFrame,
  encodeDataFrame,
  isValidStreamId,
} from '../src/tunnel/frames.js';

const contract = JSON.parse(
  readFileSync(new URL('../protocol.json', import.meta.url), 'utf8'),
) as Record<string, any>;

describe('统一多路复用协议契约（Node / Koyeb 服务端）', () => {
  it('protocol.json 与实现常量一致，不再保留 v1 版本字段', () => {
    expect(contract.version).toBeUndefined();
    expect(contract.name).toBe('relay-unified-tunnel');
    expect(contract.path).toBe('/tunnel');
    expect(COLAMS_HEADER.toLowerCase()).toBe(contract.colamsHeader);
    expect(DEFAULT_COLAMS).toBe(contract.defaultColams);
    expect(contract.perMessageDeflate).toBe(false);
    expect(STREAM_HEADER_BYTES).toBe(contract.headerBytes);
    expect(contract.streamIdMin).toBe(1);
    expect(MAX_STREAM_ID).toBe(contract.streamIdMax);
    expect(LIMITS.maxPayloadBytes).toBe(contract.maxPayloadBytes);
    expect(contract.maxMessageBytes).toBe(contract.maxPayloadBytes + contract.headerBytes);
    expect(LIMITS.maxStreamsPerConnection).toBe(contract.maxStreamsPerConnection);
    expect(LIMITS.handshakeTimeoutMs).toBe(contract.handshakeTimeoutMs);
    expect(LIMITS.connectTimeoutMs).toBe(contract.connectTimeoutMs);
    expect(LIMITS.pingIntervalMs).toBe(contract.pingIntervalMs);
    expect(LIMITS.wsHighWaterBytes).toBe(contract.wsHighWaterBytes);
    expect(LIMITS.wsSendHighWaterBytes).toBe(contract.wsSendHighWaterBytes);
    expect(LIMITS.wsSendLowWaterBytes).toBe(contract.wsSendLowWaterBytes);
    expect(LIMITS.maxAddressesPerHost).toBe(contract.maxAddressesPerHost);
    expect([...DEFAULT_ALLOWED_PORTS.split(',').map(Number)]).toEqual(contract.defaultAllowedPorts);
    expect(DEFAULT_MAX_CONNS).toBe(contract.defaultMaxConns);
    expect(DEFAULT_MAX_STREAMS).toBe(contract.defaultMaxStreams);
    expect(DEFAULT_MAX_STREAMS_PER_IP).toBe(contract.defaultMaxStreamsPerIp);
    expect(contract.firstAddressBudgetRatio).toBe(FIRST_ADDRESS_BUDGET_RATIO);
    expect(contract.shutdownCloseCode).toBe(SHUTDOWN_CLOSE_CODE);
    expect(contract.closeHandshakeFallbackMs).toBe(CLOSE_HANDSHAKE_FALLBACK_MS);
    expect(contract.messageTooBigCloseCode).toBe(MESSAGE_TOO_BIG_CLOSE_CODE);
    expect(contract.sessionHeader).toBe(SESSION_HEADER);
    expect(contract.maxSessionIdLength).toBe(MAX_SESSION_ID_LENGTH);
    expect(contract.streamErrorCodes).toEqual([...STREAM_ERROR_CODES]);
    expect(contract.connectionErrorCloseCodes).toEqual(CONNECTION_ERROR_CLOSE_CODES);
  });

  it('matches exempt paths', () => {
    for (const path of contract.exemptPaths) {
      expect(isColamsExemptPath(path), path).toBe(true);
    }
    for (const prefix of contract.exemptPathPrefixes) {
      expect(isColamsExemptPath(prefix + 'index'), prefix).toBe(true);
    }
    expect(isColamsExemptPath('/tunnel')).toBe(false);
    expect(isColamsExemptPath('/debug/egress')).toBe(false);
  });
});

describe('统一协议帧编解码', () => {
  it('streamId 必须是 1..4294967295 的整数', () => {
    expect(isValidStreamId(1)).toBe(true);
    expect(isValidStreamId(MAX_STREAM_ID)).toBe(true);
    expect(isValidStreamId(0)).toBe(false);
    expect(isValidStreamId(-1)).toBe(false);
    expect(isValidStreamId(1.5)).toBe(false);
    expect(isValidStreamId('1')).toBe(false);
    expect(isValidStreamId(MAX_STREAM_ID + 1)).toBe(false);
  });

  it('encode/decode 二进制数据帧：4 字节大端 streamId + payload', () => {
    const payload = Buffer.from('hello raw tcp');
    const frame = encodeDataFrame(0x01020304, payload);
    expect(frame.byteLength).toBe(STREAM_HEADER_BYTES + payload.byteLength);
    expect([...frame.subarray(0, 4)]).toEqual([1, 2, 3, 4]);
    const decoded = decodeDataFrame(frame);
    expect(decoded?.streamId).toBe(0x01020304);
    expect(decoded?.payload.toString()).toBe('hello raw tcp');
    // 空 payload 也是合法数据帧。
    const empty = decodeDataFrame(encodeDataFrame(7, Buffer.alloc(0)));
    expect(empty?.streamId).toBe(7);
    expect(empty?.payload.byteLength).toBe(0);
  });

  it('decode 边界：不足 4 字节返回 null；streamId=0 抛错；encode 拒绝非法 id', () => {
    expect(decodeDataFrame(Buffer.alloc(0))).toBeNull();
    expect(decodeDataFrame(Buffer.from([0, 0, 0]))).toBeNull();
    expect(() => decodeDataFrame(Buffer.from([0, 0, 0, 0, 1]))).toThrow(/invalid stream id/);
    expect(() => encodeDataFrame(0, Buffer.from('x'))).toThrow(/invalid stream id/);
    expect(() => encodeDataFrame(MAX_STREAM_ID + 1, Buffer.from('x'))).toThrow(/invalid stream id/);
  });
});
