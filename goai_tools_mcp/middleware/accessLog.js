'use strict';

// Logged on response 'finish', not before next() — so a request the security
// stack rejects (401 bad key, 403 CORS, 429 rate limited) is still logged
// with its real status code, matching the sibling services' logger.
//
// Every HTTP request to this service looks identical from the outside
// (POST /mcp), unlike a REST API with one path per capability, and so does
// every response: a tool that failed still answers 200. The tool name comes
// from the JSON-RPC body, which server.js reads and stashes on the request
// (req.mcpToolName). The verdict, req.mcpToolOutcome (ok|error|invalid), is
// recorded by the registerTool wrapper in controllers/mcpController.js from
// what the handler actually returned. It is never read back out of the
// response bytes, which contain caller-controlled text. This logger reads
// whatever is there, defaulting to '-' for the health check and any request
// that never reached a tool call.
function accessLog(req, res, next) {
  res.on('finish', () => {
    const userId = req.headers['x-user-id'];
    const user = typeof userId === 'string' && userId.trim() ? userId.trim() : '-';
    const tool = req.mcpToolName || '-';
    // No recorded outcome means no handler ran: the SDK refused the call
    // itself, either an unknown tool or arguments that fail the input schema.
    // Both are the caller's doing, so invalid; so is a 4xx from the transport
    // (a 406 for an Accept header without text/event-stream, a 400 for a
    // malformed JSON-RPC envelope). Only a 5xx, which the controller's catch
    // answers with, is ours.
    const failedOutright = res.statusCode >= 500;
    const outcome = req.mcpToolName ? req.mcpToolOutcome || (failedOutright ? 'error' : 'invalid') : '-';
    const line = `${res.statusCode} ${req.method} ${req.path} tool=${tool} outcome=${outcome} ip=${req.ip} user=${user}`;
    console.log(line);
  });
  next();
}

module.exports = { accessLog };
