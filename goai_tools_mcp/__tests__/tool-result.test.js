'use strict';

const toolResult = require('../utils/toolResult');

describe('toolResult.invalid / fromError', () => {
  test('invalid() is an isError result with the same text shape as fail(), plus the kind marker', () => {
    expect(toolResult.invalid('bad field')).toEqual({
      content: [{ type: 'text', text: 'bad field' }],
      isError: true,
      _meta: { 'goai/errorKind': 'invalid_input' },
    });
  });

  test('fail() is unchanged: isError, no _meta', () => {
    expect(toolResult.fail('boom')).toEqual({
      content: [{ type: 'text', text: 'boom' }],
      isError: true,
    });
  });

  test('fromError(InputError) is invalid(); fromError(Error) is fail()', () => {
    expect(toolResult.fromError(new toolResult.InputError('bad field'))).toEqual(toolResult.invalid('bad field'));
    expect(toolResult.fromError(new Error('boom'))).toEqual(toolResult.fail('boom'));
    expect(toolResult.fromError(new Error('boom'))._meta).toBeUndefined();
  });

  test('InputError is an Error subclass that keeps its message and name', () => {
    const err = new toolResult.InputError('nope');
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('nope');
    expect(err.name).toBe('InputError');
  });
});
