// Mutations are confined to a disposable mirror; the real source is never edited. Each one breaks ONE rule of
// KIND-TABLE, KIND-SETTINGS, KIND-SIGNED, KIND-CARD or KIND-GRANT, and the named check in tests/policy/kinds.ts must turn red.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const repo = path.resolve(import.meta.dirname, '../..');
interface Mutation { name: string; file: string; old: string; replacement: string; assertion: string }
const kinds = 'daemon/kinds.ts', grants = 'daemon/grants.ts', policy = 'daemon/policy.ts';
const mutations: Mutation[] = [
  { name: 'TABLE', file: kinds, assertion: 'ASSERT_KIND_TOTAL', old: "'cancella', 'rimuovi'];", replacement: "'cancella'];" },
  { name: 'UNKNOWN', file: kinds, assertion: 'ASSERT_KIND_TOTAL', old: "  return 'custom';\n}", replacement: "  return 'checkout';\n}" },
  { name: 'CART', file: kinds, assertion: 'ASSERT_KIND_K2_CART', old: "const kind = base === 'delete' && cartPage(policy, actingURL) ? 'checkout' : base;", replacement: 'const kind = base;' },
  { name: 'CART_MONEY', file: kinds, assertion: 'ASSERT_KIND_K2_CART', old: "if (!page || patternKinds(policy, url).includes('money')) return false;", replacement: 'if (!page) return false;' },
  { name: 'COMMIT', file: kinds, assertion: 'ASSERT_KIND_K2_COMMIT', old: "return kind === 'checkout' && commitPage(policy, actingURL) ? 'money' : kind;", replacement: 'return kind;' },
  { name: 'NAMES', file: kinds, assertion: 'ASSERT_KIND_STRICTER', old: 'if (phraseIn(facts.name, verb)) kinds.add(verbKind(policy, verb, facts.acting));', replacement: 'void verb;' },
  { name: 'CART_ANYWHERE', file: kinds, assertion: 'ASSERT_KIND_K2_CART', old: 'const CART_PATH = new RegExp(`^(?:/', replacement: 'const CART_PATH = new RegExp(`(?:/' },
  { name: 'CART_TAIL', file: kinds, assertion: 'ASSERT_KIND_K2_CART', old: '(?:\\\\.html?)?/?)?$`);', replacement: '(?:\\\\.html?)?/?)?`);' },
  { name: 'CART_LANGUAGE', file: kinds, assertion: 'ASSERT_KIND_K2_CART', old: "const CART_LANGUAGE = '(?:it|en|de|fr|es|pt|nl|us|uk|gb|ie|ca|au|ch|at|be|se|no|dk|fi|pl|[a-z]{2}[-_][a-z]{2})';", replacement: "const CART_LANGUAGE = '(?:[a-z]{2}(?:[-_][a-z]{2})?)';" },
  { name: 'CART_FOREIGN', file: kinds, assertion: 'ASSERT_KIND_CART_INSIDE_STORE', old: "    if (reasonKind(policy, check.reason) === 'delete') kinds.add('delete');", replacement: '' },
  { name: 'CART_FOREIGN_NAME', file: kinds, assertion: 'ASSERT_KIND_CART_INSIDE_STORE', old: "      if (phraseIn(facts.name, verb) && verbKind(policy, verb) === 'delete') kinds.add('delete');", replacement: '' },
  { name: 'ACCOUNT_NAME', file: kinds, assertion: 'ASSERT_KIND_ACCOUNT_WORDS', old: 'if (facts.name && ACCOUNT_NAMES.test(facts.name) || facts.urls', replacement: 'if (facts.urls' },
  { name: 'ACCOUNT_PATH', file: kinds, assertion: 'ASSERT_KIND_ACCOUNT_WORDS', old: "ACCOUNT_NAMES.test(facts.name) || facts.urls.some(url => ACCOUNT_PATHS.test(parse(url)?.pathname ?? ''))) kinds.add('account');", replacement: "ACCOUNT_NAMES.test(facts.name)) kinds.add('account');" },
  { name: 'ORDER_ADDRESS', file: kinds, assertion: 'ASSERT_KIND_ORDER_ADDRESS', old: "  if (facts.urls.some(url => commitPage(policy, url) && ORDER_PATHS.test(parse(url)?.pathname ?? ''))) kinds.add('money');\n", replacement: '' },
  { name: 'COMMIT_ACTS', file: kinds, assertion: 'ASSERT_KIND_COMMIT_PAGE_ACTS', old: "if (!facts.navigate && (commitPage(policy, facts.acting) || kinds.has('script') && facts.urls.some(url => commitPage(policy, url)))) kinds.add('money');", replacement: '' },
  { name: 'COMMIT_FRAME', file: kinds, assertion: 'ASSERT_KIND_COMMIT_PAGE_ACTS', old: "if (!facts.navigate && (commitPage(policy, facts.acting) ||", replacement: 'if (!facts.navigate && (' },
  { name: 'WALK', file: kinds, assertion: 'ASSERT_KIND_COMMIT_PAGE_ACTS', old: 'if (!facts.navigate && (commitPage(policy, facts.acting)', replacement: 'if ((commitPage(policy, facts.acting)' },
  { name: 'SCRIPT_CHECKOUT_PAGE', file: kinds, assertion: 'ASSERT_KIND_SCRIPT_PROTECTED', old: "(commitPage(policy, facts.acting) || kinds.has('script') && facts.urls.some(url => commitPage(policy, url)))", replacement: 'commitPage(policy, undefined)' },
  { name: 'NEW_LOGIN', file: kinds, assertion: 'ASSERT_KIND_COMMIT_PAGE_ACTS', old: "'create and save a new 1Password login': 'account',", replacement: "'create and save a new 1Password login': 'signin'," },
  { name: 'ADDRESSES', file: kinds, assertion: 'ASSERT_KIND_SCRIPT_PROTECTED', old: 'for (const url of facts.urls) for (const kind of patternKinds(policy, url)) kinds.add(kind);', replacement: '' },
  { name: 'SWITCH_ONLY', file: kinds, assertion: 'ASSERT_KIND_ALWAYS_ASK', old: '  if (!isSwitchable(kind)) return undefined;\n', replacement: '' },
  { name: 'EVERY', file: kinds, assertion: 'ASSERT_KIND_EVERY_SITE', old: '    if (by === undefined) return decision;', replacement: '    if (by === undefined) continue;' },
  { name: 'SITE_ENTRY', file: kinds, assertion: 'ASSERT_KIND_MODES', old: 'return origin !== undefined && entry?.sites?.includes(origin) ? origin : undefined;', replacement: 'return entry?.sites?.length ? origin : undefined;' },
  { name: 'HOST_FLOOR', file: kinds, assertion: 'ASSERT_KIND_FLOORS', old: '  if (origins.some(origin => protections(policy).hosts.some(host => rx(host)?.test(hostOf(origin))))) return decision;\n', replacement: '' },
  { name: 'SHAPE', file: kinds, assertion: 'ASSERT_KIND_FLOORS', old: 'Object.entries(value).every(([kind, entry]) => isSwitchable(kind) && isRecord(entry)', replacement: 'Object.entries(value).every(([, entry]) => isRecord(entry)' },
  { name: 'KIND_SITE', file: kinds, assertion: 'ASSERT_KIND_FLOORS', old: "\n    && !ownPatterns(policy).some(pattern => rx(pattern)?.test(site + '/'));", replacement: ';' },
  { name: 'OVERLAY_FLOOR', file: policy, assertion: 'ASSERT_KIND_FLOORS', old: "    if ((entry?.sites ?? []).some(site => !kindSite({ ...policy, off: !!off, sources }, site))) throw new Error('policy.kinds: a site on a refused host or a protected address cannot be allowed');", replacement: '' },
  { name: 'WRITE_FLOOR', file: policy, assertion: 'ASSERT_KIND_SIGNED_TEXT', old: "    if ((entry?.sites ?? []).some(site => !kindSite(current, site))) throw new Error('policy.kinds: a site on a refused host or a protected address cannot be allowed');", replacement: '' },
  { name: 'LOOSEN_SITE', file: kinds, assertion: 'ASSERT_KIND_SIGNED_TEXT', old: "\n    || (then[kind]?.sites ?? []).some(site => !(now[kind]?.sites ?? []).includes(site)));", replacement: ');' },
  { name: 'LOOSEN_MODE', file: kinds, assertion: 'ASSERT_KIND_SIGNED_TEXT', old: "then[kind]?.mode === 'allow' && now[kind]?.mode !== 'allow'", replacement: 'false' },
  { name: 'CANONICAL', file: kinds, assertion: 'ASSERT_KIND_SIGNED_TEXT', old: "  return lines.sort().join('\\n');", replacement: "  return lines.join('\\n');" },
  { name: 'CARD_SINGLE', file: kinds, assertion: 'ASSERT_KIND_CARD', old: 'decision.origins.length === 1 && decision.kinds.length === 1 ? decision.kinds[0] : undefined;', replacement: 'decision.kind;' },
  { name: 'CARD_SITE', file: kinds, assertion: 'ASSERT_KIND_CARD', old: "return originOf(String(record.url ?? '')) === offer.site ? {", replacement: 'return true ? {' },
  { name: 'GRANT_EVERY', file: grants, assertion: 'ASSERT_KIND_GRANT', old: '    if (covering === undefined) return check;', replacement: '    if (covering === undefined) continue;' },
  { name: 'GRANT_ONLY', file: grants, assertion: 'ASSERT_KIND_GRANT', old: "if (!kinds.some(kind => kind === 'script' || kind === 'checkout')) return check;", replacement: '' },
  { name: 'GRANT_CHECKOUT_ADDRESS', file: grants, assertion: 'ASSERT_KIND_GRANT', old: "!(permission === 'checkout' && PATTERN_KINDS[pattern] === 'checkout') && ", replacement: '' },
];

