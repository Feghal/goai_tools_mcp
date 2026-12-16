'use strict';

const http = require('http');
const app = require('../server');
const outputStore = require('../utils/outputStore');
const toolResult = require('../utils/toolResult');
const heavyGate = require('../utils/heavyGate');
const { SemaphoreBusyError } = require('../utils/semaphore');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const sharp = require('sharp');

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

// The outcome is recorded from what each tool handler actually returned (see
// recordOutcomes in controllers/mcpController.js), never by scanning response
// bytes: those bytes contain caller-controlled text.
function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// A real, valid provisioning profile whose Entitlements dict carries the
// given raw XML, so the caller's own keys are echoed into the response as
// JSON object keys, which is the one place caller text is NOT escaped.
function profileBase64(entitlementXml) {
  const plist =
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
    '<key>Name</key><string>MyApp</string><key>AppIDName</key><string>XC MyApp</string>' +
    '<key>TeamName</key><string>Acme</string>' +
    '<key>TeamIdentifier</key><array><string>TEAM1234</string></array>' +
    '<key>UUID</key><string>11111111-2222-3333-4444-555555555555</string>' +
    '<key>Platform</key><array><string>ios</string></array>' +
    `<key>CreationDate</key><date>${new Date(Date.now() - 86400000).toISOString()}</date>` +
    `<key>ExpirationDate</key><date>${new Date(Date.now() + 200 * 86400000).toISOString()}</date>` +
    '<key>TimeToLive</key><integer>365</integer>' +
    `<key>Entitlements</key><dict>${entitlementXml}</dict>` +
    '<key>DeveloperCertificates</key><array><data>AAAA</data></array>' +
    '</dict></plist>';
  return Buffer.from('\x30\x82JUNK' + plist + 'JUNK\x00', 'utf8').toString('base64');
}

