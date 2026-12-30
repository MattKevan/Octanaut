const test = require('node:test');
const assert = require('node:assert/strict');
const runtime = require('./helpers/runtime');

for (const version of [0, 1]) for (const rate of [4000, 8363, 22050, 44100, 48000]) {
  test(`MMD${version} retains sample duration and loop timing from ${rate} Hz`, () => {
    const mw = runtime(['loaders', 'writer']); const s = mw.createSong();
    const i = s.instruments[0] = mw.createInstrument();
    i.c2rate = rate; i.data = Float32Array.from({ length: rate }, (_, n) => Math.sin(n * 2 * Math.PI * 100 / rate));
    i.loop = Math.round(rate / 4); i.looplen = Math.round(rate / 2);
    const before = i.data.slice(); const start = i.loop; const length = i.looplen;
    const out = mw.loadModule(mw['writeMMD' + version](s)).instruments[0];
    assert.ok(Math.abs(out.data.length / out.c2rate - 1) < 0.001);
    assert.ok(Math.abs(out.loop / out.c2rate - 0.25) < 0.001);
    assert.ok(Math.abs(out.looplen / out.c2rate - 0.5) < 0.001);
    let crossings = 0;
    for (let n = 1; n < out.data.length; n++) if (out.data[n - 1] < 0 && out.data[n] >= 0) crossings++;
    assert.ok(crossings >= 99 && crossings <= 100, `100 Hz tone has ${crossings} crossings`);
    assert.deepEqual(i.data, before); assert.equal(i.c2rate, rate);
    assert.equal(i.loop, start); assert.equal(i.looplen, length);
  });
}

test('native export rejects resampled loops that exceed its 16-bit word fields', () => {
  const mw = runtime(['writer']); const s = mw.createSong();
  const i = s.instruments[0] = mw.createInstrument();
  Object.assign(i, { c2rate: 4000, data: new Float32Array(100000), loop: 70000, looplen: 10000 });
  for (const write of [mw.writeMMD0, mw.writeMMD1]) {
    assert.throws(() => write(s), /loop.*too large/i);
  }
});

test('MMD1 round-trips a 16-bit stereo sample', () => {
  const mw = runtime(['loaders', 'writer']);
  const s = mw.createSong();
  const i = s.instruments[0] = mw.createInstrument();
  Object.assign(i, { data: new Float32Array([1, 0.5, -1]), dataR: new Float32Array([-1, 0.5, 1]), bits16: true, stereo16: true });
  const out = mw.loadModule(mw.writeMMD1(s));
  assert.equal(out.instruments[0].bits16, true);
  assert.equal(out.instruments[0].stereo16, true);
  assert.ok(Math.abs(out.instruments[0].data[0] - 1) < 1e-4);
  assert.ok(Math.abs(out.instruments[0].dataR[0] + 1) < 1e-4);
});

test('MMD0 still writes 8-bit mono', () => {
  const mw = runtime(['loaders', 'writer']);
  const s = mw.createSong();
  const i = s.instruments[0] = mw.createInstrument();
  Object.assign(i, { data: new Float32Array([0.5]), dataR: new Float32Array([-0.5]), bits16: true, stereo16: true });
  const out = mw.loadModule(mw.writeMMD0(s));
  assert.equal(out.instruments[0].bits16, false);
  assert.equal(out.instruments[0].stereo16, false);
});

test('MMD1 keeps 16-bit loop points in frames', () => {
  const mw = runtime(['loaders', 'writer']);
  const s = mw.createSong();
  const i = s.instruments[0] = mw.createInstrument();
  Object.assign(i, { data: new Float32Array(16), loop: 8, looplen: 4, bits16: true });
  const out = mw.loadModule(mw.writeMMD1(s));
  assert.equal(out.instruments[0].loop, 8);
  assert.equal(out.instruments[0].looplen, 4);
});

test('WAV export keeps the sample rate, 16-bit depth and stereo', () => {
  const mw = runtime(['writer']);
  const i = mw.createInstrument();
  Object.assign(i, { c2rate: 22050, data: new Float32Array([0, 0.5, -1]), dataR: new Float32Array([0, -0.5, 1]) });
  const b = Buffer.from(mw.writeWav(i));
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.toString('ascii', 8, 12), 'WAVE');
  assert.equal(b.readUInt16LE(22), 2);
  assert.equal(b.readUInt32LE(24), 22050);
  assert.equal(b.readUInt16LE(34), 16);
  assert.equal(b.readUInt32LE(40), 12);
  assert.equal(b.readInt16LE(44), 0);
  assert.equal(b.readInt16LE(46), 0);
  assert.equal(b.readInt16LE(48), 16384);
  assert.equal(b.readInt16LE(50), -16383);
});

