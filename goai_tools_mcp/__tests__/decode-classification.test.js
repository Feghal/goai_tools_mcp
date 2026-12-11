'use strict';

// An image that will not decode is the caller's problem only if what they
// sent is not an image at all. If it carries a real image signature and the
// decoder still fails, the failure is the library's or ours, and has to stay
// visible to triage as outcome=error. Driven through the real HTTP app so the
// schema, the handler and the access log are all in play.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const app = require('../server');
const outputStore = require('../utils/outputStore');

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

function callTool(name, args, id = 1) {
  const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        port, path: '/mcp', method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

const TEXT = Buffer.from('string').toString('base64');
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BAD_PNG = Buffer.concat([PNG_SIG, Buffer.from('this is not a real png body at all')]).toString('base64');

let lines;
let logSpy;
beforeEach(() => {
  lines = [];
  logSpy = jest.spyOn(console, 'log').mockImplementation((l) => { if (typeof l === 'string') lines.push(l); });
});
afterEach(() => logSpy.mockRestore());

async function outcomeOf(tool) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const hit = lines.find((l) => l.includes(`tool=${tool} `));
    if (hit) return hit.match(/outcome=(\S+)/)[1];
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no log line for ${tool}`);
}

const SITES = [
  ['resize_images', (b64) => ({ images: [{ name: 'a.png', imageBase64: b64 }], preset: 'og' }), /could not be read as an image/],
  ['generate_app_icon_set', (b64) => ({ imageBase64: b64 }), /could not be read as an image/],
  ['render_app_store_screenshot', (b64) => ({ pages: [{ imageBase64: b64 }], size: '6.9' }), /not a decodable image/],
  ['generate_favicon_set', (b64) => ({ imageBase64: b64 }), /could not be read as an image/],
  ['image_compress', (b64) => ({ imageBase64: b64, format: 'jpeg' }), /./],
];

describe.each(SITES)('%s', (tool, args, message) => {
  test('bytes that are not an image at all log outcome=invalid, with the same message', async () => {
    const body = await callTool(tool, args(TEXT));
    expect(body).toContain('"isError":true');
    expect(body).toMatch(message);
    expect(await outcomeOf(tool)).toBe('invalid');
  });

  test('a real image signature that still fails to decode logs outcome=error, with the same message', async () => {
    const body = await callTool(tool, args(BAD_PNG));
    expect(body).toContain('"isError":true');
    expect(body).toMatch(message);
    expect(body).not.toContain('goai/errorKind');
    expect(await outcomeOf(tool)).toBe('error');
  });
});

describe('strip_image_metadata', () => {
  test('bytes that are not an image at all log outcome=invalid', async () => {
    const body = await callTool('strip_image_metadata', { image_base64: TEXT });
    expect(body).toContain('"isError":true');
    expect(await outcomeOf('strip_image_metadata')).toBe('invalid');
  });

  test('a JPEG signature whose segments cannot be walked is not blamed on the caller', async () => {
    // FF D8 FF E1, an APP1 segment claiming 65535 bytes, then "Exif" and nothing:
    // stripMetadata throws on it (the tool's own "broken" case).
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0x45, 0x78, 0x69, 0x66, 0, 0]).toString('base64');
    const body = await callTool('strip_image_metadata', { image_base64: jpeg });
    expect(body).toContain('That file could not be read as an image.');
    expect(await outcomeOf('strip_image_metadata')).toBe('error');
  });
});

describe('convert_video_to_gif probe', () => {
  // ffmpeg-static is swapped for a script that behaves the way we want, so the
  // probe sees exactly "ffmpeg looked and found no video" versus "ffmpeg was
  // killed or timed out" without needing a real video or a real crash.
  let dir;
  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goai-fake-ffmpeg-')); });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function probeWith(script) {
    const bin = path.join(dir, `ffmpeg-${Math.random().toString(36).slice(2)}.sh`);
    fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    let probeVideo;
    jest.isolateModules(() => {
      jest.doMock('ffmpeg-static', () => bin);
      ({ probeVideo } = require('../controllers/tools/video-gif'));
    });
    jest.dontMock('ffmpeg-static');
    return probeVideo;
  }

  // isolateModules loads a second copy of toolResult, so instanceof against
  // this file's InputError would compare two different classes; the name is
  // what tells an InputError from a plain Error here.
  const isInputError = (e) => e instanceof Error && e.name === 'InputError';

  test('a normal exit that printed no video stream is the caller\'s input', async () => {
    const probeVideo = probeWith('echo "x: Invalid data found when processing input" 1>&2\nexit 1');
    const err = await probeVideo(path.join(dir, 'in.mp4'), 5000).catch((e) => e);
    expect(isInputError(err)).toBe(true);
    expect(err.message).toMatch(/^That file could not be read as a video \(no decodable video stream found\)\. ffmpeg said: /);
  });

  test('ffmpeg killed by a signal is not blamed on the caller', async () => {
    const probeVideo = probeWith('kill -KILL $$');
    const err = await probeVideo(path.join(dir, 'in.mp4'), 5000).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(isInputError(err)).toBe(false);
    expect(err.message).toMatch(/^That file could not be read as a video \(no decodable video stream found\)\. ffmpeg said: /);
  });

  test('ffmpeg timing out is not blamed on the caller', async () => {
    const probeVideo = probeWith('exec sleep 5');
    const err = await probeVideo(path.join(dir, 'in.mp4'), 200).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(isInputError(err)).toBe(false);
  });
});

describe('error names are unchanged by the InputError base class', () => {
  // Before the change these were a plain Error (or an empty subclass of one),
  // so err.name was 'Error'. They are InputErrors now but must report that.
  const { InputError } = require('../utils/toolResult');

  test('badHexError', () => {
    const { checkContrast } = require('../controllers/tools/contrast');
    let err;
    try { checkContrast({ foreground: 'zzz', background: '#ffffff' }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(InputError);
    expect(err.name).toBe('Error');
  });

  test('tooLarge', async () => {
    const { renderScreenshots } = require('../controllers/tools/screenshots');
    const err = await renderScreenshots({ pages: Array.from({ length: 500 }, () => ({})), size: '6.9' }).catch((e) => e);
    expect(err).toBeInstanceOf(InputError);
    expect(err.message).toMatch(/^render_app_store_screenshot limit exceeded: pages = 500 entries/);
    expect(err.name).toBe('Error');
  });

  test('PlistTooDeepError', () => {
    const { PlistTooDeepError } = require('../controllers/tools/mobileprovision');
    const err = new PlistTooDeepError('plist nesting exceeded');
    expect(err).toBeInstanceOf(InputError);
    expect(err.name).toBe('Error');
    expect(err.message).toBe('plist nesting exceeded');
  });
});

describe('an output-store failure is returned as is, never dropped into a success', () => {
  test('generate_favicon_set: every tool that spreads emitBinaryOutput content', async () => {
    const toolResult = require('../utils/toolResult');
    const sharp = require('sharp');
    jest.spyOn(outputStore, 'emitBinaryOutput').mockReturnValue(toolResult.fail('could not store the generated file: disk full'));
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#f00' } }).png().toBuffer();
    const body = await callTool('generate_favicon_set', { imageBase64: png.toString('base64') });
    expect(body).toContain('"isError":true');
    expect(body).toContain('could not store the generated file');
    expect(await outcomeOf('generate_favicon_set')).toBe('error');
    outputStore.emitBinaryOutput.mockRestore();
  });
});
