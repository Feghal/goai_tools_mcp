'use strict';

// The canvas tools must refuse an oversized image from its HEADER, before
// loadImage() decodes it. loadImage() allocates the full bitmap first: a 446 KB
// 12000x12000 PNG cost 1.3-1.9 GB there, inside a 400 MB container, before the
// "image too large" check ever ran.
//
// The fixture is a real small PNG whose IHDR is rewritten to declare huge
// dimensions, so nothing here ever allocates a large bitmap. loadImage() is
// wrapped to count calls: the proof that a tool stopped at the header is that it
// answered with the dimensions and the limit WITHOUT calling the decoder.

jest.mock('@napi-rs/canvas', () => {
  const real = jest.requireActual('@napi-rs/canvas');
  return Object.assign({}, real, { loadImage: jest.fn((...args) => real.loadImage(...args)) });
});

const zlib = require('zlib');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const byteLimits = require('../utils/byteLimits');
const { generateAppIconSet } = require('../controllers/tools/app-icon');
const { generateFaviconSet } = require('../controllers/tools/favicon');
const { z } = require('zod');
const { renderScreenshots, LIMITS, inputShape } = require('../controllers/tools/screenshots');

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

// A valid 8x8 PNG with its IHDR width/height (and the IHDR CRC) rewritten.
function pngDeclaring(width, height) {
  const canvas = createCanvas(8, 8);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#336699';
  ctx.fillRect(0, 0, 8, 8);
  const png = Buffer.from(canvas.toBuffer('image/png'));
  // 8-byte signature, then IHDR: length(4) "IHDR"(4) width(4) height(4) ...(5) crc(4)
  expect(png.toString('latin1', 12, 16)).toBe('IHDR');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
  return png;
}

describe('peekDimensions', () => {
  test('reads width and height from the header without decoding', async () => {
    await expect(byteLimits.peekDimensions(pngDeclaring(12000, 12000))).resolves.toEqual({ width: 12000, height: 12000 });
  });

  test('a real image reports its real size', async () => {
    const png = createCanvas(40, 30).toBuffer('image/png');
    await expect(byteLimits.peekDimensions(png)).resolves.toEqual({ width: 40, height: 30 });
  });

  test('bytes that are not an image give null, never a throw', async () => {
    await expect(byteLimits.peekDimensions(Buffer.from('not an image at all'))).resolves.toBeNull();
    await expect(byteLimits.peekDimensions(Buffer.alloc(0))).resolves.toBeNull();
    await expect(byteLimits.peekDimensions(undefined)).resolves.toBeNull();
  });

  test('an SVG is not handed to the header reader', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    await expect(byteLimits.peekDimensions(svg)).resolves.toBeNull();
  });
});

describe('an image within the limits still reaches the decoder', () => {
  test('generate_favicon_set decodes a normal image', async () => {
    loadImage.mockClear();
    const png = createCanvas(64, 64).toBuffer('image/png').toString('base64');
    const result = await generateFaviconSet({ imageBase64: png });
    expect(result.error).toBeUndefined();
    expect(loadImage).toHaveBeenCalledTimes(1);
  });
});

describe('oversized images are refused from the header, before decoding', () => {
  const huge = () => pngDeclaring(12000, 12000).toString('base64');
  // Within the pixel budget, over the squaring tools' per-side bound.
  const strip = () => pngDeclaring(1, 30000).toString('base64');

  beforeEach(() => loadImage.mockClear());
  afterEach(() => expect(loadImage).not.toHaveBeenCalled());

  test('generate_app_icon_set: 12000x12000', async () => {
    const err = await generateAppIconSet({ imageBase64: huge(), variants: 'none' }).catch((e) => e);
    expect(err).toBeInstanceOf(byteLimits.ImageTooLargeError);
    expect(err.message).toMatch(/12000x12000/);
    expect(err.message).toMatch(new RegExp(`${byteLimits.MAX_SQUARE_SOURCE_SIDE}px-per-side limit`));
  });

  test('generate_app_icon_set: a 1x30000 strip', async () => {
    const err = await generateAppIconSet({ imageBase64: strip(), variants: 'none' }).catch((e) => e);
    expect(err).toBeInstanceOf(byteLimits.ImageTooLargeError);
    expect(err.message).toMatch(/1x30000/);
  });

  test('generate_favicon_set: 12000x12000', async () => {
    const result = await generateFaviconSet({ imageBase64: huge() });
    expect(result.invalid).toBe(true);
    expect(result.error).toMatch(/12000x12000/);
    expect(result.error).toMatch(new RegExp(`${byteLimits.MAX_SQUARE_SOURCE_SIDE}px-per-side limit`));
  });

  test('render_app_store_screenshot: 12000x12000', async () => {
    const input = z.object(inputShape).parse({ pages: [{ imageBase64: huge(), device: {} }] });
    const err = await renderScreenshots(input).catch((e) => e);
    expect(err).toBeInstanceOf(byteLimits.ImageTooLargeError);
    expect(err.message).toMatch(/pages\[0\]\.imageBase64/);
    expect(err.message).toMatch(/12000x12000/);
    expect(err.message).toMatch(new RegExp(`over this server's ${LIMITS.MAX_IMAGE_PIXELS}-pixel decode limit`));
  });
});
