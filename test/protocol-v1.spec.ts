import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { DEFAULT_ALLOWED_PORTS, DEFAULT_COLAMS, DEFAULT_MAX_CONNS, LIMITS } from '../src/config.js';
import { COLAMS_HEADER, isColamsExemptPath } from '../src/colams-gate.js';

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
    expect(DEFAULT_MAX_CONNS).toBe(contract.defaultMaxConns);
    expect([...DEFAULT_ALLOWED_PORTS.split(',').map(Number)]).toEqual(contract.defaultAllowedPorts);
  });

  it('matches exempt paths', () => {
    for (const path of contract.exemptPaths) {
      expect(isColamsExemptPath(path), path).toBe(true);
    }
    for (const prefix of contract.exemptPathPrefixes) {
      expect(isColamsExemptPath(`${prefix}index`), prefix).toBe(true);
    }
    expect(isColamsExemptPath('/tunnel')).toBe(false);
  });
});
