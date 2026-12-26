/* Tests for the audio export encoders that work without a browser. */
const test = require('node:test');
const assert = require('node:assert/strict');

global.MW = {};
require('../web/js/audio-export.js');

test('WAV output has a RIFF header and interleaved 16-bit samples', () => {
  const left = new Float32Array([0.5, -0.5, 0, 0.25]);
  const right = new Float32Array([-0.5, 0.5, 0, -0.25]);
  const rendered = {
    buffer: { getChannelData: i => (i ? right : left) },
    end: 4,
    sampleRate: 44100
  };
  const wav = MW.encodeWAV(rendered);
  const view = new DataView(wav);

  assert.equal(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)), 'RIFF');
  assert.equal(String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11)), 'WAVE');
  assert.equal(view.getUint16(22, true), 2);
  assert.equal(view.getUint32(24, true), 44100);
  assert.equal(view.getUint32(40, true), 16);
  assert.equal(wav.byteLength, 44 + 16);

  assert.equal(view.getInt16(44, true), 16384);
  assert.equal(view.getInt16(46, true), -16383);
  assert.equal(view.getInt16(48, true), -16383);
  assert.equal(view.getInt16(50, true), 16384);
});

test('WAV clips values outside the 16-bit range', () => {
  const left = new Float32Array([2, -2]);
  const right = new Float32Array([0, 0]);
  const wav = MW.encodeWAV({
    buffer: { getChannelData: i => (i ? right : left) },
    end: 2,
    sampleRate: 44100
  });
  const view = new DataView(wav);
  assert.equal(view.getInt16(44, true), 32767);
  assert.equal(view.getInt16(48, true), -32768);
});

/* ---- muted tracks ---- */

for (const [muted, message] of [
  [0, 'Exported WAV · 2.0s'],
  [1, 'Exported WAV · 2.0s · 1 track muted'],
  [2, 'Exported WAV · 2.0s · 2 tracks muted'],
  [4, 'All tracks are muted. Unmute one to export.']
]) {
  test(`exporting with ${muted} of 4 tracks muted reports it`, async () => {
    const link = { click() {} };
    const mw = require('./helpers/runtime')(['engine', 'audio-export'], {
      setTimeout: fn => fn(),
      URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} },
      document: { createElement: () => link, addEventListener() {}, querySelectorAll: () => [], getElementById: () => null }
    });
    const song = mw.createSong();
    song.blocks = [mw.createBlock(4, 4)]; song.playseq = [0];
    const mutedTracks = Array.from({ length: 16 }, (_, i) => i < muted);
    mw.app = { song, mutedTracks };
    const toasts = [];
    mw.toast = (text, bad) => toasts.push([text, !!bad]);
    let rendered = 0;
    mw.player.renderOffline = async () => {
      rendered++;
      mutedTracks.fill(true);   // muting mid-render must not change the message
      const silence = new Float32Array(4);
      return { buffer: { getChannelData: () => silence }, end: 4, sampleRate: 44100, duration: 2, truncated: false };
    };
    await mw.exportAudio('wav');
    assert.deepEqual(toasts.at(-1), [message, muted === 4]);
    assert.equal(rendered, muted === 4 ? 0 : 1);
    assert.equal(mw.exporting, muted === 4 ? undefined : false);
  });
}

test('an export cut at the limit says so', async () => {
  const mw = require('./helpers/runtime')(['engine', 'audio-export'], {
    setTimeout: fn => fn(),
    URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} },
    document: { createElement: () => ({ click() {} }), addEventListener() {}, querySelectorAll: () => [], getElementById: () => null }
  });
  const song = mw.createSong();
  mw.app = { song, mutedTracks: [] };
  const toasts = [];
  mw.toast = text => toasts.push(text);
  const silence = new Float32Array(4);
  mw.player.renderOffline = async () => ({ buffer: { getChannelData: () => silence }, end: 4, sampleRate: 44100, duration: 1204, truncated: true });
  await mw.exportAudio('wav');
  assert.equal(toasts.at(-1), 'Exported WAV · 1204.0s · first 20 minutes');
});

test('AAC encoding waits for the encoder instead of queueing the whole song', async () => {
  let most = 0;
  class Encoder {
    static async isConfigSupported() { return { supported: true }; }
    constructor({ output }) { this.output = output; this.encodeQueueSize = 0; }
    configure() {}
    encode() {
      most = Math.max(most, ++this.encodeQueueSize);
      setImmediate(() => {
        this.encodeQueueSize--;
        this.output({ byteLength: 1, copyTo: bytes => { bytes[0] = 7; } });
        if (this.ondequeue) this.ondequeue();
      });
    }
    async flush() { while (this.encodeQueueSize) await new Promise(resolve => setImmediate(resolve)); }
    close() {}
  }
  const mw = require('./helpers/runtime')(['audio-export'], {
    setTimeout, AudioEncoder: Encoder, AudioData: class { close() {} }
  });
  const frames = 1024 * 1000, silence = new Float32Array(frames);
  const out = await mw.encodeAAC({ buffer: { getChannelData: () => silence }, end: frames, sampleRate: 44100 });
  assert.equal(out.byteLength, 1000 * 8);
  assert.ok(most <= 100, `${most} blocks were queued`);
});

test('AAC encoding stops when the encoder fails', async () => {
  class Encoder {
    static async isConfigSupported() { return { supported: true }; }
    constructor({ error }) { this.error = error; this.encodeQueueSize = 0; }
    configure() {}
    encode() {
      if (this.closed) throw new Error('encoder is closed');
      if (++this.encodeQueueSize === 100) setImmediate(() => { this.closed = true; this.error(new Error('no memory')); });
    }
    async flush() {}
    close() {}
  }
  const mw = require('./helpers/runtime')(['audio-export'], {
    setTimeout, AudioEncoder: Encoder, AudioData: class { close() {} }
  });
  const frames = 1024 * 200, silence = new Float32Array(frames);
  await assert.rejects(mw.encodeAAC({ buffer: { getChannelData: () => silence }, end: frames, sampleRate: 44100 }), /no memory/);
});
