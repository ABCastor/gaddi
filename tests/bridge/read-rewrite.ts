import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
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
  // A division is not a regular expression; a comment or a string elsewhere in the read is left as it is.
  ["document.getElementById('a').offsetWidth / 2", "gaddi.byId(document, 'a').offsetWidth / 2"],
  ["/* total */ document.getElementById('a').id // done", "/* total */ gaddi.byId(document, 'a').id // done"],
  ["[document.getElementById('a').id, 'the .closest call', `n: ${n}`]", "[gaddi.byId(document, 'a').id, 'the .closest call', `n: ${n}`]"],
  // A `var` written inside a template stays as written, while the call outside it is rewritten.
  ["const t = `\nvar x = 1`; document.getElementById('a'); t", "const t = `\nvar x = 1`; gaddi.byId(document, 'a'); t"],
  ["var n = 1; `\nvar x = 1` + n", "let n = 1; `\nvar x = 1` + n"],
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
  // A rewritable call written inside a string, a template, a regular expression or a comment: a rewrite there would
  // change a value, so the read is not rewritten at all.
  `[document.getElementById('a').id, "call: el.closest('x')"]`,
  "[document.getElementById('a').id, `in document.getElementById(x)`]",
  "/x|el.closest(a)/.test(s)",
  "document.getElementById('a').id.replace(/'/g, '') + \"el.closest('x')\"",
  "// el.closest('x') was here\ndocument.getElementById('a').id",
  "document.getElementById('a').id + '; var x = 1'.length + \"Object.assign(\"",
  // A comment between `new` and its constructor does not hide the `new`.
  "new /**/ Foo().closest('x')",
  // `var name;` reads a page global of that name; `let name;` would hide it.
  'var name; name',
  'var name\nname',
  // Too long to rewrite.
  `${'a.'.repeat(12000)}b.closest('x')`,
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

// gaddi.url, away from a browser: for an address a browser reads differently from plain parts, the helper throws; it
// never answers with another host. Compared with this runtime's own URL.
const base = 'https://good.example/dir/page';
const ask = (href: string) => vm.runInNewContext(readSource(`(() => { try { const u = gaddi.url(${JSON.stringify(href)}); return [u.protocol, u.host, u.hostname, u.port, u.pathname, u.search, u.hash] } catch (error) { return String(error.message) } })()`),
  { document: { baseURI: base } }) as string[] | string;
const ordinary = ['https://Shop.Example:443/a/./b/../c?x=1&y=2#h', 'http://h.test:8080', 'other/x?y', '../up', '/root', '?only', '#frag', '//cdn.test/lib.js',
  'https://user@h.test/x', 'http://127.0.0.1:8080/a', 'https://sub.a-b.example./x', 'http://[::1]:3000/x', 'https://h.test/a%20b?q=%2e', ''];
const strange = ['/\\evil.example/x', '\\\\evil.example/x', 'https://good.example\\@evil.example/', 'https://user@evil.example@good.example/', 'https:\\\\evil.example/x',
  'https:evil.example/x', 'https://%65vil.example/', 'http://0x7f.1/', 'http://2130706433/', 'https://ex\tample.com/', 'https://exämple.com/', 'https://h.test:0443/',
  'https://a.example:abc/', 'https://h.test/a/%2e%2e/b', 'blob:https://good.example/1', 'http://1.2.3/', 'http://010.0.0.1/', 'https://h.test:80:90/'];
const wrong: string[] = [];
for (const href of [...ordinary, ...strange]) {
  const mine = ask(href);
  if (typeof mine === 'string') { if (ordinary.includes(href)) wrong.push(`${JSON.stringify(href)}: an ordinary address was refused: ${mine}`); continue; }
  let theirs: string[];
  try { const u = new URL(href, base); theirs = [u.protocol, u.host, u.hostname, u.port, u.pathname, u.search, u.hash]; } catch { wrong.push(`${JSON.stringify(href)}: answered ${JSON.stringify(mine)} where a browser refuses`); continue; }
  if (JSON.stringify(mine) !== JSON.stringify(theirs)) wrong.push(`${JSON.stringify(href)}: ${JSON.stringify(mine)}, a browser reads ${JSON.stringify(theirs)}`);
}
assert.deepEqual(wrong, [], 'ASSERT_READ_URL_SURE');
console.log(`PASS read url: ${ordinary.length} ordinary addresses read as a browser reads them, ${strange.length} strange ones refused or read alike`);
console.log(`PASS read rewrite: ${rewritten.length} reads rewritten exactly, ${untouched.length} left alone`);
