/* Exports: how long a song is, what gets scheduled, and what stays untouched. */
const test = require('node:test');
const assert = require('node:assert/strict');
const runtime = require('./helpers/runtime');

/* Records every timed call. Nodes share one shape, so any create* works. */
function fakeContext(made) {
  return class Context {
    constructor(channels, length, sampleRate) {
      Object.assign(this, { channels, length, sampleRate, currentTime: 0, destination: {}, sources: [], filters: [], gains: [] });
      made.push(this);
    }
    param(value = 0) {
      const calls = [];
      const p = { value, calls };
      for (const name of ['setValueAtTime', 'linearRampToValueAtTime', 'setTargetAtTime', 'cancelAndHoldAtTime', 'cancelScheduledValues']) {
        p[name] = (...args) => { calls.push([name, ...args]); };
      }
      return p;
    }
    node(list) {
      const n = { connect() {}, disconnect() {}, gain: this.param(1), pan: this.param(), frequency: this.param(), Q: this.param(), playbackRate: this.param(1) };
      if (list) list.push(n);
      return n;
    }
    createGain() { return this.node(this.gains); }
    createBiquadFilter() { return this.node(this.filters); }
    createWaveShaper() { return this.node(); }
    createAnalyser() { return this.node(); }
    createStereoPanner() { return this.node(); }
    createBufferSource() {
      const n = this.node(this.sources);
      n.start = t => { n.started = t; };
      n.stop = t => { n.stopped = t; };
      return n;
    }
    createBuffer(count, length, rate) {
      const data = Array.from({ length: count }, () => new Float32Array(length));
      return { length, duration: length / rate, getChannelData: i => data[i] };
    }
    async startRendering() { return this.createBuffer(2, this.length, this.sampleRate); }
  };
}

/* Adds suspend and resume. Rendering stops at each time in turn, as a
   browser does, and `look` sees the context just after each resume. */
function pausingContext(made, look = () => {}) {
  return class extends fakeContext(made) {
    constructor(...args) { super(...args); this.pauses = []; }
    suspend(t) { return new Promise(reached => { this.pauses.push({ t, reached }); }); }
    resume() { this.resumed(); return Promise.resolve(); }
    async startRendering() {
      for (const { t, reached } of this.pauses.sort((a, b) => a.t - b.t)) {
        this.currentTime = t;
        for (const n of this.sources) {
          if (n.onended && !n.loop && n.started + n.buffer.duration < t) { n.onended(); n.onended = null; }
        }
        const resumed = new Promise(done => { this.resumed = done; });
        reached();
        await resumed;
        look(this, t);
      }
      return super.startRendering();
    }
  };
}

/* Speed 6. commands are [row, cmd, dat, note, track]. */
function setup({ lines = 4, commands = [], blocks = 1, tracks = 1, Context = fakeContext, look } = {}) {
  const made = [], events = [];
  const mw = runtime(['engine'], { OfflineAudioContext: Context(made, look) });
  const song = mw.createSong();
  song.blocks = Array.from({ length: blocks }, () => mw.createBlock(tracks, lines));
  song.playseq = song.blocks.map((_, i) => i);
  song.deftempo = 33; song.tempo2 = 6;
  const inst = song.instruments[0] = mw.createInstrument('sample');
  inst.data = new Float32Array(400).fill(0.5);
  for (const [row, cmd, dat, note, track] of commands) {
    Object.assign(song.blocks[0].rows[row][track || 0], { cmd, dat }, note ? { note, ins: 1 } : {});
  }
  mw.app = { song, mutedTracks: new Array(16).fill(false) };
  mw.toast = () => {};
  mw.player.setSong(song);
  mw.emit = name => events.push(name);
  const pulse = mw.pulseSeconds(33);
  return { mw, song, inst, player: mw.player, made, events, pulse, row: n => n * 6 * pulse };
}
const near = (got, want) => assert.ok(Math.abs(got - want) < 1e-6, `${got} is not ${want}`);
const render = (player, song, options) => player.renderOffline(song, { sampleRate: 1000, ...options });

/* ---- length ---- */

test('a song is measured to its last row', () => {
  const { player, song, row } = setup({ lines: 64 });
  const { seconds, truncated } = player.measureSong(song);
  near(seconds, row(64));
  assert.equal(truncated, false);
});

test('tempo and speed changes count', () => {
  const { player, song, pulse } = setup({ commands: [[0, 0x09, 3]] });
  near(player.measureSong(song).seconds, 4 * 3 * pulse);
});

test('BPM songs play at the same tick length whatever the ticks per line', () => {
  const { player, song } = setup({ commands: [[1, 0x09, 3], [2, 0x0f, 200]] });
  Object.assign(song, { bpmMode: true, linesPerBeat: 4, deftempo: 125, tempo2: 6 });
  /* row 0 has 6 ticks; the 09 takes effect on row 1, the 0F after row 2's first tick */
  near(player.measureSong(song).seconds, 6 * 0.02 + 3 * 0.02 + 0.02 + 2 * 0.0125 + 3 * 0.0125);
});

