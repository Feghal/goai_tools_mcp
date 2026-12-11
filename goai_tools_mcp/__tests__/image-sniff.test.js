'use strict';

const { looksLikeImage } = require('../utils/imageSniff');

const b = (...bytes) => Buffer.from(bytes);
const ascii = (s) => Buffer.from(s, 'latin1');
const ftyp = (brand) => Buffer.concat([b(0, 0, 0, 24), ascii('ftyp'), ascii(brand), Buffer.alloc(12)]);

describe('looksLikeImage: magic bytes only, no decoding', () => {
  test.each([
    ['JPEG', b(0xff, 0xd8, 0xff, 0xe0, 0, 0)],
    ['PNG', Buffer.concat([b(0x89), ascii('PNG\r\n'), b(0x1a, 0x0a), Buffer.alloc(8)])],
    ['GIF87a', ascii('GIF87a....')],
    ['GIF89a', ascii('GIF89a....')],
    ['WebP', Buffer.concat([ascii('RIFF'), b(1, 2, 3, 4), ascii('WEBPVP8 ')])],
    ['HEIC', ftyp('heic')],
    ['HEIF mif1', ftyp('mif1')],
    ['AVIF', ftyp('avif')],
    ['TIFF little-endian', b(0x49, 0x49, 0x2a, 0x00, 0, 0)],
    ['TIFF big-endian', b(0x4d, 0x4d, 0x00, 0x2a, 0, 0)],
    ['BMP', ascii('BM......')],
  ])('%s is an image', (_n, buf) => {
    expect(looksLikeImage(buf)).toBe(true);
  });

  test.each([
    ['plain text', ascii('string')],
    ['empty', Buffer.alloc(0)],
    ['one byte', b(0xff)],
    ['RIFF that is not WebP (WAV)', Buffer.concat([ascii('RIFF'), b(1, 2, 3, 4), ascii('WAVEfmt ')])],
    ['an mp4 video (ftyp isom)', ftyp('isom')],
    ['a zip', ascii('PK\x03\x04....')],
    ['JSON', ascii('{"a":1}')],
  ])('%s is not an image', (_n, buf) => {
    expect(looksLikeImage(buf)).toBe(false);
  });

  test('non-buffers are not images', () => {
    expect(looksLikeImage(null)).toBe(false);
    expect(looksLikeImage(undefined)).toBe(false);
    expect(looksLikeImage('string')).toBe(false);
  });
});
