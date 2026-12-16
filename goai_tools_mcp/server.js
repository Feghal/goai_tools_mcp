'use strict';
require('dotenv').config();

const express = require('express');
const { applySecurity } = require('./middleware/security');
const { accessLog } = require('./middleware/accessLog');
const mcpController = require('./controllers/mcpController');
const filesController = require('./controllers/filesController');
const outputStore = require('./utils/outputStore');
const byteLimits = require('./utils/byteLimits');
const fonts = require('./utils/fonts');

const app = express();
const PORT = process.env.PORT || 3000;

// Registered once, at boot, into @napi-rs/canvas's process-global font
// registry — every render_app_store_screenshot call afterward just
// references these families by name, exactly like the sibling controllers
// require utils/toolResult.js once instead of per request.
fonts.registerAll();

app.set('etag', false);

// Access log — registered FIRST so it also sees requests the security stack
// rejects (401 bad key, 403 CORS, 429 rate limited). Logged on 'finish', not
// before, so the real status code is what gets printed. See
// middleware/accessLog.js for how a POST /mcp request's tool name and
// outcome get attached before the response finishes.
app.use(accessLog);

// Rate limit, CORS policy, trusted-proxy hops and whether auth is on at all
// all come from the environment now — see middleware/security.js. Nothing
// about this box's limits should need a code change to retune.
applySecurity(app);

// The JSON body cap tracks utils/byteLimits.js's MAX_INPUT_BYTES (the
// base64-DECODED limit every file-taking tool enforces) plus room for
// base64's ~33% inflation and the surrounding JSON-RPC envelope. Derived
// from that module rather than re-reading the env var, so the two can never
// drift: whatever bound the tools enforce is the bound the parser allows.
const jsonLimitMb = Math.max(1, Math.ceil((byteLimits.MAX_INPUT_BYTES * 1.4) / 1e6));
app.use(express.json({ limit: `${jsonLimitMb}mb` }));

// Health check — public, unauthenticated even when MCP_API_KEY is set,
// curled by Dockerfile.prod's HEALTHCHECK every 30s exactly like every
// sibling.
app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'goai-tools-mcp', tools: mcpController.toolCount() });
});

// The MCP endpoint. POST carries every JSON-RPC message.
app.post('/mcp', (req, res) => {
  // No JSON-RPC batches. An array of N tools/call messages ran N tools while
  // every limit in front of this handler counted ONE request: nginx's limit_req
  // and limit_conn, the rate limiter above, and the access log (which printed
  // tool=- for it). The memory arithmetic in docker-compose.prod.yml assumes one
  // call per request. MCP dropped batching in its 2025-06-18 revision, so no
  // current client sends one; refusing here also keeps the answer independent of
  // what the SDK version in use happens to do with an array.
  if (Array.isArray(req.body)) {
    return res.status(400).json({
      jsonrpc: '2.0',
      error: { code: -32600, message: 'invalid_request: JSON-RPC batch requests are not supported; send one message per POST' },
      id: null,
    });
  }
  req.mcpToolName = extractToolName(req.body);
  // Only a tools/call has a verdict worth logging; everything else
  // (initialize, tools/list, notifications) is transport chatter.
  //
  // The verdict is NOT read back out of the response. A failed tool call and a
  // good one look the same from out here (200 either way), and the response
  // body is full of caller-controlled text (echoed plist keys, colour names,
  // file names), so any scan of those bytes can be steered by the caller.
  // Instead the registerTool wrapper in controllers/mcpController.js records
  // what each handler actually returned on req.mcpToolOutcome:
  //   ok       the call succeeded.
  //   error    the tool returned isError without the invalid_input marker (a
  //            crashed tool, an upstream failure, ffmpeg dying, the busy
  //            gate), or its result broke its own outputSchema (a server bug).
  //            This is the one abuse triage and the service watcher count as
  //            a real failure.
  //   invalid  the caller sent something unusable: a tool refusing its
  //            arguments (InputError, result _meta goai/errorKind
  //            invalid_input), or the SDK refusing them before the handler ran
  //            (unknown tool, schema validation; see middleware/accessLog.js).
  //            Same isError:true response for the client; separate in the log
  //            because directory scanners call every tool with empty
  //            arguments, and counting those as outcome=error would raise a
  //            false alert on any long scan while burying the failures that
  //            matter. When a failure is not clearly the caller's, it stays
  //            error.
  mcpController.handleMcpRequest(req, res).catch(() => {
    // Reaches here only if the controller's own catch could not answer at
    // all, i.e. nothing was written. Answer 500 so the request still ends and
    // the access log (which reads status >= 500 as outcome=error) sees it.
    if (!res.headersSent) res.status(500).end();
  });
});

// GET and DELETE on the MCP endpoint mean "open the server-initiated SSE
// stream" and "terminate this session". This server is stateless
// (sessionIdGenerator: undefined in mcpController.js) — there are no
// sessions to terminate and no server-initiated stream to offer, so the
// Streamable HTTP spec's answer for both is 405 with an Allow header, not
// the generic 404 they used to fall through to. A client that gets 404 here
// cannot tell "wrong URL" from "this transport feature isn't offered".
app.all('/mcp', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'DELETE') return next();
  res.set('Allow', 'POST, OPTIONS');
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'method_not_allowed: this server is stateless; use POST /mcp' },
    id: null,
  });
});

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
function extractToolName(body) {
  if (body && body.method === 'tools/call' && body.params && typeof body.params.name === 'string') {
    // This goes into the access log before the SDK has checked that the tool
    // exists, so it is caller-controlled text: a name with a newline in it would
    // otherwise write a forged log line. Real tool names are short identifiers.
    return TOOL_NAME.test(body.params.name) ? body.params.name : 'invalid-name';
  }
  return null;
}

// GET /files/:token — the download link a large/multi-file tool result
// points to. Public even when MCP_API_KEY is set; see the PUBLIC_PATHS note
// in middleware/security.js and utils/outputStore.js.
app.get('/files/:token', filesController.download);

outputStore.startSweeper();

// 404 handler
app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'not_found', path: req.originalUrl });
});

// Error handler. Honours err.status: a rejected CORS origin is a policy
// decision (403), not an internal failure, and reporting it as 500 both
// misleads the caller and buries a real 500 in the noise.
app.use((err, _req, res, _next) => {
  const status = Number(err && err.status) || 500;
  if (status >= 500) console.error('Server error:', err);
  const code = status === 500 ? 'internal_error' : (err && err.message) || 'request_rejected';
  res.status(status).json({ ok: false, error: code });
});

if (require.main === module) {
  // Boot-time configuration check. PUBLIC_BASE_URL being wrong or missing is
  // invisible at runtime — the tool call succeeds and the caller gets a link
  // that goes nowhere — so it has to fail here, before anything is serving,
  // rather than one large output later.
  try {
    outputStore.assertConfigured();
  } catch (err) {
    console.error(`FATAL: ${err.message}`);
    process.exit(1);
  }

  app.listen(PORT, () => {
    console.log(`goai-tools-mcp listening on ${PORT}`);
  });
}

module.exports = app;