test('a split-channel song follows a tempo change mid-song', () => {
  const { player, song } = setup({ commands: [[1, 0x0f, 8]] });
  Object.assign(song, { channels: 8, deftempo: 3 });
  song.flags.eightchannel = 1;
  /* 7 ticks at 152 BPM, then 17 ticks at 110 BPM */
  near(player.measureSong(song).seconds, 7 * (2.5 / 152) + 17 * (2.5 / 110));
});

test('a repeating song is measured once', () => {
  const { player, song, row } = setup({ commands: [[3, 0x0b, 0]] });
  const { seconds, truncated } = player.measureSong(song);
  near(seconds, row(4));
  assert.equal(truncated, false);
});

test('a song past the limit is cut', () => {
  const { player, song } = setup({ lines: 64 });
  const { seconds, truncated } = player.measureSong(song, 1);
  assert.equal(seconds, 1);
  assert.equal(truncated, true);
});

test('a song that ends exactly at the limit is not cut', () => {
  const { player, song, row } = setup();
  assert.equal(player.measureSong(song, row(4)).truncated, false);
});

test('exports may run for 20 minutes', () => {
  const { mw, player, song } = setup({ lines: 3200, blocks: 5 });
  assert.equal(mw.EXPORT_LIMIT, 1200);
  assert.equal(player.measureSong(song).seconds, 1200);
});

/* ---- the user's song and player ---- */

for (const [name, run] of [
  ['measuring', (player, song) => player.measureSong(song)],
  ['rendering', (player, song) => render(player, song)]
]) {
  test(`${name} leaves the player and song alone`, async () => {
    const { mw, player, song, events } = setup({
      commands: [[0, 0x0c, 0x90, 13], [1, 0x15, 3], [2, 0x0f, 0xf9]]
    });
    song.flags.filteron = 0;
    Object.assign(player, { line: 2, tempo: 40 });
    const audio = JSON.stringify(mw.audio);
    const state = () => JSON.stringify([song, player.seqPos, player.line, player.tempo, player.playing, player.offline, player.channels, [...player.played]]);
    const before = state();
    await run(player, song);
    assert.equal(state(), before);
    assert.equal(player.song, song);
    assert.equal(JSON.stringify(mw.audio), audio);
    assert.deepEqual(events, []);
  });
}

test('an export sends no MIDI', async () => {
  const { mw, player, song, inst } = setup({
    lines: 6,
    commands: [[0, 0x10, 0, 13], [1, 0x1c, 5], [2, 0x0a, 5], [3, 0x0d, 5], [4, 0x0f, 0xfa], [5, 0x0e, 5]]
  });
  inst.midiChannel = 1;
  mw.app.midiMessages = [{ data: [1, 2] }];
  const sent = [];
  mw.midi = { enabled: true, send: data => sent.push(data) };
  await render(player, song);
  assert.deepEqual(sent, []);
});

test('muting during a render does not reach the export', () => {
  const { mw, player, song } = setup();
  const copy = player.offlineCopy(song);
  mw.app.mutedTracks[0] = true;
  assert.equal(copy.isMuted({ idx: 0 }), false);
  assert.equal(player.isMuted({ idx: 0 }), true);
});

test('editing during a render does not reach the export', () => {
  const { player, song } = setup();
  const copy = player.offlineCopy(song);
  song.blocks[0].rows[0][0].note = 20;
  assert.equal(copy.song.blocks[0].rows[0][0].note, 0);
});

/* ---- what is scheduled ---- */

test('0FFE stops the notes where it is', async () => {
  const { player, song, made, row } = setup({ commands: [[0, 0, 0, 13], [2, 0x0f, 0xfe]] });
  await render(player, song);
  assert.equal(made[0].sources.length, 1);
  assert.ok(made[0].sources[0].stopped >= row(2), String(made[0].sources[0].stopped));
  assert.ok(made[0].sources[0].stopped < row(2) + 0.02);
});

test('filter commands land on their row', async () => {
  const { player, song, made, row } = setup({ commands: [[2, 0x0f, 0xf9]] });
  await render(player, song);
  const [call] = made[0].filters[0].frequency.calls.filter(c => c[0] === 'setTargetAtTime');
  assert.equal(call[1], 2400);
  near(call[2], row(2));
});