test('MMD1 keeps both channels of an 8-bit stereo sample', () => {
  const mw = runtime(['loaders', 'writer']);
  const s = mw.createSong();
  const i = s.instruments[0] = mw.createInstrument();
  Object.assign(i, {
    data: new Float32Array([1, 0.5, -1]),
    dataR: new Float32Array([-1, 0.5, 1]),
    bits16: false,
    stereo16: true
  });
  const out = mw.loadModule(mw.writeMMD1(s)).instruments[0];
  assert.equal(out.stereo16, true);
  assert.ok(out.dataR);
  assert.ok(Math.abs(out.dataR[0] + 1) < 1e-3);
});

test('WAV export uses the data rate, not c2rate', () => {
  const mw = runtime(['writer']);
  const i = mw.createInstrument();
  Object.assign(i, { c2rate: 8363, samplerate: 16726, data: new Float32Array([0]) });
  const b = Buffer.from(mw.writeWav(i));
  assert.equal(b.readUInt32LE(24), 16726);
});

test('8SVX mixes stereo to mono instead of dropping a channel', () => {
  const mw = runtime(['loaders', 'writer']);
  const i = mw.createInstrument();
  Object.assign(i, { data: new Float32Array([1, -1]), dataR: new Float32Array([0, 1]), c2rate: 8363 });
  const loaded = mw.loadInstrument(mw.write8SVX(i));
  assert.deepEqual(Array.from(loaded.data).map(v => Math.round(v * 128)), [64, 0]);
});

const near = (got, want) => {
  assert.equal(got.length, want.length);
  want.forEach((v, i) => assert.ok(Math.abs(got[i] - v) < 0.02, `sample ${i}: ${got[i]} for ${v}`));
};
const ramp = n => Float32Array.from({ length: n }, (_, i) => i / n - 0.5);

for (const version of [0, 1]) {
  for (const length of [32, 33]) {
    test(`MMD${version} round-trips a ${length}-sample hybrid`, () => {
      const mw = runtime(['loaders', 'writer']); const s = mw.createSong();
      const h = s.instruments[0] = mw.createInstrument('hybrid');
      h.synth = mw.createSynth();
      h.synth.waveforms = [ramp(length), ramp(64)];
      const next = s.instruments[1] = mw.createInstrument('sample');
      next.data = ramp(40);
      const out = mw.loadModule(mw['writeMMD' + version](s)).instruments;
      assert.equal(out[0].type, 'hybrid');
      near(out[0].synth.waveforms[0], ramp(length));
      near(out[0].data, ramp(length));
      near(out[0].synth.waveforms[1], ramp(64));
      near(out[1].data, ramp(40));
    });
  }

  test(`MMD${version} makes room for the default synth waveform`, () => {
    const mw = runtime(['loaders', 'writer']); const s = mw.createSong();
    const i = s.instruments[0] = mw.createInstrument('synth');
    i.synth = mw.createSynth(); i.synth.waveforms = [];
    const next = s.instruments[1] = mw.createInstrument('sample');
    next.data = ramp(40);
    const out = mw.loadModule(mw['writeMMD' + version](s)).instruments;
    near(out[0].synth.waveforms[0], mw.sineTable(32));
    near(out[1].data, ramp(40));
  });
}

for (const version of [0, 1]) {
  for (const type of ['synth', 'hybrid']) {
    test(`MMD${version} keeps a ${type}'s own volume, not its volume table's`, () => {
      const mw = runtime(['loaders', 'writer']); const s = mw.createSong();
      const i = s.instruments[0] = mw.createInstrument(type);
      i.volume = 40;
      i.synth = mw.createSynth();
      i.synth.voltbl = [0x20, 0xff];
      i.synth.waveforms = [ramp(32)];
      const out = mw.loadModule(mw['writeMMD' + version](s)).instruments[0];
      assert.equal(out.type, type);
      assert.equal(out.volume, 40);
    });
  }

  test(`MMD${version} keeps a sample's default volume of 0`, () => {
    const mw = runtime(['loaders', 'writer']); const s = mw.createSong();
    const i = s.instruments[0] = mw.createInstrument('sample');
    i.data = ramp(40);
    i.volume = 0;
    assert.equal(mw.loadModule(mw['writeMMD' + version](s)).instruments[0].volume, 0);
  });
}

