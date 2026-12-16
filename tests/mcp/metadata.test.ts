import { isRecord, FRAME_TOOLS } from '../../shared/protocol.ts';
// MCP handshake and exact public surface require no daemon or browser.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const client = new Client({ name: 'metadata-test', version: '0' });
try {
  await client.connect(new StdioClientTransport({ command: fileURLToPath(new URL('../../mcp/server.mjs', import.meta.url)),
    // Startup now registers a lifetime socket; metadata checks must never reach the live broker.
    env: { GADDI_SOCKET: `/tmp/gaddi-metadata-${crypto.randomUUID()}.sock` } }));
  const listed = await client.listTools();
  // Agents never decide: no tool reaches approval.remote or a remote.* method (the user's other device,
  // daemon/remote.ts). Help may explain owner phone approval without exposing a signing endpoint.
  for (const tool of listed.tools) {
    assert.ok(!/remote|phone|another device/i.test(tool.name), `ASSERT_REMOTE_NO_MCP: ${tool.name}`);
  }
  for (const tool of listed.tools) {
    const properties = isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
    for (const field of ['proof', 'sig', 'nonce', 'fingerprint', 'verb']) assert.ok(!(field in properties), `ASSERT_REMOTE_NO_MCP: ${tool.name}.${field}`);
  }
  assert.match(listed.tools.find(t => t.name === 'browser_grant')!.description!, /Phone grants: max 120 minutes and 20 rules/);
  console.log('PASS ASSERT_REMOTE_NO_MCP');
  assert.deepEqual(listed.tools.map(t => t.name).sort(), [
    'tabs', 'bookmarks', 'look', 'wait', 'read', 'open', 'goto', 'back', 'click', 'type', 'press', 'hover', 'scroll', 'select', 'upload', 'signin', 'eval', 'emulate', 'screenshot', 'close', 'show', 'group', 'approvals', 'grant', 'status', 'extensions',
  ].map(n => 'browser_' + n).sort());
  for (const tool of listed.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.description);
    assert.ok(tool.inputSchema.properties);
    assert.ok(tool.description.length < 110, tool.name);
    assert.ok(!JSON.stringify(tool).includes('session'), tool.name);
    const readOnly = ['tabs', 'look', 'wait', 'bookmarks', 'screenshot', 'approvals', 'status'].includes(tool.name.slice(8));
    assert.equal(tool.annotations?.readOnlyHint, readOnly ? true : undefined, tool.name);
    if (tool.name === 'browser_emulate') assert.deepEqual(tool.inputSchema.properties.animationSpeed,
      { type: 'number', exclusiveMinimum: 0, maximum: 1 });
    if (tool.name === 'browser_open') { const group = tool.inputSchema.properties.group; assert.ok(isRecord(group)); assert.equal(group.type, 'string'); }
  }
  const schema = (name: string) => { const tool = listed.tools.find(tool => tool.name === 'browser_' + name); assert.ok(tool); const schema = tool.inputSchema; assert.ok(schema.properties); assert.ok(schema.required); return { ...schema, properties: schema.properties, required: schema.required }; };
  assert.deepEqual(schema('close').required, ['tabs']);
  assert.deepEqual(schema('show').required, ['tab']);
  assert.deepEqual([...schema('group').required].sort(), ['group', 'tabs']);
  for (const name of ['close', 'group']) {
    const ids = schema(name).properties.tabs;
    assert.ok(isRecord(ids)); assert.ok(isRecord(ids.items));
    assert.equal(ids.type, 'array'); assert.equal(ids.minItems, 1); assert.equal(ids.maxItems, 100);
    assert.equal(ids.items.type, 'integer'); assert.equal(ids.items.minimum, 0);
    assert.equal(ids.items.maximum, Number.MAX_SAFE_INTEGER);
  }
  assert.deepEqual([...schema('upload').required].sort(), ['path', 'selector']);
  assert.deepEqual(schema('type').properties.mode, { type: 'string', enum: ['replace', 'append'] }, 'ASSERT_APPEND_SCHEMA');
  assert.ok(!schema('type').required.includes('mode'), 'ASSERT_APPEND_SCHEMA');
  assert.match(listed.tools.find(t => t.name === 'browser_type')!.description!, /preserving chips\/mentions/, 'ASSERT_APPEND_SCHEMA');
  assert.match(listed.tools.find(t => t.name === 'browser_look')!.description!, /floating menus\/suggestions/, 'ASSERT_MENU_GUIDANCE');
  for (const name of ['click', 'type', 'press', 'select', 'scroll', 'hover', 'upload']) {
    const version = schema(name).properties.version;
    assert.ok(isRecord(version), 'ASSERT_VERSION_MCP');
    assert.equal(version.type, 'string', 'ASSERT_VERSION_MCP');
    assert.equal(version.maxLength, 128, 'ASSERT_VERSION_MCP');
    assert.equal(version.pattern, '^[A-Za-z0-9_.:-]*$', 'ASSERT_VERSION_MCP');
    assert.ok(!schema(name).required.includes('version'), 'ASSERT_VERSION_MCP');
  }
  console.log('PASS ASSERT_VERSION_MCP');
  // browser_grant: ask once for a few holds to be waived on named pages. The arguments are bounded here and again by the broker.
  assert.deepEqual([...schema('grant').required].sort(), ['minutes', 'rules'], 'ASSERT_GRANT_SCHEMA');
  const grantRules = schema('grant').properties.rules;
  assert.ok(isRecord(grantRules) && isRecord(grantRules.items), 'ASSERT_GRANT_SCHEMA');
  assert.equal(grantRules.type, 'array', 'ASSERT_GRANT_SCHEMA'); assert.equal(grantRules.minItems, 1, 'ASSERT_GRANT_SCHEMA'); assert.equal(grantRules.maxItems, 100, 'ASSERT_GRANT_SCHEMA');
  assert.equal(grantRules.items.type, 'string', 'ASSERT_GRANT_SCHEMA'); assert.equal(grantRules.items.maxLength, 300, 'ASSERT_GRANT_SCHEMA');
  assert.match(String(grantRules.description), /upload\|post\|delete/, 'ASSERT_GRANT_SCHEMA');
  assert.match(String(grantRules.description), /https URL prefix/, 'ASSERT_GRANT_SCHEMA');
  assert.deepEqual(schema('grant').properties.minutes, { type: 'integer', minimum: 5, maximum: 720 }, 'ASSERT_GRANT_SCHEMA');
  assert.deepEqual(schema('grant').properties.label, { type: 'string', maxLength: 60 }, 'ASSERT_GRANT_SCHEMA');
  assert.match(listed.tools.find(t => t.name === 'browser_grant')!.description!, /Touch ID/, 'ASSERT_GRANT_SCHEMA');
  console.log('PASS ASSERT_GRANT_SCHEMA');
  for (const axis of ['dx', 'dy']) {
    assert.deepEqual(schema('scroll').properties[axis], { type: 'number', minimum: -100000, maximum: 100000 }, 'ASSERT_SCROLL_SCHEMA');
  }
  assert.deepEqual(schema('scroll').required, [], 'ASSERT_SCROLL_SCHEMA');
  assert.match(listed.tools.find(t => t.name === 'browser_scroll')!.description!, /dx\/dy wheel pixels \(over selector if given\), or to a selector/, 'ASSERT_SCROLL_SCHEMA');
  console.log('PASS ASSERT_SCROLL_SCHEMA');
  const shownTab = schema('show').properties.tab; assert.ok(isRecord(shownTab)); assert.equal(shownTab.maximum, Number.MAX_SAFE_INTEGER);
  // A document inside the tab is reachable from MCP exactly where it is from a shell: the CLI's --frame,
  // the broker and MCP all read one list (shared/protocol.ts), so MCP must offer frameId on each of them.
  const mcpFrames = listed.tools.filter(tool => isRecord(tool.inputSchema.properties) && 'frameId' in tool.inputSchema.properties)
    .map(tool => tool.name.slice(8)).sort();
  assert.deepEqual(mcpFrames, [...FRAME_TOOLS].sort(), 'ASSERT_FRAME_PARITY: MCP offers frameId on every tool the CLI offers --frame on');
  for (const name of mcpFrames) assert.deepEqual(schema(name).properties.frameId, { type: 'integer' }, `ASSERT_FRAME_PARITY: ${name}`);
  assert.ok(mcpFrames.includes('select') && mcpFrames.includes('upload'), 'ASSERT_FRAME_PARITY: select and upload reach a frame');
  console.log('PASS ASSERT_FRAME_PARITY');
  const estimate = Math.ceil(JSON.stringify(listed).length / 4);
  // 2,525 since 14 Nov 2026 (was 2,500): every holdable tool takes why, and select and eval became holdable
  // (SELECT-CHOICE, EVAL-READONLY). Four redundant description phrases were cut first; the rest is that rule's cost.
  // 2,560 since 16 Dec 2026: click's save option (SECRET-CAPTURE), an option rather than a 27th tool, about 30 tokens.
  const BUDGET = 2560;
  console.log(`MCP tools/list: ${listed.tools.length} tools, ${estimate} total estimated tokens (JSON characters / 4; limit ${BUDGET})`);
  assert.ok(estimate < BUDGET, 'tools/list token budget exceeded');
  const instructions = client.getInstructions();
  assert.ok(instructions);
  const words = instructions.trim().split(/\s+/).length;
  assert.ok(words <= 120);
  assert.match(instructions, /Never ask for passwords/);
  assert.match(instructions, /Touch ID/);
  assert.match(instructions, /Rendering never needs show; show only requests owner attention/, 'ASSERT_SHOW_GUIDANCE');
  assert.match(listed.tools.find(t => t.name === 'browser_show')!.description!, /without focus by default.*Rendering never needs show/, 'ASSERT_SHOW_GUIDANCE');
  assert.match(instructions, /type mode:append after chips\/mentions/, 'ASSERT_APPEND_SCHEMA');
  assert.match(instructions, /owner may pre-allow sends/, 'ASSERT_SEND_GUIDANCE');
  assert.doesNotMatch(instructions, /agents cannot grant permissions/, 'ASSERT_GRANT_GUIDANCE');
  assert.match(instructions, /ask for a session grant with browser_grant.*only the owner approves it in Gaddi/, 'ASSERT_GRANT_GUIDANCE');
  assert.match(instructions, /Payments, sends, sign-in, security stay held/, 'ASSERT_GRANT_GUIDANCE');
  // 5 Dec 2026: an agent told the owner to paste a password by hand. Held means the owner approves; it is never his job.
  assert.match(instructions, /stay held: the owner approves them\. Never ask for passwords/, 'ASSERT_OWNER_APPROVES_GUIDANCE');
  assert.deepEqual(Object.keys(schema('signin').properties).sort(), ['approval', 'create', 'item', 'signup', 'submit', 'tab', 'why']);
  assert.deepEqual(schema('signin').properties.submit, { type: 'boolean' }, 'ASSERT_SIGNUP_SUBMIT_SCHEMA');
  // SECRET-FILL: a password comes from a named 1Password item, so text is no longer required.
  assert.deepEqual(schema('type').properties.secret, { type: 'string' }, 'ASSERT_SECRET_FILL_SCHEMA');
  assert.deepEqual(schema('type').required, ['selector'], 'ASSERT_SECRET_FILL_SCHEMA');
  assert.match(listed.tools.find(t => t.name === 'browser_type')!.description!, /secret: 1Password item fills a password/, 'ASSERT_SECRET_FILL_SCHEMA');
  assert.deepEqual(schema('grant').properties.standing, { type: 'boolean' }, 'ASSERT_STANDING_SCHEMA');
  assert.deepEqual(schema('click').properties.download,{type:'string'},'ASSERT_DOWNLOAD_SCHEMA');
  // SECRET-CAPTURE: a shown secret goes to 1Password through click's save option; the field names its keys.
  const save = schema('click').properties.save;
  assert.ok(isRecord(save) && save.type === 'object' && /1Password/.test(String(save.description)) && /nth/.test(String(save.description)), 'ASSERT_CAPTURE_SCHEMA');
  // DRAG-HOLD: a drag and a press-and-hold are options of click (the broker bounds them).
  assert.deepEqual(schema('click').properties.to, { type: 'object' }, 'ASSERT_DRAG_HOLD_SCHEMA');
  assert.deepEqual(schema('click').properties.holdMs, { type: 'integer' }, 'ASSERT_DRAG_HOLD_SCHEMA');
  assert.match(listed.tools.find(t => t.name === 'browser_click')!.description!, /to:\{x,y\} drags from at; holdMs holds/, 'ASSERT_DRAG_HOLD_SCHEMA');
  const create=schema('signin').properties.create;assert.ok(isRecord(create)&&isRecord(create.properties));
  assert.deepEqual(Object.keys(create.properties).sort(),['title','username','vault'],'ASSERT_CREATE_NO_SECRET_FIELD');
  assert.deepEqual(create.required,['title','username','vault']);
  assert.equal(create.additionalProperties,false);
  assert.deepEqual(schema('signin').properties.signup,{type:'boolean'});
  // Every tool whose call can be held takes the agent's one-line purpose, for the user's card; no other tool does.
  const holdable = ['read', 'open', 'goto', 'click', 'type', 'press', 'select', 'signin', 'upload', 'eval', 'extensions'];
  for (const tool of listed.tools) {
    const why = isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties.why : undefined;
    if (holdable.includes(tool.name.slice(8))) assert.deepEqual(why, { type: 'string' }, `ASSERT_WHY_SCHEMA: ${tool.name}`);
    else assert.equal(why, undefined, `ASSERT_WHY_SCHEMA: ${tool.name}`);
    // The harness-only context argument is accepted but never advertised.
    assert.ok(!JSON.stringify(tool.inputSchema).includes('_context'), `ASSERT_WHY_SCHEMA: ${tool.name}`);
  }
  assert.match(instructions, /Set why: plain purpose the owner reads if held/, 'ASSERT_WHY_SCHEMA');
  console.log('PASS ASSERT_WHY_SCHEMA');
  console.log(`PASS metadata: exact 26 tools; ${words} instruction words; within token budget`);
} finally { await client.close(); }
