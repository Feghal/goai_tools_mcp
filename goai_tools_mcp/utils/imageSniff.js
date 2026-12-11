'use strict';

// Does this buffer START like an image file? Magic bytes only; nothing is
// decoded, so it is free and cannot itself fail on hostile input.
//
// Used where an image decoder has just thrown and the access log has to
// decide whose fault that was. Bytes with no image signature at all (the
// string "string", a JSON document, a zip) are the caller's input: invalid.
// Bytes that DO carry an image signature and still failed to decode point at
// the library or this server, and have to stay visible as outcome=error, so
// "it threw" alone is never enough to call an input invalid.

const HEIF_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'avif', 'avis',
]);

function looksLikeImage(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) return false;
  const n = buf.length;
  if (n < 4) return false;
  const at = (i) => buf[i];
  const ascii = (from, to) => Buffer.from(buf.subarray(from, to)).toString('latin1');

  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return true; // JPEG
  if (n >= 8 && at(0) === 0x89 && ascii(1, 4) === 'PNG' && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return true; // PNG
  if (n >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return true; // GIF
  if (n >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return true; // WebP
  if (n >= 12 && ascii(4, 8) === 'ftyp' && HEIF_BRANDS.has(ascii(8, 12))) return true; // HEIC / HEIF / AVIF
  if ((at(0) === 0x49 && at(1) === 0x49 && at(2) === 0x2a && at(3) === 0x00) ||
      (at(0) === 0x4d && at(1) === 0x4d && at(2) === 0x00 && at(3) === 0x2a)) return true; // TIFF
  if (n >= 8 && at(0) === 0x42 && at(1) === 0x4d) return true; // BMP
  return false;
}

module.exports = { looksLikeImage };