/* "Fairlight cracktro music remixed" opens on a lone synth stored with
   volume 0, so OctaMED cannot have played those silently */
test('a synth stored with volume 0 loads at 64', () => {
  const mw = runtime(['loaders', 'writer']); const s = mw.createSong();
  const i = s.instruments[0] = mw.createInstrument('synth');
  i.volume = 0;
  i.synth = mw.createSynth();
  assert.equal(mw.loadModule(mw.writeMMD1(s)).instruments[0].volume, 64);
});

test('8SVX saves the pitch the sample plays at', () => {
  const mw = runtime(['loaders', 'writer']);
  const i = mw.createInstrument();
  Object.assign(i, { c2rate: 8363, samplerate: 16726, data: new Float32Array(4) });
  assert.equal(mw.loadInstrument(mw.write8SVX(i)).c2rate, 8363);
});

test('8SVX refuses a rate it cannot hold', () => {
  const mw = runtime(['writer']);
  const i = mw.createInstrument();
  Object.assign(i, { c2rate: 70000, samplerate: 8363, data: new Float32Array(4) });
  assert.throws(() => mw.write8SVX(i), /IFF cannot store a pitch this high\. Save as WAV instead\./);
});

for (const version of [0, 1]) {
  const eightTracks = mw => {
    const s = mw.createSong();
    s.channels = 8;
    s.blocks = [mw.createBlock(8, 64)];
    return s;
  };

  test(`MMD${version} a split-channel song stays split when saved`, () => {
    const mw = runtime(['loaders', 'writer']);
    const s = eightTracks(mw);
    s.flags.eightchannel = 1;
    const out = mw.loadModule(mw['writeMMD' + version](s));
    assert.ok(out.flags.eightchannel);
    assert.ok(!out.mixing);
  });

  test(`MMD${version} a mixing song is not marked split when saved`, () => {
    const mw = runtime(['loaders', 'writer']);
    const s = eightTracks(mw);
    s.mixing = true;
    const out = mw.loadModule(mw['writeMMD' + version](s));
    assert.ok(!out.flags.eightchannel);
    assert.equal(out.mixing, true);
  });

  test(`MMD${version} a song made here keeps its speed however often it is saved`, () => {
    const mw = runtime(['loaders', 'writer']);
    let s = eightTracks(mw);
    s.deftempo = 33;
    for (let i = 0; i < 3; i++) {
      s = mw.loadModule(mw['writeMMD' + version](s));
      assert.equal(mw.pulseSeconds(s.deftempo, s), mw.pulseSeconds(33));
    }
  });

  const modeBits = (buffer) => {
    const dv = new DataView(buffer);
    const song = dv.getUint32(8, false);
    return { flags: dv.getUint8(song + 767), flags2: dv.getUint8(song + 768) };
  };

  test(`MMD${version} writes the channel mode bits for every song kind`, () => {
    const mw = runtime(['writer']);
    const cases = [
      ['split', s => { s.flags.eightchannel = 1; }, true, false],
      ['mixing', s => { s.mixing = true; }, false, true],
      ['made here', () => {}, true, true],
      ['four channels', s => { s.channels = 4; }, false, false]
    ];
    for (const [name, set, split, mixing] of cases) {
      const s = name === 'four channels' ? mw.createSong() : eightTracks(mw);
      set(s);
      const bits = modeBits(mw['writeMMD' + version](s));
      assert.equal(!!(bits.flags & 0x40), split, `${name}: flags 0x40`);
      assert.equal(!!(bits.flags2 & 0x80), mixing, `${name}: flags2 0x80`);
    }
  });

  test(`MMD${version} keeps split and made-here modes in a multi-module`, () => {
    const mw = runtime(['loaders', 'writer']);
    const first = eightTracks(mw);
    first.flags.eightchannel = 1;
    const second = eightTracks(mw);
    const out = mw.loadModule(mw['writeMMD' + version](first, [second]));
    assert.ok(out.flags.eightchannel);
    assert.ok(!out.mixing);
    const other = out.multis && out.multis[0];
    assert.ok(other, 'second song missing');
    assert.ok(!other.flags.eightchannel);
    assert.ok(!other.mixing);
  });
}
