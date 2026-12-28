import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { DEFAULT_ALLOWED_PORTS, DEFAULT_COLAMS, DEFAULT_MAX_CONNS, LIMITS } from '../src/config.js';
import { COLAMS_HEADER, isColamsExemptPath } from '../src/security/colams-gate.js';
import {
  CLOSE_HANDSHAKE_FALLBACK_MS,
  ERROR_CLOSE_CODES,
  FIRST_ADDRESS_BUDGET_RATIO,
  MAX_SESSION_ID_LENGTH,
  SESSION_HEADER,
  SHUTDOWN_CLOSE_CODE,
} from '../src/tunnel/tunnel-hub.js';

const contract = JSON.parse(
  readFileSync(new URL('../protocol-v1.json', import.meta.url), 'utf8'),
) as Record<string, any>;

describe('protocol v1 contract', () => {
  it('matches machine-readable constants', () => {
    expect(COLAMS_HEADER.toLowerCase()).toBe(contract.colamsHeader);
    expect(DEFAULT_COLAMS).toBe(contract.defaultColams);
    expect(LIMITS.maxPayloadBytes).toBe(contract.maxPayloadBytes);
    expect(LIMITS.wsHighWaterBytes).toBe(contract.wsHighWaterBytes);
    expect(LIMITS.wsLowWaterBytes).toBe(contract.wsLowWaterBytes);
    expect(LIMITS.clientQueueLimitBytes).toBe(contract.clientQueueLimitBytes);
    expect(LIMITS.handshakeTimeoutMs).toBe(contract.handshakeTimeoutMs);
    expect(LIMITS.connectTimeoutMs).toBe(contract.connectTimeoutMs);
    expect(LIMITS.pingIntervalMs).toBe(contract.pingIntervalMs);
    expect(LIMITS.maxAddressesPerHost).toBe(contract.maxAddressesPerHost);
    expect(LIMITS.poolPingIntervalMs).toBe(contract.poolPingIntervalMs);
    expect(LIMITS.awaitingMaxLifetimeMs).toBe(contract.awaitingMaxLifetimeMs);
    expect(DEFAULT_MAX_CONNS).toBe(contract.defaultMaxConns);
    expect([...DEFAULT_ALLOWED_PORTS.split(',').map(Number)]).toEqual(contract.defaultAllowedPorts);
    expect(contract.path).toBe('/tunnel');
    expect(contract.perMessageDeflate).toBe(false);
    expect(contract.shutdownCloseCode).toBe(SHUTDOWN_CLOSE_CODE);
    expect(contract.closeHandshakeFallbackMs).toBe(CLOSE_HANDSHAKE_FALLBACK_MS);
    expect(contract.firstAddressBudgetRatio).toBe(FIRST_ADDRESS_BUDGET_RATIO);
    expect(contract.sessionHeader).toBe(SESSION_HEADER);
    expect(contract.maxSessionIdLength).toBe(MAX_SESSION_ID_LENGTH);
    // errorCodes 是代码中唯一的错误码→close code 映射，必须与机器可读契约逐项一致。
    expect(contract.errorCodes).toEqual(ERROR_CLOSE_CODES);
    // 客户端仓库使用的常量仍保留在契约里，避免清理时误删。
    expect(contract.defaultClientToken).toBe('koyeb-proxy-relay');
    expect(contract.clientSharedBudgetMs).toBe(20_000);
    expect(contract.clientConnectedBudgetMs).toBe(20_000);
  });

  it('matches exempt paths', () => {
    for (const path of contract.exemptPaths) {
      expect(isColamsExemptPath(path), path).toBe(true);
    }
    for (const prefix of contract.exemptPathPrefixes) {
      expect(isColamsExemptPath(`${prefix}index`), prefix).toBe(true);
    }
    expect(isColamsExemptPath('/tunnel')).toBe(false);
    expect(isColamsExemptPath('/debug/egress')).toBe(false);
  });
});
