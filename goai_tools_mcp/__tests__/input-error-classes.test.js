'use strict';

// The caller-input errors that are NOT plain `throw new Error` sites: a
// helper that builds the error, or a named class. Each is decided entirely
// by the caller's arguments, so each must reach the client as an invalid_input
// result (same text, same isError) and keep its class, name and fields.

const sharp = require('sharp');
const byteLimits = require('../utils/byteLimits');
const { InputError } = require('../utils/toolResult');

const KIND = { 'goai/errorKind': 'invalid_input' };

function handlerFor(modulePath, toolName) {
  const tools = {};
  require(modulePath).register({ registerTool: (name, _def, handler) => { tools[name] = handler; } });
  return tools[toolName];
}

describe('caller-input errors are InputErrors and keep their identity', () => {
  test('byteLimits classes are InputError subclasses with unchanged name, message and fields', () => {
    expect(typeof InputError).toBe('function');
    const tooBig = new byteLimits.InputTooLargeError(10, 5);
    expect(tooBig).toBeInstanceOf(InputError);
    expect(tooBig).toBeInstanceOf(byteLimits.InputTooLargeError);
    expect(tooBig.name).toBe('InputTooLargeError');
    expect(tooBig.message).toBe('input is 10 bytes, over the 5 byte limit');
    expect([tooBig.actualBytes, tooBig.limitBytes]).toEqual([10, 5]);

    const imgBig = new byteLimits.ImageTooLargeError('too many pixels');
    expect(imgBig).toBeInstanceOf(InputError);
    expect(imgBig).toBeInstanceOf(byteLimits.ImageTooLargeError);
    expect(imgBig.name).toBe('ImageTooLargeError');
    expect(imgBig.message).toBe('too many pixels');
  });
});

describe('the tool result carries the invalid_input marker', () => {
  test('contrast badHexError: check_contrast with an unreadable colour', async () => {
    const res = await handlerFor('../controllers/tools/contrast', 'check_contrast')({ foreground: 'zzz', background: '#ffffff' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toBe('foreground: "zzz" is not a colour this tool can read. Use a hex value like #1a2b3c.');
    expect(res._meta).toEqual(KIND);
  });

  test('screenshots tooLarge: too many pages', async () => {
    const pages = Array.from({ length: 500 }, () => ({}));
    const res = await handlerFor('../controllers/tools/screenshots', 'render_app_store_screenshot')({ pages, size: '6.9' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/^render_app_store_screenshot limit exceeded: pages = 500 entries, limit /);
    expect(res._meta).toEqual(KIND);
  });

  test('byteLimits.InputTooLargeError: an oversized image_compress input', async () => {
    const imageBase64 = 'A'.repeat(Math.ceil((byteLimits.MAX_INPUT_BYTES * 4) / 3) + 1000);
    const res = await handlerFor('../controllers/tools/compress', 'image_compress')({
      imageBase64, format: 'jpeg', quality: 80, maxDimension: 1000,
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/^input is \d+ bytes, over the \d+ byte limit$/);
    expect(res._meta).toEqual(KIND);
  });

  test('byteLimits.ImageTooLargeError: a tiny file that decodes to too many pixels', async () => {
    const side = Math.ceil(Math.sqrt(byteLimits.MAX_DECODED_PIXELS)) + 10;
    const png = await sharp({ create: { width: side, height: side, channels: 3, background: '#fff' } })
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect(png.length).toBeLessThan(byteLimits.MAX_INPUT_BYTES);
    const res = await handlerFor('../controllers/tools/compress', 'image_compress')({
      imageBase64: png.toString('base64'), format: 'jpeg', quality: 80, maxDimension: 1000,
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/pixel decode limit/);
    expect(res._meta).toEqual(KIND);
  });

  test('mobileprovision PlistTooDeepError: a plist nested past the depth cap', async () => {
    const depth = 150;
    const xml = '<?xml version="1.0"?><plist>' + '<dict><key>k</key>'.repeat(depth) + '<string>x</string>' + '</dict>'.repeat(depth) + '</plist>';
    const res = await handlerFor('../controllers/tools/mobileprovision', 'inspect_mobileprovision')({
      base64: Buffer.from(xml).toString('base64'),
    });
    expect(res.isError).toBe(true);
    expect(res._meta).toEqual(KIND);
  });
});
