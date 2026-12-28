#!/usr/bin/env node
// 校验三个仓库根目录的 protocol.json 与 security-vectors.json 逐字节一致。
// 用法：npm run contract:check            （默认查找 ../cloudflare-relay 与 ../relay-desktop）
//       node scripts/check-relay-contract.mjs <repo1> <repo2> <repo3>
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const args = process.argv.slice(2);
const roots = args.length > 0
  ? args.map((item) => resolve(item))
  : [repoRoot, resolve(repoRoot, '../cloudflare-relay'), resolve(repoRoot, '../relay-desktop')];
const files = ['protocol.json', 'security-vectors.json'];
let failed = false;

for (const file of files) {
  const seen = [];
  for (const root of roots) {
    const full = resolve(root, file);
    if (!existsSync(full)) {
      console.error('MISSING ' + file + ' @ ' + root);
      seen.push({ root, hash: null });
      failed = true;
      continue;
    }
    const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
    seen.push({ root, hash });
    console.log(file.padEnd(22) + ' ' + hash + '  ' + root);
  }
  const unique = new Set(seen.map((item) => item.hash));
  if (unique.size !== 1 || unique.has(null)) {
    console.error('FAIL: ' + file + ' 在各仓库不一致');
    failed = true;
  } else {
    console.log('OK: ' + file + ' 在所有仓库逐字节一致');
  }
}
process.exit(failed ? 1 : 0);
