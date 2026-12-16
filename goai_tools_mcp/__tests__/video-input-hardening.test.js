'use strict';

// convert_video_to_gif hands caller-supplied bytes to ffmpeg. Left to itself
// ffmpeg picks the demuxer from the content, and several of its demuxers are
// not video containers at all but lists of OTHER files to open: an HLS or
// ffconcat playlist naming an absolute path on this server was demuxed and
// transcoded back to the caller. These tests pin the three bounds that stop
// that: only real video containers are accepted, ffmpeg is told which demuxer
// to use and may only open plain files, and a source frame larger than 4K is
// refused before any frame is decoded.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const toolResult = require('../utils/toolResult');
const {
  convertVideoToGif, sniffContainer, inputArgs, MAX_SOURCE_PIXELS,
} = require('../controllers/tools/video-gif');

let tmpDir;
let mp4; let webm; let mov; let tsPath; let overs;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-hardening-'));
  const make = (name, filter, extra = []) => {
    const p = path.join(tmpDir, name);
    execFileSync(ffmpegPath, ['-y', '-f', 'lavfi', '-i', filter, '-pix_fmt', 'yuv420p', ...extra, p], { stdio: 'pipe' });
    return p;
  };
  mp4 = fs.readFileSync(make('clip.mp4', 'testsrc=duration=1:size=160x120:rate=10'));
  mov = fs.readFileSync(make('clip.mov', 'testsrc=duration=1:size=160x120:rate=10'));
  webm = fs.readFileSync(make('clip.webm', 'testsrc=duration=1:size=160x120:rate=10', ['-c:v', 'libvpx', '-b:v', '200k']));
  // A local media file an attacker would point a playlist at.
  tsPath = make('secret.ts', 'testsrc=duration=1:size=160x120:rate=10');
  // Just over 4K UHD, two frames.
  overs = fs.readFileSync(make('overs.mp4', 'color=c=gray:duration=0.2:size=3848x2168:rate=10', ['-preset', 'ultrafast']));
}, 120000);

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const args = (buf, extra) => Object.assign({
  videoBase64: buf.toString('base64'), mimeType: 'video/mp4', startSeconds: 0, endSeconds: 1,
  size: 240, fps: 10, colours: 64, speed: 1, motion: 'once', format: 'gif',
}, extra);

describe('sniffContainer', () => {
  test('MP4 and MOV are the ISO base media demuxer', () => {
    expect(sniffContainer(mp4)).toBe('mov');
    expect(sniffContainer(mov)).toBe('mov');
  });
  test('WebM/Matroska is the matroska demuxer', () => {
    expect(sniffContainer(webm)).toBe('matroska');
  });
  test('playlists, text, images and empty input are not video containers', () => {
    expect(sniffContainer(Buffer.from('#EXTM3U\n#EXTINF:1,\n/etc/hostname\n'))).toBeNull();
    expect(sniffContainer(Buffer.from('ffconcat version 1.0\nfile /etc/hostname\n'))).toBeNull();
    expect(sniffContainer(Buffer.from('GIF89a' + 'x'.repeat(32)))).toBeNull();
    expect(sniffContainer(Buffer.alloc(0))).toBeNull();
    expect(sniffContainer(undefined)).toBeNull();
  });
});

describe('inputArgs', () => {
  test('forces the demuxer and limits ffmpeg to plain files, before -i', () => {
    const a = inputArgs('mov', '/tmp/x/input.mp4');
    expect(a.slice(-2)).toEqual(['-i', '/tmp/x/input.mp4']);
    expect(a.join(' ')).toContain('-f mov');
    expect(a.join(' ')).toContain('-protocol_whitelist file');
  });
});

describe('convert_video_to_gif input', () => {
  test('an HLS playlist pointing at a local media file is refused as invalid input', async () => {
    const playlist = Buffer.from(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1,\n${tsPath}\n#EXT-X-ENDLIST\n`);
    const err = await convertVideoToGif(args(playlist)).catch((e) => e);
    expect(err).toBeInstanceOf(toolResult.InputError);
    expect(err.message).toMatch(/MP4, MOV, 3GP, WebM or MKV/);
  }, 60000);

  test('an ffconcat list is refused the same way', async () => {
    const list = Buffer.from(`ffconcat version 1.0\nfile '${tsPath}'\n`);
    const err = await convertVideoToGif(args(list)).catch((e) => e);
    expect(err).toBeInstanceOf(toolResult.InputError);
  }, 60000);

  test('MP4, MOV and WebM still convert', async () => {
    for (const [buf, mimeType] of [[mp4, 'video/mp4'], [mov, 'video/quicktime'], [webm, 'video/webm']]) {
      const result = await convertVideoToGif(args(buf, { mimeType }));
      expect(result.buffer.subarray(0, 6).toString('latin1')).toBe('GIF89a');
    }
  }, 120000);

  test('a source frame over 4K is refused before decoding, naming its size', async () => {
    expect(3848 * 2168).toBeGreaterThan(MAX_SOURCE_PIXELS);
    const err = await convertVideoToGif(args(overs, { endSeconds: 0.3 })).catch((e) => e);
    expect(err).toBeInstanceOf(toolResult.InputError);
    expect(err.message).toMatch(/3848x2168/);
  }, 60000);
});

describe('mp4/webm output is probed with its own container', () => {
  // The finished file is read back for its duration. That probe goes through
  // inputArgs too, so it has to name the OUTPUT's container, not the input's:
  // probing a WebM as MP4 found nothing, durationSeconds came back null and the
  // result failed the tool's own output schema.
  test.each(['mp4', 'webm'])('%s output reports a numeric duration', async (format) => {
    const result = await convertVideoToGif(args(mp4, { format, endSeconds: 1, fps: 10 }));
    expect(typeof result.stats.durationSeconds).toBe('number');
    expect(result.stats.durationSeconds).toBeGreaterThan(0.5);
    expect(result.stats.width).toBeGreaterThan(0);
  }, 120000);
});
