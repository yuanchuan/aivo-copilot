'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const plugin = require('../bin/aivo-copilot');

test('manifest declares a coding-agent with the endpoint handoff', () => {
  const m = plugin.manifest();
  assert.equal(m.name, 'copilot');
  assert.equal(m.protocol, '1');
  assert.equal(m.type, 'coding-agent');
  assert.deepEqual(m.roles, ['subcommand']);
  assert.deepEqual(m.capabilities, ['endpoint', 'spawn']);
  // We deliberately don't declare `stats`: copilot keeps no per-token usage of its
  // own, and aivo prefers a plugin's stats over its endpoint accounting — declaring
  // it would shadow aivo's real token counts with zeros.
  assert.equal(m.capabilities.includes('stats'), false);
  assert.equal(m.requires[0].bin, 'copilot');
  // copilot's session format isn't one aivo reads, so we use native export — aivo
  // calls us with `--aivo-export-transcript` and we emit our own SharePayload. No
  // `dir` for native (the plugin owns the transcript).
  assert.equal(m.transcripts.format, 'native');
  assert.equal('dir' in m.transcripts, false);
  // Manifest must be a single clean JSON object (the probe reads stdout).
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(m)));
});

test('help documents the aivo-intercepted flags it claims to (documents_aivo_flags)', () => {
  // We set documents_aivo_flags: true, so aivo skips its banner — our help must
  // then cover every flag aivo intercepts for a coding-agent: -k / -m / --debug /
  // --dry-run (--dry-run was added to the set in protocol v1).
  assert.equal(plugin.manifest().documents_aivo_flags, true);
  const help = plugin.helpText();
  for (const flag of ['-k', '-m', '--debug', '--dry-run']) {
    assert.ok(help.includes(flag), `help should mention ${flag}`);
  }
});

test('parseArgs keeps meta flags and passes everything else through', () => {
  const o = plugin.parseArgs([
    '--aivo-print-config',
    '-p',
    'hello',
    '--allow-all-tools',
    '--model',
    'gpt-5.2',
  ]);
  assert.equal(o.printConfig, true);
  assert.equal(o.help, false);
  // -k/-m are aivo's (stripped upstream); whatever reaches us passes straight
  // through to copilot, including its own --model.
  assert.deepEqual(o.passthrough, ['-p', 'hello', '--allow-all-tools', '--model', 'gpt-5.2']);
});

test('parseArgs recognizes --aivo-help', () => {
  const o = plugin.parseArgs(['--aivo-help', 'file.js']);
  assert.equal(o.help, true);
  assert.deepEqual(o.passthrough, ['file.js']);
});

test('resolveConnection reads the endpoint handoff', () => {
  const conn = plugin.resolveConnection({
    AIVO_ENDPOINT_URL: 'http://127.0.0.1:51234/v1',
    AIVO_ENDPOINT_TOKEN: 'tok_abc',
    AIVO_KEY_MODEL: 'gpt-5.2',
    AIVO_MODEL_CONTEXT_WINDOW: '272000',
    AIVO_MODEL_MAX_OUTPUT_TOKENS: '128000',
  });
  assert.equal(conn.baseUrl, 'http://127.0.0.1:51234/v1');
  assert.equal(conn.token, 'tok_abc');
  assert.equal(conn.model, 'gpt-5.2');
  // The model's real limits, when aivo knows them (advisory plain integers).
  assert.equal(conn.contextWindow, 272000);
  assert.equal(conn.maxOutputTokens, 128000);
});

test('resolveConnection treats absent or malformed model limits as unknown', () => {
  const base = { AIVO_ENDPOINT_URL: 'http://127.0.0.1:1/v1', AIVO_ENDPOINT_TOKEN: 't' };
  // Absent vars mean aivo doesn't know — keep the plugin's defaults downstream.
  let conn = plugin.resolveConnection(base);
  assert.equal(conn.contextWindow, undefined);
  assert.equal(conn.maxOutputTokens, undefined);
  // Advisory values that aren't plain positive integers are dropped, not trusted.
  conn = plugin.resolveConnection({
    ...base,
    AIVO_MODEL_CONTEXT_WINDOW: 'lots',
    AIVO_MODEL_MAX_OUTPUT_TOKENS: '-5',
  });
  assert.equal(conn.contextWindow, undefined);
  assert.equal(conn.maxOutputTokens, undefined);
});