fs.mkdirSync(path.join(repo, 'tests/.state'), { recursive: true });
const mirror = fs.mkdtempSync(path.join(repo, 'tests/.state/kinds-mutants-'));
try {
  for (const dir of ['daemon', 'policy', 'shared']) fs.cpSync(path.join(repo, dir), path.join(mirror, dir), { recursive: true });
  fs.mkdirSync(path.join(mirror, 'tests/policy'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'tests/policy/kinds.ts'), path.join(mirror, 'tests/policy/kinds.ts'));
  const run = () => spawnSync(process.execPath, [path.join(mirror, 'tests/policy/kinds.ts')], { encoding: 'utf8', timeout: 30000 });
  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  for (const mutation of mutations) {
    const real = fs.readFileSync(path.join(repo, mutation.file), 'utf8');
    assert.equal(real.split(mutation.old).length, 2, `${mutation.name}: the mutation target must occur exactly once`);
    for (const file of [kinds, grants, policy]) fs.copyFileSync(path.join(repo, file), path.join(mirror, file));
    fs.writeFileSync(path.join(mirror, mutation.file), real.replace(mutation.old, () => mutation.replacement));
    const result = run(), output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${mutation.name} must fail the suite:\n${output}`);
    assert.ok(output.includes(`FAIL ASSERTION kinds: ${mutation.assertion}:`), `${mutation.name} must turn ${mutation.assertion} red:\n${output}`);
    console.log(`FALSIFIED kinds (${mutation.name}: ${mutation.assertion} failed)`);
  }
  console.log(`== kinds falsification: ${mutations.length} passed, 0 failed`);
} finally { fs.rmSync(mirror, { recursive: true, force: true }); } // Only this test's disposable mirror.
