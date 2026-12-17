// The broker's handler, as a classic script a test can run in a vm context.
// daemon/daemon.ts is an ES module: a vm script cannot hold its imports, `import.meta` or top-level `await`.
// The tests that evaluate it supply the imported names through the context, and this removes the one block that
// needs module features: the optional phone verifier island (loaded from phone-verifier/broker.mjs only when a
// phone-web-config.json exists, which these tests never create). The block is cut by its markers, and a daemon
// that lacks them, or has them twice, fails loudly here instead of being evaluated half-cut.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';

const ISLAND_START = '// Optional dependency island:';
const ISLAND_END = "log('Chrome phone approvals unavailable: check configuration and verifier installation'); }\n";

export function daemonScript(file: URL): string {
  const source = fs.readFileSync(file, 'utf8');
  const start = source.indexOf(ISLAND_START), end = source.indexOf(ISLAND_END);
  assert.ok(start >= 0 && source.indexOf(ISLAND_START, start + 1) < 0 && end > start && source.indexOf(ISLAND_END, end + 1) < 0,
    'daemon.ts must contain the optional phone island exactly once, between its comment and its unavailable-log line');
  const cut = source.slice(0, start) + source.slice(end + ISLAND_END.length);
  return stripTypeScriptTypes(cut).replace(/^#!.*\n/, '').replace(/^import .*;\n/gm, '');
}