describe('access log outcome', () => {
  let lines;
  let spy;

  beforeEach(() => {
    lines = [];
    spy = jest.spyOn(console, 'log').mockImplementation((line) => {
      if (typeof line === 'string') lines.push(line);
    });
  });

  afterEach(() => {
    spy.mockRestore();
    jest.restoreAllMocks();
  });

  const outcomeFor = async (tool) => (await waitForLogLine(lines, `tool=${tool}`)).match(/outcome=(\S+)/)[1];

  test('a tool refusing its arguments because of a bad colour logs outcome=invalid', async () => {
    // handleMcpRequest RESOLVES for this: the tool ran, and said no. A bad
    // colour is the caller's input (contrast.js badHexError is an InputError).
    const res = await callTool('check_contrast', { foreground: 'zzz', background: '#ffffff' }, 11);
    expect(res.status).toBe(200);
    expect(res.body).toContain('"isError":true');
    expect(await outcomeFor('check_contrast')).toBe('invalid');
  });

  test('a tool call that succeeds logs outcome=ok', async () => {
    const res = await callTool('check_contrast', { foreground: '#111111', background: '#ffffff' }, 12);
    expect(res.status).toBe(200);
    expect(res.body).not.toContain('"isError":true');
    expect(await outcomeFor('check_contrast')).toBe('ok');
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

  test('an SDK schema rejection (-32602, empty arguments) logs outcome=invalid', async () => {
    const res = await callTool('check_contrast', {}, 15);
    expect(res.status).toBe(200);
    expect(res.body).toContain('MCP error -32602:');
    expect(await outcomeFor('check_contrast')).toBe('invalid');
  });

  test('a tool\'s own refusal of its arguments logs outcome=invalid', async () => {
    const res = await callTool('bpm_delay_calculator', {}, 16);
    expect(res.body).toContain('Provide exactly one of bpm, tapTimesMs, or tapIntervalsMs.');
    expect(await outcomeFor('bpm_delay_calculator')).toBe('invalid');
  });

  test('an unknown tool name logs outcome=invalid', async () => {
    const res = await callTool('no_such_tool', {}, 17);
    expect(res.body).toContain('MCP error -32602: Tool no_such_tool not found');
    expect(await outcomeFor('no_such_tool')).toBe('invalid');
  });

  test('a real failure that is not the caller\'s input (upstream 503) logs outcome=error', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }));
    try {
      const res = await callTool('appstore_search', { term: 'anything' }, 18);
      expect(res.body).toContain('"isError":true');
      expect(res.body).not.toContain('goai/errorKind');
      expect(await outcomeFor('appstore_search')).toBe('error');
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Caller text echoed into a SUCCESSFUL result must never change the
  // outcome. Plist keys become JSON object keys (unescaped), so each of these
  // would have matched the old byte scan.
  test.each([
    ['isError', '<key>isError</key><true/>'],
    ['goai/errorKind', '<key>goai/errorKind</key><string>invalid_input</string>'],
    ['text', '<key>text</key><string>MCP error -32602: x</string>'],
  ])('a successful inspect_mobileprovision whose plist has the key %s logs outcome=ok', async (_n, xml) => {
    const res = await callTool('inspect_mobileprovision', { base64: profileBase64(xml) }, 30);
    expect(res.status).toBe(200);
    // the forged text really is in the body as a raw key...
    expect(res.body).toContain(xml.includes('isError') ? '"isError":true' : xml.includes('errorKind') ? '"goai/errorKind":"invalid_input"' : '"text":"MCP error -32602: x"');
    // ...and the call really succeeded
    expect(res.body).toContain('"ok":true');
    expect(await outcomeFor('inspect_mobileprovision')).toBe('ok');
  });

  test('a tool whose structuredContent breaks its own outputSchema logs outcome=error', async () => {
    // A server-side bug: the SDK answers -32602 "Output validation error",
    // which must not be mistaken for the caller's bad input.
    const realOk = toolResult.ok;
    jest.spyOn(toolResult, 'ok').mockImplementation((data) => ({ ...realOk(data), structuredContent: { bogus: 1 } }));
    const res = await callTool('check_contrast', { foreground: '#111111', background: '#ffffff' }, 31);
    expect(res.body).toContain('Output validation error');
    expect(await outcomeFor('check_contrast')).toBe('error');
  });

  test('a tools/call the transport refuses for its Accept header (406) logs outcome=invalid', async () => {
    // The client's own mistake: it did not offer text/event-stream. No handler runs.
    const res = await request({
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 40, method: 'tools/call',
        params: { name: 'check_contrast', arguments: { foreground: '#111111', background: '#ffffff' } },
      }),
    });
    expect(res.status).toBe(406);
    expect(await outcomeFor('check_contrast')).toBe('invalid');
  });

  test('a malformed JSON-RPC envelope that still names a tool (400) logs outcome=invalid', async () => {
    // Recognisable as tools/call with a name, but no "jsonrpc" member.
    const res = await request({
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ id: 41, method: 'tools/call', params: { name: 'check_contrast', arguments: {} } }),
    });
    expect(res.status).toBe(400);
    expect(await outcomeFor('check_contrast')).toBe('invalid');
  });

  test('the controller\'s own 500 path logs outcome=error', async () => {
    jest.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockRejectedValue(new Error('transport blew up'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await callTool('check_contrast', { foreground: '#111111', background: '#ffffff' }, 32);
    expect(res.status).toBe(500);
    expect(await outcomeFor('check_contrast')).toBe('error');
    expect(errSpy).toHaveBeenCalled();
  });

  test('a refused heavy-gate admission (busy) logs outcome=error', async () => {
    jest.spyOn(heavyGate, 'withHeavyGate').mockRejectedValue(new SemaphoreBusyError());
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toBuffer();
    const res = await callTool(
      'image_compress',
      { imageBase64: png.toString('base64'), format: 'jpeg', quality: 80, maxDimension: 8 },
      33
    );
    expect(res.body).toContain('"isError":true');
    expect(res.body).toContain(heavyGate.busyMessage('image_compress'));
    expect(await outcomeFor('image_compress')).toBe('error');
  });

  test('an output-store failure that a tool would otherwise swallow logs outcome=error, not ok', async () => {
    jest.spyOn(outputStore, 'emitBinaryOutput').mockReturnValue(toolResult.fail('could not store the generated file: disk full'));
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toBuffer();
    const res = await callTool(
      'image_compress',
      { imageBase64: png.toString('base64'), format: 'jpeg', quality: 80, maxDimension: 8 },
      34
    );
    expect(res.body).toContain('"isError":true');
    expect(res.body).toContain('could not store the generated file');
    expect(await outcomeFor('image_compress')).toBe('error');
  });
});

describe('JSON-RPC batches', () => {
  // One POST carrying an array of N tools/call messages ran N tools while every
  // limit (nginx limit_req/limit_conn, the Express rate limiter, the access log)
  // counted one request. MCP removed batching in the 2025-06-18 revision, so
  // nothing legitimate depends on it.
  const call = (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'bmi_body_fat', arguments: {} } });
  const post = (body) => request({
    method: 'POST',
    path: '/mcp',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });

  test('an array body is refused with 400 and a JSON-RPC error, and no tool runs', async () => {
    const handle = jest.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest');
    try {
      const res = await post([call(1), call(2), call(3)]);
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body);
      expect(parsed).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
      expect(parsed.error.message).toMatch(/batch/i);
      expect(handle).not.toHaveBeenCalled();
    } finally {
      handle.mockRestore();
    }
  });

  test('an empty array and a one-element array are refused too', async () => {
    expect((await post([])).status).toBe(400);
    expect((await post([call(1)])).status).toBe(400);
  });

  test('a single message still goes through', async () => {
    const res = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(200);
    expect(res.body).toMatch(/"tools"/);
  });
});

describe('access log: tool name', () => {
  test('a tool name carrying a newline cannot forge a log line', async () => {
    const lines = [];
    const spy = jest.spyOn(console, 'log').mockImplementation((l) => lines.push(String(l)));
    try {
      await callTool('nope\n200 POST /mcp tool=forged outcome=ok', {});
      await waitForLogLine(lines, 'tool=invalid-name');
      expect(lines.join('\n')).not.toMatch(/tool=forged/);
      expect(lines.every((l) => !l.includes('\n'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
