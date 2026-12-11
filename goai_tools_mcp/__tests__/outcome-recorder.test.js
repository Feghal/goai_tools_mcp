'use strict';

// The recorder that feeds the access log must be a pure observer: it decides
// what to log from the handler's result, and it can never change that result
// or turn a good call into a client-visible failure.

const { z } = require('zod');
const { recordOutcomes, classifyResult } = require('../controllers/mcpController');


async function run(config, handler, ...args) {
  const req = {};
  let wrapped;
  const server = { registerTool: (_n, _c, h) => { wrapped = h; } };
  recordOutcomes(server, req);
  server.registerTool('t', config, handler);
  const out = await wrapped(...args);
  return { req, out };
}

const schema = { a: z.string() };

describe('recordOutcomes', () => {
  test.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'ok'],
    ['a number', 5],
  ])('a handler that returns %s records error, with or without an output schema', async (_n, value) => {
    for (const config of [{ outputSchema: schema }, {}]) {
      const { req, out } = await run(config, async () => value);
      expect(out).toBe(value); // handed back unchanged; the SDK shapes its own answer
      expect(req.mcpToolOutcome).toBe('error');
    }
  });

  test('a good result records ok and is returned as the very same object', async () => {
    const result = { content: [], structuredContent: { a: 'x' } };
    const { req, out } = await run({ outputSchema: schema }, async () => result);
    expect(out).toBe(result);
    expect(req.mcpToolOutcome).toBe('ok');
  });

  test('if the output-schema check itself throws, it records error and still returns the result unchanged', async () => {
    const result = { content: [], structuredContent: { a: 'x' } };
    const exploding = { safeParse: () => { throw new Error('check blew up'); } };
    const { req, out } = await run({ outputSchema: exploding }, async () => result);
    expect(out).toBe(result); // never turned into a client-visible failure
    expect(req.mcpToolOutcome).toBe('error');
  });

  test('a handler that throws still records and still rethrows', async () => {
    const { InputError } = require('../utils/toolResult');
    const boom = new InputError('bad');
    const req = {};
    let wrapped;
    const server = { registerTool: (_n, _c, h) => { wrapped = h; } };
    recordOutcomes(server, req);
    server.registerTool('t', {}, async () => { throw boom; });
    await expect(wrapped()).rejects.toBe(boom);
    expect(req.mcpToolOutcome).toBe('invalid');
  });

  test('classifyResult treats a non-object as error', () => {
    expect(classifyResult({}, undefined)).toBe('error');
  });
});