test('resolveConnection errors without an endpoint', () => {
  assert.throws(() => plugin.resolveConnection({}), /didn't provide an endpoint/);
  // A model without an endpoint is still an endpoint error.
  assert.throws(
    () => plugin.resolveConnection({ AIVO_KEY_MODEL: 'gpt-5.2' }),
    /didn't provide an endpoint/,
  );
});

test('resolveConnection treats blank env as absent and trims values', () => {
  assert.throws(
    () => plugin.resolveConnection({ AIVO_ENDPOINT_URL: '   ', AIVO_ENDPOINT_TOKEN: 't' }),
    /didn't provide an endpoint/,
  );
  const conn = plugin.resolveConnection({
    AIVO_ENDPOINT_URL: '  http://127.0.0.1:1/v1  ',
    AIVO_ENDPOINT_TOKEN: '  t  ',
  });
  assert.equal(conn.baseUrl, 'http://127.0.0.1:1/v1');
  assert.equal(conn.token, 't');
  assert.equal(conn.model, undefined);
});

test('buildChildEnv maps the handoff onto copilot BYOK vars', () => {
  const conn = { baseUrl: 'http://127.0.0.1:5/v1', token: 'tok', model: 'gpt-5.2' };
  const env = plugin.buildChildEnv({ PATH: '/usr/bin' }, conn);
  assert.equal(env.COPILOT_PROVIDER_BASE_URL, 'http://127.0.0.1:5/v1');
  assert.equal(env.COPILOT_PROVIDER_BEARER_TOKEN, 'tok');
  assert.equal(env.COPILOT_PROVIDER_API_KEY, 'tok');
  assert.equal(env.COPILOT_PROVIDER_TYPE, 'openai');
  assert.equal(env.COPILOT_PROVIDER_WIRE_API, 'completions');
  // copilot has no budget for a model it doesn't recognize, so we default these.
  assert.equal(env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS, String(plugin.DEFAULT_MAX_PROMPT_TOKENS));
  assert.equal(env.COPILOT_PROVIDER_MAX_OUTPUT_TOKENS, String(plugin.DEFAULT_MAX_OUTPUT_TOKENS));
  assert.equal(env.COPILOT_MODEL, 'gpt-5.2');
  // Base environment is preserved.
  assert.equal(env.PATH, '/usr/bin');
});

test('buildChildEnv sizes copilot budgets from the model limits aivo hands over', () => {
  const conn = {
    baseUrl: 'http://127.0.0.1:5/v1',
    token: 'tok',
    model: 'gpt-5.2',
    contextWindow: 272000,
    maxOutputTokens: 128000,
  };
  const env = plugin.buildChildEnv({}, conn);
  // Output budget is aivo's value verbatim; prompt budget is the window minus the
  // output reserve (prompt + reply share the window), reserve capped at half.
  assert.equal(env.COPILOT_PROVIDER_MAX_OUTPUT_TOKENS, '128000');
  assert.equal(env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS, String(272000 - 128000));
});

test('buildChildEnv falls back to the default output reserve when only the window is known', () => {
  const conn = {
    baseUrl: 'http://127.0.0.1:5/v1',
    token: 'tok',
    model: 'gpt-5.2',
    contextWindow: 200000,
  };
  const env = plugin.buildChildEnv({}, conn);
  assert.equal(env.COPILOT_PROVIDER_MAX_OUTPUT_TOKENS, String(plugin.DEFAULT_MAX_OUTPUT_TOKENS));
  assert.equal(
    env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS,
    String(200000 - plugin.DEFAULT_MAX_OUTPUT_TOKENS),
  );
});

test('promptBudgetFromWindow caps the output reserve at half the window', () => {
  // Big window: reserve the full output budget.
  assert.equal(plugin.promptBudgetFromWindow(272000, 128000), 144000);
  // Small window: never starve the prompt below half.
  assert.equal(plugin.promptBudgetFromWindow(8192, 16000), 8192 - 4096);
});

test('buildChildEnv defers to user-set token limits over aivo limits and defaults', () => {
  const conn = {
    baseUrl: 'http://127.0.0.1:5/v1',
    token: 'tok',
    model: 'gpt-5.2',
    contextWindow: 272000,
    maxOutputTokens: 128000,
  };
  const env = plugin.buildChildEnv(
    { COPILOT_PROVIDER_MAX_PROMPT_TOKENS: '200000', COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: '32000' },
    conn,
  );
  assert.equal(env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS, '200000');
  assert.equal(env.COPILOT_PROVIDER_MAX_OUTPUT_TOKENS, '32000');
  // A user output override also shrinks the derived prompt reserve.
  const mixed = plugin.buildChildEnv({ COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: '32000' }, conn);
  assert.equal(mixed.COPILOT_PROVIDER_MAX_PROMPT_TOKENS, String(272000 - 32000));
});

test('buildChildEnv treats blank token limits as unset and applies defaults', () => {
  const conn = { baseUrl: 'http://127.0.0.1:5/v1', token: 'tok', model: 'gpt-5.2' };
  const env = plugin.buildChildEnv(
    { COPILOT_PROVIDER_MAX_PROMPT_TOKENS: '  ', COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: '' },
    conn,
  );
  assert.equal(env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS, String(plugin.DEFAULT_MAX_PROMPT_TOKENS));
  assert.equal(env.COPILOT_PROVIDER_MAX_OUTPUT_TOKENS, String(plugin.DEFAULT_MAX_OUTPUT_TOKENS));
});

test('buildChildEnv honors a user-set type / wire API but always overrides core handoff', () => {
  const base = {
    COPILOT_PROVIDER_TYPE: 'anthropic',
    COPILOT_PROVIDER_WIRE_API: 'responses',
    COPILOT_PROVIDER_BASE_URL: 'https://stale.example/v1',
    COPILOT_MODEL: 'stale',
  };
  const env = plugin.buildChildEnv(base, {
    baseUrl: 'http://127.0.0.1:9/v1',
    token: 'tok',
    model: 'claude-sonnet-4',
  });
  // Tuning knobs deferred to the user.
  assert.equal(env.COPILOT_PROVIDER_TYPE, 'anthropic');
  assert.equal(env.COPILOT_PROVIDER_WIRE_API, 'responses');
  // Core handoff always wins.
  assert.equal(env.COPILOT_PROVIDER_BASE_URL, 'http://127.0.0.1:9/v1');
  assert.equal(env.COPILOT_MODEL, 'claude-sonnet-4');
});

test('buildChildEnv omits COPILOT_MODEL when no model resolved', () => {
  const env = plugin.buildChildEnv({}, { baseUrl: 'u', token: 't', model: undefined });
  assert.equal('COPILOT_MODEL' in env, false);
});

test('stripAnsi removes SGR sequences', () => {
  assert.equal(plugin.stripAnsi('\x1b[31mred\x1b[0m'), 'red');
  assert.equal(plugin.stripAnsi('\x1b[1;32mok\x1b[0m done'), 'ok done');
  assert.equal(plugin.stripAnsi('plain'), 'plain');
});

test('resolveCopilotBin honors the COPILOT_BIN override', () => {
  assert.equal(plugin.resolveCopilotBin({ COPILOT_BIN: '/opt/copilot' }), '/opt/copilot');
});

// --- native transcript export (aivo share) -----------------------------------

test('parseWorkspace reads copilot workspace.yaml scalars', () => {
  const ws = plugin.parseWorkspace(
    'id: 8b69edab\ncwd: /private/tmp/hi\nclient_name: github/cli\ncreated_at: 2026-06-06T12:56:08.976Z\n',
  );
  assert.equal(ws.id, '8b69edab');
  assert.equal(ws.cwd, '/private/tmp/hi');
  assert.equal(ws.client_name, 'github/cli');
  assert.equal(ws.created_at, '2026-06-06T12:56:08.976Z');
});

test('parseExportArgs reads --cwd / --ts in space and = forms', () => {
  assert.deepEqual(plugin.parseExportArgs(['--cwd', '/tmp/x', '--ts', '2026-06-09T00:00:00Z']), {
    cwd: '/tmp/x',
    ts: '2026-06-09T00:00:00Z',
  });
  assert.deepEqual(plugin.parseExportArgs(['--cwd=/tmp/y', '--ts=2026-01-01T00:00:00Z']), {
    cwd: '/tmp/y',
    ts: '2026-01-01T00:00:00Z',
  });
  assert.deepEqual(plugin.parseExportArgs([]), { cwd: undefined, ts: undefined });
});

test('normalizeTimestamp passes through valid RFC3339, drops the rest', () => {
  // aivo deserializes timestamps as a strict DateTime<Utc>; only round-trippable
  // values may reach it (a bad one rejects the whole payload).
  assert.equal(plugin.normalizeTimestamp('2026-06-09T15:44:16.087Z'), '2026-06-09T15:44:16.087Z');
  assert.equal(plugin.normalizeTimestamp('t4'), undefined);
  assert.equal(plugin.normalizeTimestamp(''), undefined);
  assert.equal(plugin.normalizeTimestamp(undefined), undefined);
});

test('toolResultOutput flattens copilot result shapes to a string', () => {
  assert.equal(plugin.toolResultOutput({ content: 'Intent logged', detailedContent: 'x' }), 'Intent logged');
  assert.equal(plugin.toolResultOutput({ detailedContent: 'only detailed' }), 'only detailed');
  assert.equal(plugin.toolResultOutput('bare string'), 'bare string');
  assert.equal(plugin.toolResultOutput(null), '');
  assert.equal(plugin.toolResultOutput({ a: 1 }), '{"a":1}');
});

test('detectModel takes the last model copilot recorded', () => {
  const events = [
    '{"type":"session.start","data":{}}',
    '{"type":"tool.execution_complete","data":{"model":"claude-opus-4.6","success":true,"result":{}}}',
    '{"type":"session.model_change","data":{"newModel":"gpt-5.3-codex"}}',
  ].join('\n');
  assert.equal(plugin.detectModel(events), 'gpt-5.3-codex');
  assert.equal(plugin.detectModel('{"type":"session.start","data":{}}'), undefined);
});

test('eventsToShareMessages transcodes turns at full fidelity (text, reasoning, tools)', () => {
  const events = [
    '{"type":"session.start","data":{},"timestamp":"2026-02-28T16:47:30.124Z"}',
    '{"type":"system.message","data":{"content":"sys"},"timestamp":"2026-02-28T16:47:31Z"}',
    '{"type":"user.message","data":{"content":"hi","transformedContent":"hi+junk"},"timestamp":"2026-02-28T16:48:00.485Z"}',
    '{"type":"assistant.turn_start","data":{},"timestamp":"2026-02-28T16:48:01Z"}',
    '{"type":"assistant.message","data":{"content":"\\n\\n","reasoningText":"thinking…","toolRequests":[{"toolCallId":"call_1","name":"view","arguments":{"path":"a.md"},"type":"function"}]},"timestamp":"2026-02-28T16:48:12.065Z"}',
    '{"type":"tool.execution_start","data":{"toolCallId":"call_1","toolName":"view"},"timestamp":"2026-02-28T16:48:12.066Z"}',
    '{"type":"tool.execution_complete","data":{"toolCallId":"call_1","success":true,"result":{"content":"file body"}},"timestamp":"2026-02-28T16:48:12.200Z"}',
    '{"type":"assistant.message","data":{"content":"Done.","toolRequests":[]},"timestamp":"2026-02-28T16:48:13Z"}',
    '{"type":"tool.execution_complete","data":{"toolCallId":"call_2","success":false,"result":{"content":"boom"}},"timestamp":"2026-02-28T16:48:14Z"}',
    'not json',
    '{"type":"session.shutdown","data":{},"timestamp":"2026-02-28T16:48:20Z"}',
  ].join('\n');
  const msgs = plugin.eventsToShareMessages(events);
  // user, assistant(reasoning+tool_call), tool(ok), assistant(text), tool(error)
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool']);

  assert.deepEqual(msgs[0].content, [{ type: 'text', text: 'hi' }]);
  assert.equal(msgs[0].timestamp, '2026-02-28T16:48:00.485Z');

  // Empty-text assistant turn is still kept for its reasoning + tool call.
  assert.equal(msgs[1].reasoning, 'thinking…');
  assert.deepEqual(msgs[1].content, [
    { type: 'tool_call', id: 'call_1', name: 'view', arguments: { path: 'a.md' } },
  ]);

  assert.deepEqual(msgs[2].content, [
    { type: 'tool_result', id: 'call_1', ok: true, output: 'file body', error: undefined },
  ]);

  assert.deepEqual(msgs[3].content, [{ type: 'text', text: 'Done.' }]);
  assert.equal(msgs[3].reasoning, undefined);

  // A failed tool carries ok:false + an error string.
  assert.equal(msgs[4].content[0].ok, false);
  assert.equal(msgs[4].content[0].error, 'boom');
});

test('buildSharePayload assembles a conformant SharePayload, dropping empty optionals', () => {
  const payload = plugin.buildSharePayload({
    id: 'sess-1',
    cwd: '/private/tmp/hi',
    name: 'hi',
    model: 'gpt-5.3-codex',
    createdAt: '2026-06-09T15:44:16.087Z',
    updatedAt: 'not-a-date',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
  assert.equal(payload.schema_version, '1');
  assert.equal(payload.source_cli, 'copilot');
  assert.equal(payload.session_id, 'sess-1');
  assert.deepEqual(payload.project, { root: '/private/tmp/hi', name: 'hi' });
  assert.equal(payload.model, 'gpt-5.3-codex');
  assert.equal(payload.created_at, '2026-06-09T15:44:16.087Z');
  // meta is required with all its fields; served_at is a real RFC3339 stamp.
  assert.equal(payload.meta.redacted, false);
  assert.equal(payload.meta.live, false);
  assert.match(payload.meta.served_at, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  // A malformed updated_at drops out entirely rather than poisoning the payload.
  const round = JSON.parse(JSON.stringify(payload));
  assert.equal('updated_at' in round, false);
});

test('findSessionForRun prefers a canonical-cwd match, then closest timestamp', () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-sessions-'));
  const mk = (id, cwd, updated, client) => {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'workspace.yaml'),
      `id: ${id}\ncwd: ${cwd}\nclient_name: ${client}\nupdated_at: ${updated}\n`,
    );
    fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"type":"session.start","data":{}}\n');
  };
  // wrong cwd but closest in time; right cwd but slightly further — cwd wins.
  mk('other', '/some/other/dir', '2026-02-28T16:47:30.100Z', 'github/cli');
  mk('mine', root, '2026-02-28T16:47:35.000Z', 'github/cli');
  const runTsMs = Date.parse('2026-02-28T16:47:30.124Z');
  const got = plugin.findSessionForRun(root, root, runTsMs);
  assert.equal(got.ws.id, 'mine');
  // No state dir → null, not a throw.
  assert.equal(plugin.findSessionForRun(path.join(root, 'nope'), root, runTsMs), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('exportTranscriptPayload returns null when no session matches', () => {
  const payload = plugin.exportTranscriptPayload(['--cwd', '/tmp', '--ts', '2026-01-01T00:00:00Z'], {
    COPILOT_HOME: '/tmp/aivo-copilot-nonexistent-xyz',
  });
  assert.equal(payload, null);
});
