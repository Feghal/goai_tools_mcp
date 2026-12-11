'use strict';

// The one place every tool handler's return value gets shaped into MCP
// content blocks, so 31 tool implementations cannot each invent their own
// answer to "what does a JSON result / an image / a downloadable file /
// an error actually look like on the wire".

// Plain structured data. `structuredContent` lets a client read the result
// as JSON directly; the text block is there for clients (and humans) that
// only render text content.
function ok(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

// A small image returned inline, base64-encoded in the response itself.
// Only for images already confirmed small enough — see
// utils/outputStore.js, which is where that decision is made.
function image(buffer, mimeType) {
  return {
    content: [{ type: 'image', data: buffer.toString('base64'), mimeType }],
  };
}

// A file too large (or a multi-file batch) to inline: a link to fetch it
// from GET /files/:token, plus a text block naming the byte size — the
// content block alone doesn't render a size anywhere a human would see it.
function resourceLink({ uri, name, mimeType, bytes }) {
  return {
    content: [
      { type: 'resource_link', uri, name, mimeType, description: `${bytes} bytes` },
      { type: 'text', text: `${name} (${bytes} bytes) — ${uri}` },
    ],
  };
}

// A tool-level failure (bad input, unsupported format, etc.) — distinct
// from an HTTP/transport error, which Express/the MCP SDK handle on their
// own. isError:true is how a client tells "the tool ran and reported a
// problem" apart from "the tool call itself is malformed".
function fail(message) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

// A refusal the CALLER can fix by changing the arguments: a missing or
// wrong-typed field, mutually exclusive fields, an out-of-range value, data
// that is malformed or not decodable. Thrown by tool code and turned into an
// invalid() result by fromError(). Anything that depends on server state, an
// upstream service, a library or runtime failure, or a bug stays a plain
// Error, and so stays outcome=error in the access log.
class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

// The same result a client gets from fail() — isError:true and the same text
// — plus a `_meta` kind so the outcome recorder in controllers/mcpController.js can tell "the caller sent
// something unusable" (outcome=invalid) from "the tool broke" (outcome=error).
// `_meta` is the MCP result field reserved for exactly this kind of
// out-of-band annotation; clients that ignore it see no difference.
function invalid(message) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
    _meta: { 'goai/errorKind': 'invalid_input' },
  };
}

// What every tool handler's catch block returns: an InputError becomes
// invalid(), anything else stays fail().
function fromError(err) {
  return err instanceof InputError ? invalid(err.message) : fail(err.message);
}

module.exports = { ok, image, resourceLink, fail, invalid, fromError, InputError };