test('the last notes fade over four seconds', async () => {
  const { player, song, made, row } = setup({ commands: [[0, 0, 0, 13]] });
  const out = await render(player, song);
  const end = row(4);
  assert.equal(made[0].length, Math.ceil((end + 4) * 1000));
  const [hold, fade] = made[0].gains[0].gain.calls;
  assert.deepEqual(hold.slice(0, 2), ['setValueAtTime', 0.85]); near(hold[2], end);
  assert.deepEqual(fade.slice(0, 2), ['linearRampToValueAtTime', 0]); near(fade[2], end + 4);
  assert.equal(out.truncated, false);
});

/* ---- slices ---- */

/* about 30 seconds with a note on every row */
const long = { lines: 250, commands: Array.from({ length: 250 }, (_, row) => [row, 0, 0, 13]) };
const starts = ctx => ctx.sources.map(s => s.started);

test('notes are scheduled a few seconds ahead', async () => {
  const seen = [];
  const { player, song, pulse } = setup({
    ...long, Context: pausingContext,
    look: (ctx, t) => seen.push([t, starts(ctx).at(-1)])
  });
  await render(player, song);
  assert.deepEqual(seen.map(s => s[0]), [5, 10, 15, 20, 25, 30]);
  for (const [t, newest] of seen) {
    assert.ok(newest <= t + 6 + pulse, `${newest} is scheduled at ${t}`);
  }
});

test('nothing is scheduled in the past', async () => {
  let known = 0;
  const { player, song } = setup({
    ...long, Context: pausingContext,
    look: (ctx, t) => {
      for (const start of starts(ctx).slice(known)) if (known) assert.ok(start >= t, `${start} is added at ${t}`);
      known = ctx.sources.length;
    }
  });
  await render(player, song);
  assert.equal(known, 250);
});

test('slices schedule the same notes as one pass', async () => {
  const whole = setup(long), sliced = setup({ ...long, Context: pausingContext });
  await render(whole.player, whole.song);
  await render(sliced.player, sliced.song);
  assert.equal(whole.made[0].sources.length, 250);
  assert.deepEqual(starts(sliced.made[0]), starts(whole.made[0]));
});

test('live audio is itself again between slices', async () => {
  const contexts = [];
  const live = { name: 'live' };
  const s = setup({ ...long, Context: pausingContext, look: () => contexts.push(s.mw.audio.ctx) });
  s.mw.audio.ctx = live;
  s.player.channels = [];
  await render(s.player, s.song);
  assert.equal(contexts.length, 6);
  assert.ok(contexts.every(ctx => ctx === live));
  assert.equal(s.mw.audio.ctx, live);
});

test('an error while scheduling fails the export', async () => {
  const live = { name: 'live' };
  const { mw, player, song } = setup({ ...long, Context: pausingContext });
  mw.audio.ctx = live;
  const step = player.step;
  player.step = function (time) {
    if (mw.audio.ctx && time > 12) throw new Error('broken row');
    return step.call(this, time);
  };
  await assert.rejects(render(player, song), /broken row/);
  assert.equal(mw.audio.ctx, live);
});

test('slices keep the volume changes of notes that have ended', async () => {
  const slides = Array.from({ length: 10 }, (_, i) => [20 + i, 0x0d, 1]);
  const phrase = { lines: 40, commands: [[0, 0, 0, 13], ...slides, [32, 0, 0, 13]] };
  const volumes = async Context => {
    const s = setup({ ...phrase, Context });
    s.song.blocks[0].rows[32][0].ins = 0;
    s.song.playseq = new Array(10).fill(0);
    await render(s.player, s.song);
    return s.made[0].gains.map(g => g.gain.calls);
  };
  assert.deepEqual(await volumes(pausingContext), await volumes(fakeContext));
});

/* ---- found in review ---- */

for (const offline of [true, false]) {
  test(`0FFE leaves no note from a later track sounding ${offline ? 'in an export' : 'live'}`, async () => {
    const { mw, player, song, made } = setup({ tracks: 2, commands: [[1, 0x0f, 0xfe], [1, 0, 0, 13, 1]] });
    if (offline) {
      await render(player, song);
    } else {
      const Live = fakeContext(made);
      mw.audio.useContext(new Live(2, 1000, 1000));
      Object.assign(player, { playing: true, line: 1 });
      player.step(0.1);
    }
    assert.deepEqual(made[0].sources.filter(s => s.stopped == null), []);
  });
}

test('changing the sound quality during a render does not reach the export', () => {
  const { mw, player, song, inst } = setup();
  inst.data.fill(0.501); inst.bits16 = true;
  mw.app.depth = 'enhanced';
  const copy = player.offlineCopy(song);
  mw.app.depth = 'classic';
  mw.audio.ctx = new (fakeContext([]))(2, 1000, 8363);
  const first = p => p.pcmBuffer(p.song.instruments[0]).getChannelData(0)[0];
  assert.equal(first(copy), Math.fround(0.501));
  assert.equal(first(player), Math.fround(64 / 127));
});
