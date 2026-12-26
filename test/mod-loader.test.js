const test = require('node:test');
const assert = require('node:assert/strict');
const mw = require('./helpers/runtime')(['loaders']);

/* An M.K. file with one sample whose bytes are all 100. Pattern p plays one
   note on row p, and the last `cut` bytes are left off. */
function mod({ orders, songLen, patterns, sampleBytes = 2000, cut = 0 }) {
  const b = Buffer.alloc(1084 + patterns * 1024 + sampleBytes);
  b.write('test', 0);
  b.writeUInt16BE(sampleBytes / 2, 20 + 22);
  b[20 + 25] = 64;
  b.writeUInt16BE(1, 20 + 28);
  b[950] = songLen;
  orders.forEach((p, i) => { b[952 + i] = p; });
  b.write('M.K.', 1080);
  for (let p = 0; p < patterns; p++) b.set([0x01, 0xac, 0x10, 0], 1084 + p * 1024 + p * 16);
  b.fill(100, 1084 + patterns * 1024);
  const size = b.length - cut;
  return b.buffer.slice(b.byteOffset, b.byteOffset + size);
}
const load = file => mw.loadModule(file);

test('a pattern outside the playing part still counts', () => {
  const s = load(mod({ orders: [0, 1, 2], songLen: 2, patterns: 3 }));
  assert.equal(s.blocks.length, 3);
  assert.ok(s.blocks[2].rows[2][0].note);
  assert.deepEqual([...s.playseq], [0, 1]);
  assert.equal(s.instruments[0].data[0], 100 / 128);
});

test('leftover order entries that do not fit the file are ignored', () => {
  const s = load(mod({ orders: [0, 1, 90], songLen: 2, patterns: 2 }));
  assert.equal(s.blocks.length, 2);
  assert.equal(s.instruments[0].data[0], 100 / 128);
});

test('a MOD missing the end of its sample loads what is there', () => {
  const s = load(mod({ orders: [0], songLen: 1, patterns: 1, cut: 500 }));
  assert.equal(s.instruments[0].data.length, 1500);
});

test('a MOD with no sample data left loads empty samples', () => {
  const s = load(mod({ orders: [0], songLen: 1, patterns: 1, cut: 2000 }));
  assert.equal(s.instruments[0].data, null);
});

test('a MOD cut inside its patterns says so', () => {
  const file = mod({ orders: [0, 1], songLen: 2, patterns: 2, cut: 2500 });
  assert.throws(() => load(file), err => err.friendly && err.message === 'This MOD file is cut short. Try another copy.');
  assert.equal(mw.detectFile(file), 'song');
});

test('leftover order entries are ignored when the last sample is cut short too', () => {
  const s = load(mod({ orders: [0, 1, 3], songLen: 2, patterns: 2, sampleBytes: 20000, cut: 2 }));
  assert.equal(s.blocks.length, 2);
  assert.equal(s.instruments[0].data[0], 100 / 128);
});

test('an unplayed pattern still counts when the last sample is cut short', () => {
  const s = load(mod({ orders: [0, 1, 2], songLen: 2, patterns: 3, cut: 2 }));
  assert.equal(s.blocks.length, 3);
  assert.equal(s.instruments[0].data[0], 100 / 128);
});
