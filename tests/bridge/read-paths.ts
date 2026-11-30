import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// EVAL-READONLY, by construction: no code path evaluates a read without Chrome's side-effect check. In the built
// extension (GADDI_READ_DIST points at a disposable mutated copy), the eval branch reaches Runtime.evaluate only for a
// writing script (the user approved it or the script guard runs it) or through readEvaluation, and readEvaluation is
// the one place a read's parameters are made, with throwOnSideEffect: true as its last word.
const dist = path.resolve(process.env.GADDI_READ_DIST ?? path.join(import.meta.dirname, '../../extension/dist/extension'));
const bg = fs.readFileSync(path.join(dist, 'bg.js'), 'utf8'), read = fs.readFileSync(path.join(dist, 'read.js'), 'utf8');
const start = bg.indexOf("if (action === 'eval')"), end = bg.indexOf("if (action === 'upload')");
assert.ok(start > 0 && end > start, 'the eval branch is found');
const branch = bg.slice(start, end);
const problems: string[] = [];
const calls = [...branch.matchAll(/send\('Runtime\.evaluate',\s*/g)].map(match => branch.slice(match.index + match[0].length, match.index + match[0].length + 300));
// The writing script's call is the one taking `write ?`; its other arm must be the read's.
for (const call of calls) {
  if (call.startsWith('write\n')) {
    if (!/^write\n\s*\? \{ expression: params\.expression, returnByValue: true, awaitPromise: true, timeout: 10000 \}\n\s*: readEvaluation\(params\.expression\)\)/.test(call))
      problems.push(`the write/read evaluation is not write-or-readEvaluation: ${call}`);
  } else if (!/^readEvaluation\(rewritten\) \/\* EVAL_REWRITE_TEST_POINT \*\/\)/.test(call)) problems.push(`a read evaluated another way: ${call}`);
}
if (calls.length !== 2) problems.push(`expected two evaluations in the eval branch, found ${calls.length}`);
// A tripwire, not a proof (the proof is the real-page check ASSERT_READ_HELPERS_CONFINED): outside comments, the eval
// branch names no debugger method but those two calls, however it is quoted, and never reaches the debugger directly.
const code = branch.split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
const named = [...code.matchAll(/\b(?:Runtime|Debugger|Page|DOM|Target)\.[A-Za-z]+/g)].map(match => match[0]);
if (named.length !== 2 || named.some(name => name !== 'Runtime.evaluate')) problems.push(`the eval branch names other debugger methods: ${named.join(', ')}`);
if (/sendCommand|chrome\.debugger/.test(code)) problems.push('the eval branch reaches the debugger directly');
if (/throwOnSideEffect/.test(code)) problems.push('the eval branch sets throwOnSideEffect itself');
if (/throwOnSideEffect\s*:(?!\s*true\b)/.test(bg + read)) problems.push('throwOnSideEffect is set to something other than true');
if (/throwOnSideEffect:\s*false/.test(bg + read)) problems.push('throwOnSideEffect: false appears');
const made = /export const readEvaluation = \(expression\) => \(\{([^]*?)\}\);/.exec(read)?.[1] ?? '';
if (!/^ expression: readSource\(expression\), returnByValue: true, awaitPromise: true, timeout: 10000,\s*throwOnSideEffect: true \/\* EVAL_READONLY_TEST_POINT \*\/ $/.test(made))
  problems.push(`readEvaluation is not the fixed read parameters: ${made}`);
assert.deepEqual(problems, [], 'ASSERT_READ_ONLY_PATHS');
console.log('PASS read paths: the eval branch evaluates a read only through readEvaluation, which always sets throwOnSideEffect');
