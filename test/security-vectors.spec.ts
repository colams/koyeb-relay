import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { canonicalizeHost, isHostAllowed } from '../src/security/host-policy.js';
import { isPublicAddress } from '../src/security/ip.js';

interface HostVector { input: unknown; expected: string | null }
interface AllowedVector { host: string; suffixes: string[] | null; expected: boolean }
interface IpVector { address: string; expected: boolean }

const vectors = JSON.parse(
  readFileSync(new URL('../security-vectors.json', import.meta.url), 'utf8'),
) as { canonicalizeHost: HostVector[]; isHostAllowed: AllowedVector[]; isPublicAddress: IpVector[] };

describe('安全契约测试向量（与 cloudflare-relay / relay-desktop 共用同一份 security-vectors.json）', () => {
  it('canonicalizeHost 向量', () => {
    for (const item of vectors.canonicalizeHost) {
      expect(canonicalizeHost(item.input), JSON.stringify(item.input)).toBe(item.expected);
    }
  });

  it('isHostAllowed 后缀白名单向量', () => {
    for (const item of vectors.isHostAllowed) {
      expect(isHostAllowed(item.host, item.suffixes), item.host).toBe(item.expected);
    }
  });

  it('isPublicAddress 公网/私网判定向量', () => {
    for (const item of vectors.isPublicAddress) {
      expect(isPublicAddress(item.address), item.address).toBe(item.expected);
    }
  });
});
