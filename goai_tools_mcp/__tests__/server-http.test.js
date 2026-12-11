'use strict';

const http = require('http');
const app = require('../server');
const outputStore = require('../utils/outputStore');

// These go through a real listener rather than calling the middleware
// directly, because both things under test are properties of the finished
// HTTP response: which headers helmet actually emitted, and what the access
// log printed on 'finish'. A unit test of either would have passed while the
// deployed behaviour was wrong.

let server;
let port;

beforeAll((done) => {
  server = app.listen(0, () => {
    port = server.address().port;
    done();
  });
});

afterAll((done) => {
  outputStore.stopSweeper();
  server.close(done);
});

function request({ method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(body);
    const req = http.request(
      {
        port,
        path,
        method,
        headers: payload ? { ...headers, 'Content-Length': payload.length } : headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function callTool(name, args, id = 1) {
  return request({
    method: 'POST',
    path: '/mcp',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
}

// The access log is written from a res.on('finish') handler, which can run
// after the client has already seen the last byte. Poll rather than assume.
async function waitForLogLine(lines, match, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = lines.find((l) => l.includes(match));
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no access-log line containing ${JSON.stringify(match)}; saw:\n${lines.join('\n')}`);
}

describe('response headers', () => {
  // This service is a PATH on goaichat.app, not a subdomain, so every header
  // it emits lands on the website's origin. HSTS is the one that cannot be
  // taken back: stored per registrable domain, includeSubDomains, one year,
  // and GET /files/:token exists specifically to be opened in a browser.
  const ORIGIN_SCOPED = [
    'strict-transport-security',
    'content-security-policy',
    'x-frame-options',
    'cross-origin-opener-policy',
    'origin-agent-cluster',
  ];

  test('the health check emits nothing that changes the origin\'s policy', async () => {
    const res = await request({ path: '/' });
    expect(res.status).toBe(200);
    for (const h of ORIGIN_SCOPED) expect(res.headers[h]).toBeUndefined();
  });

  test('a real download emits nothing that changes the origin\'s policy', async () => {
    // The route the whole finding turns on: a browser follows this one.
    const token = outputStore.writeOutput(Buffer.from('hello'), 'note.txt', 'text/plain');
    const res = await request({ path: `/files/${token}` });
    expect(res.status).toBe(200);
    expect(res.body).toBe('hello');
    for (const h of ORIGIN_SCOPED) expect(res.headers[h]).toBeUndefined();
  });

  test('the API headers that are per-response, not per-origin, are kept', async () => {
    const res = await request({ path: '/' });
    // nosniff is the one that genuinely matters for a JSON API, and CORP
    // has to stay cross-origin or a browser client cannot read a download.
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
  });
});

// watchToolOutcome wraps res.write/res.end and scans what streams past. The
// transport can split the body anywhere, so a marker may straddle two writes;
// these drive it directly with a fake response, so the split point is chosen
// by the test rather than by whatever chunking the SDK happens to produce.
describe('access log marker split across writes', () => {
  const enc = (str) => new TextEncoder().encode(str);

  function outcomeOf(chunks, { lastViaEnd = false } = {}) {
    const req = {};
    const res = { write: jest.fn(() => true), end: jest.fn() };
    app.watchToolOutcome(req, res);
    chunks.forEach((c, i) => {
      if (lastViaEnd && i === chunks.length - 1) res.end(c);
      else res.write(c);
    });
    return req.mcpToolOutcome;
  }

  const body = (text, extra = '') =>
    `event: message\ndata: {"result":{"content":[{"type":"text",${text}}]${extra}},"jsonrpc":"2.0","id":1}\n\n`;
  const INVALID_META = '"goai/errorKind":"invalid_input"';
  const SDK_TEXT = '"text":"MCP error -32602: Tool x not found"';

  const cases = [
    ['the tool\'s own invalid marker', body('"text":"nope"', `,"isError":true,"_meta":{${INVALID_META}}`), INVALID_META],
    ['the SDK -32602 marker', body(SDK_TEXT, ',"isError":true'), '"text":"MCP error -32602:'],
  ];

  test.each(cases)('%s, split at every byte offset, still logs invalid', (_name, full, marker) => {
    const at = full.indexOf(marker);
    for (let cut = at + 1; cut < at + marker.length; cut++) {
      expect(outcomeOf([enc(full.slice(0, cut)), enc(full.slice(cut))])).toBe('invalid');
    }
  });

  test.each(cases)('%s, delivered one byte per write and as strings, still logs invalid', (_name, full) => {
    expect(outcomeOf([...full].map((ch) => enc(ch)))).toBe('invalid');
    expect(outcomeOf([...full].map((ch) => ch))).toBe('invalid');
  });

  test.each(cases)('%s, with the last piece arriving through end(), still logs invalid', (_name, full, marker) => {
    const cut = full.indexOf(marker) + 5;
    expect(outcomeOf([enc(full.slice(0, cut)), enc(full.slice(cut))], { lastViaEnd: true })).toBe('invalid');
  });

  test('the isError marker split across writes still logs error (not invalid)', () => {
    const full = body('"text":"boom"', ',"isError":true');
    const at = full.indexOf('"isError":true');
    for (let cut = at + 1; cut < at + '"isError":true'.length; cut++) {
      expect(outcomeOf([enc(full.slice(0, cut)), enc(full.slice(cut))])).toBe('error');
    }
  });

  test('an isError chunk followed by a later chunk with an invalid marker is invalid', () => {
    const first = 'event: message\ndata: {"result":{"isError":true,';
    const second = `"_meta":{${INVALID_META}}}}\n\n`;
    expect(outcomeOf([enc(first), enc(second)])).toBe('invalid');
  });

  test('a success body split anywhere stays ok', () => {
    const full = body('"text":"all good"');
    expect(outcomeOf([enc(full.slice(0, 40)), enc(full.slice(40))])).toBe('ok');
  });
});

describe('access log outcome', () => {
  let lines;
  let spy;

  beforeEach(() => {
    lines = [];
    spy = jest.spyOn(console, 'log').mockImplementation((line) => {
      if (typeof line === 'string') lines.push(line);
    });
  });

  afterEach(() => spy.mockRestore());

  test('a tool call that returns isError because of its arguments logs outcome=invalid', async () => {
    // handleMcpRequest RESOLVES for this: the tool ran, and said no. The
    // runbook's abuse triage greps this log, so "the promise settled" is the
    // wrong question to answer with it. A bad colour is the caller's input
    // (contrast.js badHexError is an InputError), so it is invalid, not error;
    // the real-failure case is the upstream-503 test below.
    const res = await callTool('check_contrast', { foreground: 'zzz', background: '#ffffff' }, 11);
    expect(res.status).toBe(200);
    expect(res.body).toContain('"isError":true');
    const line = await waitForLogLine(lines, 'tool=check_contrast');
    expect(line).toContain('outcome=invalid');
  });

  test('a tool call that succeeds still logs outcome=ok', async () => {
    const res = await callTool('check_contrast', { foreground: '#111111', background: '#ffffff' }, 12);
    expect(res.status).toBe(200);
    expect(res.body).not.toContain('"isError":true');
    const line = await waitForLogLine(lines, 'tool=check_contrast');
    expect(line).toContain('outcome=ok');
  });

  test('caller text that looks like the failure marker does not flip the outcome', async () => {
    // The outcome is read by scanning the serialised response rather than
    // parsing it, which is safe only because JSON escapes a quote inside a
    // string value. estimate_ai_tokens echoes contextWindows[].name straight
    // back into its result, so this is a caller putting the marker in the
    // response on purpose, on the success path.
    const res = await callTool(
      'estimate_ai_tokens',
      { text: 'hello', contextWindows: [{ name: '"isError":true', sizeTokens: 1000 }] },
      13
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain('isError'); // it really is in the body...
    expect(res.body).not.toContain('"isError":true'); // ...but only escaped
    const line = await waitForLogLine(lines, 'tool=estimate_ai_tokens');
    expect(line).toContain('outcome=ok');
  });

  test('an SDK schema rejection (-32602, empty arguments) logs outcome=invalid', async () => {
    // What a directory scanner sends: every tool called with {}. The SDK
    // refuses before the handler runs, and that refusal is the caller's
    // input, not a failure of this service.
    const res = await callTool('check_contrast', {}, 15);
    expect(res.status).toBe(200);
    expect(res.body).toContain('"isError":true'); // the client still sees an error...
    expect(res.body).toContain('"text":"MCP error -32602:');
    const line = await waitForLogLine(lines, 'tool=check_contrast');
    expect(line).toContain('outcome=invalid'); // ...but the log does not call it one
  });

  test('a tool\'s own refusal of its arguments logs outcome=invalid', async () => {
    const res = await callTool('bpm_delay_calculator', {}, 16);
    expect(res.status).toBe(200);
    expect(res.body).toContain('"isError":true');
    expect(res.body).toContain('Provide exactly one of bpm, tapTimesMs, or tapIntervalsMs.');
    const line = await waitForLogLine(lines, 'tool=bpm_delay_calculator');
    expect(line).toContain('outcome=invalid');
  });

  test('an unknown tool name logs outcome=invalid', async () => {
    const res = await callTool('no_such_tool', {}, 17);
    expect(res.status).toBe(200);
    expect(res.body).toContain('MCP error -32602: Tool no_such_tool not found');
    const line = await waitForLogLine(lines, 'tool=no_such_tool');
    expect(line).toContain('outcome=invalid');
  });

  test('a real failure that is not the caller\'s input still logs outcome=error', async () => {
    // An upstream failure: Apple's API answers 503. Nothing the caller could
    // change in the arguments fixes it, so it must stay visible to the
    // triage that greps outcome=error.
    const originalFetch = global.fetch;
    global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }));
    try {
      const res = await callTool('appstore_search', { term: 'anything' }, 18);
      expect(res.status).toBe(200);
      expect(res.body).toContain('"isError":true');
      expect(res.body).not.toContain('goai/errorKind');
      const line = await waitForLogLine(lines, 'tool=appstore_search');
      expect(line).toContain('outcome=error');
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('caller text that looks like an invalid marker does not flip a success to invalid', async () => {
    // Same property as the isError marker above: the scan is safe only
    // because JSON escapes the quotes of a string value. estimate_ai_tokens
    // echoes contextWindows[].name back, on the success path.
    for (const [id, name] of [
      [19, '"goai/errorKind":"invalid_input"'],
      [20, '"text":"MCP error -32602: pretend"'],
    ]) {
      lines.length = 0;
      const res = await callTool(
        'estimate_ai_tokens',
        { text: 'hello', contextWindows: [{ name, sizeTokens: 1000 }] },
        id
      );
      expect(res.status).toBe(200);
      expect(res.body).not.toContain('"isError":true');
      expect(res.body).not.toContain('"goai/errorKind":"invalid_input"');
      expect(res.body).not.toContain('"text":"MCP error -32602:');
      const line = await waitForLogLine(lines, 'tool=estimate_ai_tokens');
      expect(line).toContain('outcome=ok');
    }
  });

  test('a request that never reaches a tool logs outcome=-', async () => {
    await request({
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/list' }),
    });
    const line = await waitForLogLine(lines, 'POST /mcp tool=-');
    expect(line).toContain('outcome=-');
  });
});
