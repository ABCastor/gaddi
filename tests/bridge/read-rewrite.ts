import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// EVAL-READ-HELPERS, the automatic rewrite on its own: what it rewrites, and what it must leave alone because a plain
// text rewrite there could change what the read means. GADDI_READ_MODULE points at a disposable mutated copy.
const module = process.env.GADDI_READ_MODULE ? pathToFileURL(path.resolve(process.env.GADDI_READ_MODULE)).href : '../../extension/read.ts';
const { rewriteRead, readSource } = await import(module) as typeof import('../../extension/read.ts');

const rewritten: [string, string][] = [
  ["document.getElementById('total').textContent", "gaddi.byId(document, 'total').textContent"],
  ['document.getElementById(id)', 'gaddi.byId(document, id)'],
  ["frame.contentDocument.getElementById('a')", "gaddi.byId(frame.contentDocument, 'a')"],
  ["el.closest('form')", "gaddi.closest(el, 'form')"],
  ["document.querySelector('#q').closest('section').id", "gaddi.closest(document.querySelector('#q'), 'section').id"],
  ["document.querySelectorAll('li')[0].matches('.a')", "gaddi.matches(document.querySelectorAll('li')[0], '.a')"],
  ["[...document.querySelectorAll('li')].filter(li => li.matches('.a'))", "[...document.querySelectorAll('li')].filter(li => gaddi.matches(li, '.a'))"],
  ["return el.closest('ul')", "return gaddi.closest(el, 'ul')"],
  ["!el.matches('.a') && typeof el.closest('b')", "!gaddi.matches(el, '.a') && typeof gaddi.closest(el, 'b')"],
  ["document.getElementById('total').closest('section').id", "gaddi.closest(gaddi.byId(document, 'total'), 'section').id"],
  ["Object.assign({}, { t: document.getElementById('a').matches('.b') })", "gaddi.assign({}, { t: gaddi.matches(gaddi.byId(document, 'a'), '.b') })"],
  ['Object.assign({}, a, b)', 'gaddi.assign({}, a, b)'],
  ['Object.fromEntries(pairs)', 'gaddi.fromEntries(pairs)'],
  ['var n = 1;\nvar m = 2; n + m', 'let n = 1;\nlet m = 2; n + m'],
  ['x = 1; var y = 2', 'x = 1; let y = 2'],
  ["var t = document.getElementById('total');\nt.textContent", "let t = gaddi.byId(document, 'total');\nt.textContent"],
];
const untouched = [
  'document.title',
  // A receiver that is part of a longer expression, or not a plain one: moving its text would change what it is.
  "x\n  .closest('y')",
  "new Foo().closest('x')",
  "a.b(c).closest('x')",
  "f(x)\n.matches('a')",
  "el?.closest('x')",
  "(el).closest('x')",
  "items[i].closest('x')",
  "window.Object.assign({}, a)",
  "MyObject.assign(a)",
  // var where let could mean something else: in a loop head, inside a block, beside a closure, declared twice.
  'for (var i = 0; i < 2; i++) {}',
  'if (a) { var x = 1 } x',
  'var a = 1; [1].map(x => a)',
  'var a = 1; (function () { return a })()',
  'var a = 1;\nvar a = 2; a',
  'var { a } = o; a',
  "gaddi.closest(el, 'x')",
];
const mistakes: string[] = [];
for (const [from, to] of rewritten) if (rewriteRead(from) !== to) mistakes.push(`${JSON.stringify(from)} -> ${JSON.stringify(rewriteRead(from))}`);
for (const from of untouched) {
  const out = rewriteRead(from);
  if (out !== undefined) mistakes.push(`${JSON.stringify(from)} -> ${JSON.stringify(out)}`);
}
// Every rewrite is still a valid read in the read's wrapper.
for (const [, to] of rewritten) { try { new Function(readSource(to)); } catch (error) { mistakes.push(`${to} no longer parses: ${String(error)}`); } }
assert.deepEqual(mistakes, [], 'ASSERT_REWRITE_EXACT');
console.log(`PASS read rewrite: ${rewritten.length} reads rewritten exactly, ${untouched.length} left alone`);
