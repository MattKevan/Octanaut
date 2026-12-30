const test = require('node:test');
const assert = require('node:assert/strict');
const runtime = require('./helpers/runtime');
const { indexedDB } = require('fake-indexeddb');

function setup(globals) {
  const mw = runtime(['storage'], globals);
  const song = mw.createSong();
  song.name = 'sketch';
  song.channels = 8;
  song.blocks.push(mw.createBlock(8, 64));
  song.playseq = [0, 1];
  song.blocks[0].rows[0][0] = { note: 13, ins: 1, cmd: 0x0c, dat: 0x20 };
  const inst = mw.createInstrument('sample');
  inst.name = 'bass';
  inst.data = new Float32Array([0.25, -0.5, 0.75]);
  song.instruments[0] = inst;
  const app = {
    song,
    songList: [song],
    songIndex: 0,
    cursor: { block: 0, line: 3, track: 1, field: 2, seq: 0 },
    currentIns: 1,
    octave: 2,
    saveFormat: 'mmd1',
    mutedTracks: new Array(16).fill(false)
  };
  return { mw, app, song, inst };
}

test('a snapshot round-trips the song, samples and editor state', () => {
  const { mw, app } = setup();
  const snap = mw.storageSnapshot(app);
  assert.equal(snap.v, 1);
  assert.equal(snap.name, 'sketch');

  const back = mw.storageRevive(snap);
  assert.equal(back.songList[0].name, 'sketch');
  assert.equal(back.songList[0].blocks.length, 2);
  assert.deepEqual(Array.from(back.songList[0].playseq), [0, 1]);
  assert.equal(back.songList[0].blocks[0].rows[0][0].note, 13);
  assert.equal(back.songList[0].blocks[0].rows[0][0].cmd, 0x0c);
  assert.equal(back.songList[0].instruments[0].data.length, 3);
  assert.equal(back.songList[0].instruments[0].data[1], -0.5);
  assert.equal(back.cursor.line, 3);
  assert.equal(back.currentIns, 1);
  assert.equal(back.workspace.octave, 2);
  assert.equal(back.workspace.saveFormat, 'mmd1');
});

test('the snapshot is a copy, not a live view', () => {
  const { mw, app, song } = setup();
  const snap = mw.storageSnapshot(app);
  song.name = 'changed';
  song.instruments[0].data[0] = 99;
  song.blocks[0].rows[0][0].note = 40;
  assert.equal(snap.songList[0].name, 'sketch');
  assert.equal(snap.songList[0].instruments[0].data[0], 0.25);
  assert.equal(snap.songList[0].blocks[0].rows[0][0].note, 13);
});

test('engine caches are stripped before storage', () => {
  const { mw, app, inst } = setup();
  Object.assign(inst, {
    _abuf: { fake: true },
    _abufKey: 'sample',
    _synthBuf: { fake: true },
    _synthKey: 'synth',
    _view: { a: 0, b: 3 },
    _undo: { data: new Float32Array(3) },
    synth: { waveforms: [new Float32Array(2)], _undo: { waves: [] } }
  });
  const got = mw.storageSnapshot(app).songList[0].instruments[0];
  for (const key of ['_abuf', '_abufKey', '_synthBuf', '_synthKey', '_view', '_undo']) {
    assert.equal(got[key], undefined, key + ' should be stripped');
  }
  assert.equal(got.synth._undo, undefined);
  assert.deepEqual(Array.from(got.data), [0.25, -0.5, 0.75]);
});

test('multis share the root instruments and stay addressable by index', () => {
  const { mw, app, song } = setup();
  const multi = mw.createSong();
  multi.name = 'second';
  multi.instruments = song.instruments;
  song.multis = [multi];
  app.songList = [song, multi];
  app.song = multi;
  app.songIndex = 1;

  const snap = mw.storageSnapshot(app);
  assert.equal(snap.songIndex, 1);
  assert.equal(snap.songList.length, 2);
  assert.equal(snap.songList[1].instruments, snap.songList[0].instruments);
  assert.equal(snap.songList[0].multis[0], snap.songList[1]);

  const back = mw.storageRevive(snap);
  assert.equal(back.songIndex, 1);
  assert.equal(back.songList[1].instruments, back.songList[0].instruments);
  assert.equal(back.songList[0].multis[0], back.songList[1]);
});

test('revive rejects a missing, newer or damaged snapshot', () => {
  const { mw, app } = setup();
  const good = mw.storageSnapshot(app);
  assert.equal(mw.storageRevive(null), null);
  assert.equal(mw.storageRevive({ ...good, v: 99 }), null);
  assert.equal(mw.storageRevive({ ...good, songList: [] }), null);
  assert.equal(mw.storageRevive({ ...good, songList: [{ blocks: [] }] }), null);
  assert.equal(mw.storageRevive({ ...good, songList: [{ blocks: [{}] }] }), null);
});

test('reviving clears split speed from mixing songs in every slot', () => {
  const { mw, app, song } = setup();
  const second = mw.createSong();
  second.name = 'second';
  song.multis = [second];
  app.songList = [song, second];
  const snap = mw.storageSnapshot(app);
  snap.songList[0].mixing = true;
  snap.songList[0].flags.eightchannel = 64;
  snap.songList[1].mixing = true;
  snap.songList[1].flags.eightchannel = 64;
  const split = mw.createSong();
  split.flags.eightchannel = 64;
  snap.songList.push(split);
  const back = mw.storageRevive(snap);
  assert.equal(back.songList[0].flags.eightchannel, 0);
  assert.equal(back.songList[1].flags.eightchannel, 0);
  assert.equal(back.songList[2].flags.eightchannel, 64);
});

test('the memory adapter writes alternating slots and falls back to the last good one', async () => {
  const { mw, app } = setup();
  mw.app = app;
  mw.storage.init();
  mw.storage.use(mw.storage.memoryAdapter());

  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), true);
  assert.equal(mw.storage.state, 'saved');
  const first = mw.storage.adapter.data.meta.slot;

  app.song.name = 'second version';
  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), true);
  const second = mw.storage.adapter.data.meta.slot;
  assert.notEqual(first, second);

  /* A crash between the slot write and the pointer flip, or a corrupt slot,
     must leave the previous snapshot reachable. */
  mw.storage.adapter.data[second] = null;
  const found = await mw.storage.adapter.load();
  assert.ok(found);
  assert.equal(found.snapshot.songList[0].name, 'sketch');
});

test('restore returns the saved snapshot and clear removes it', async () => {
  const { mw, app } = setup();
  mw.app = app;
  mw.storage.init();
  mw.storage.use(mw.storage.memoryAdapter());
  assert.equal(await mw.storage.restore(), null);

  mw.storage.schedule();
  await mw.storage.saveNow();
  const restored = await mw.storage.restore();
  assert.equal(restored.songList[0].name, 'sketch');
  assert.equal(mw.storage.state, 'saved');

  await mw.storage.clear();
  assert.equal(await mw.storage.adapter.load(), null);
  assert.equal(mw.storage.savedAt, 0);
});

test('saveNow does nothing when the song has not changed', async () => {
  const { mw, app } = setup();
  mw.app = app;
  mw.storage.init();
  mw.storage.use(mw.storage.memoryAdapter());
  assert.equal(await mw.storage.saveNow(), false);

  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), true);
  assert.equal(await mw.storage.saveNow(), false);
});

test('a full browser storage stops the autosave loop until it is cleared', async () => {
  const { mw, app } = setup();
  mw.app = app;
  const full = new Error('no room');
  full.name = 'QuotaExceededError';
  mw.storage.init();
  mw.storage.use({
    async load() { return null; },
    async store() { throw full; },
    async clear() {}
  });

  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), false);
  assert.equal(mw.storage.state, 'quota');
  assert.equal(mw.storage._quota, true);

  const revision = mw.storage._rev;
  mw.storage.schedule();
  assert.equal(mw.storage._rev, revision, 'schedule must stay quiet after a quota error');

  await mw.storage.clear();
  assert.equal(mw.storage._quota, false);
});

test('a tab without the save lock does not write', async () => {
  const { mw, app } = setup();
  mw.app = app;
  mw.storage.init();
  mw.storage.use(mw.storage.memoryAdapter());

  mw.storage.leader = false;
  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), false);
  assert.equal(await mw.storage.adapter.load(), null);

  mw.storage.leader = true;
  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), true);
});

/* The browser path: the same contract against a real IndexedDB
   implementation, including the pointer flip and the corrupt-slot fallback. */
function idbRequest(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('octanaut');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const tx = request.result.transaction(store, mode);
      const done = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(done && done.result);
      tx.onerror = () => reject(tx.error);
    };
  });
}

test('the IndexedDB adapter saves, restores and falls back to the other slot', async () => {
  const { mw, app } = setup({ indexedDB });
  mw.app = app;
  mw.storage.init();
  assert.equal(mw.storage.available, true);
  await mw.storage.clear();

  assert.equal(await mw.storage.restore(), null);
  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), true);

  const first = await idbRequest('meta', 'readonly', store => store.get('current'));
  assert.equal(first.slot, 'a');
  const restored = await mw.storage.restore();
  assert.equal(restored.songList[0].name, 'sketch');

  app.song.name = 'second version';
  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), true);
  const second = await idbRequest('meta', 'readonly', store => store.get('current'));
  assert.equal(second.slot, 'b');

  /* Lose the slot the pointer names; the previous save must still load. */
  await idbRequest('snapshots', 'readwrite', store => store.delete('b'));
  const fallback = await mw.storage.restore();
  assert.ok(fallback);
  assert.equal(fallback.songList[0].name, 'sketch');

  await mw.storage.clear();
  assert.equal(await mw.storage.restore(), null);
});

async function waitingTab(edit) {
  const { mw, app } = setup();
  mw.app = app;
  mw.storage.init();
  mw.storage.use(mw.storage.memoryAdapter());
  const store = async (name, savedAt) => {
    const snap = mw.storageSnapshot(app);
    snap.name = snap.songList[0].name = name;
    await mw.storage.adapter.store(snap, savedAt);
  };
  await store('sketch', 100);
  await mw.storage.restore();
  mw.storage.leader = false;
  mw.storage.ready();
  const calls = { applied: [], asked: [], answer: 'mine' };
  mw.storage.host = {
    apply(snap) { calls.applied.push(snap.name); mw.storage.schedule(); },
    async choose(info) { calls.asked.push({ ...info }); return calls.answer; }
  };
  if (edit) app.song.blocks[0].rows[5][0].note = 20;
  mw.storage.leader = true;
  return { mw, app, calls, store };
}
const storedName = async mw => (await mw.storage.adapter.load()).snapshot.songList[0].name;

test('the fingerprint follows song content, not view state', () => {
  const { mw, song, inst } = setup();
  const before = mw.songFingerprint([song]);
  inst._abuf = {}; inst._view = { a: 1 };
  assert.equal(mw.songFingerprint([song]), before);
  inst.data[1] = -0.25;
  const sample = mw.songFingerprint([song]);
  assert.notEqual(sample, before);
  song.blocks[0].rows[9][1].dat = 3;
  assert.notEqual(mw.songFingerprint([song]), sample);
});

test('takeover keeps this song when no newer autosave exists', async () => {
  const { mw, calls } = await waitingTab(true);
  assert.equal(await mw.storage.takeOver(), 'kept');
  assert.deepEqual(calls.asked, []);
  assert.equal(await mw.storage.saveNow(), true);
});

test('takeover loads a newer autosave when this song is unchanged', async () => {
  const { mw, calls, store } = await waitingTab(false);
  await store('newer', 200);
  assert.equal(await mw.storage.takeOver(), 'loaded');
  assert.deepEqual(calls.applied, ['newer']);
  assert.deepEqual(calls.asked, []);
  assert.equal(mw.storage.savedAt, 200);
  assert.equal(await mw.storage.saveNow(), false);
  assert.equal(await storedName(mw), 'newer');
});

test('nothing is written while the choice is open', async () => {
  const { mw, store } = await waitingTab(true);
  await store('newer', 200);
  let answer;
  const asked = new Promise(resolve => {
    mw.storage.host.choose = () => { resolve(); return new Promise(r => { answer = r; }); };
  });
  const done = mw.storage.takeOver();
  await asked;
  assert.equal(mw.storage.state, 'conflict');
  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), false);
  assert.equal(await storedName(mw), 'newer');
  answer('mine');
  assert.equal(await done, 'mine');
  assert.equal(await mw.storage.saveNow(), true);
  assert.equal(await storedName(mw), 'sketch');
});

test('choosing the newer autosave loads it', async () => {
  const { mw, calls, store } = await waitingTab(true);
  await store('newer', 200);
  calls.answer = 'newer';
  assert.equal(await mw.storage.takeOver(), 'loaded');
  assert.deepEqual(calls.asked, [{ mineName: 'sketch', newerName: 'newer', newerSavedAt: 200 }]);
  assert.deepEqual(calls.applied, ['newer']);
});

test('an edit made while the autosave loads counts as a change', async () => {
  const { mw, app, calls, store } = await waitingTab(false);
  await store('newer', 200);
  const load = mw.storage.adapter.load;
  mw.storage.adapter.load = async () => {
    const found = await load();
    app.song.blocks[0].rows[7][0].note = 9;
    return found;
  };
  await mw.storage.takeOver();
  assert.equal(calls.asked.length, 1);
});

test('an unreadable autosave is never overwritten', async () => {
  const { mw } = await waitingTab(true);
  mw.storage.adapter.load = async () => { throw new Error('unreadable'); };
  assert.equal(await mw.storage.takeOver(), 'retry');
  mw.storage.schedule();
  assert.equal(await mw.storage.saveNow(), false);
  assert.equal(mw.storage.state, 'error');
});

test('a lock gained during boot waits for ready', async () => {
  const { mw, calls, store } = await waitingTab(false);
  await store('newer', 200);
  mw.storage.paused = true;
  assert.equal(await mw.storage.takeOver(), 'waiting');
  assert.deepEqual(calls.applied, []);
  mw.storage.ready();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.applied, ['newer']);
});

test('gaining the lock runs the takeover check', async () => {
  let free = false;
  const locks = { request: async (name, options, fn) => { fn(free ? {} : null); } };
  const { mw, app } = setup({ navigator: { locks } });
  mw.app = app;
  mw.storage.init();
  assert.equal(mw.storage.leader, false);
  let checks = 0;
  mw.storage.takeOver = async () => { checks++; return 'kept'; };
  free = true;
  mw.storage.claimLock();
  assert.equal(mw.storage.leader, true);
  assert.equal(checks, 1);
});

test('the blank buffer the synth editor adds is not a change, a drawn one is', () => {
  const { mw, song, inst } = setup();
  inst.synth = mw.createSynth();
  const before = mw.songFingerprint([song]);
  inst.synth.buffer = new Float32Array(32);
  assert.equal(mw.songFingerprint([song]), before);
  inst.synth.buffer[4] = 0.5;
  assert.notEqual(mw.songFingerprint([song]), before);
});

test('defaults the panels fill in are not a change', () => {
  const { mw, song } = setup();
  const every = value => Object.fromEntries(Array.from({ length: 16 }, (_, i) => [i, value]));
  assert.equal(
    mw.songFingerprint([song], {
      midiMessages: [{ name: '', data: [] }],
      midiMap: Array.from({ length: 128 }, () => ({ kind: 'note' })),
      notaInstruments: { 1: { hide: false, transpose: 0 } },
      notaPresets: [{ tracks: every(true), ghost: {}, track: null }, { tracks: every(false), ghost: {}, track: null }],
      keySig: { count: 0, flat: false },
      timeSig: 4,
      octave: 3
    }),
    mw.songFingerprint([song], {})
  );
});

for (const [name, workspace] of Object.entries({
  'a MIDI message': { midiMessages: [{ name: 'reset', data: [0xf0, 0xf7] }] },
  'a MIDI map entry': { midiMap: [{ kind: 'note' }, { kind: 'fn', fn: 'Play song' }] },
  'an instrument transpose': { notaInstruments: { 2: { hide: false, transpose: 12 } } },
  'a notation preset': { notaPresets: [{ tracks: { 0: true }, ghost: {}, track: null }] },
  'a key signature': { keySig: { count: 2, flat: true } },
  'a time signature': { timeSig: 3 }
})) {
  test(`${name} entered in the waiting tab is not replaced without asking`, async () => {
    const { mw, app, calls, store } = await waitingTab(false);
    await store('newer', 200);
    Object.assign(app, workspace);
    assert.equal(await mw.storage.takeOver(), 'mine');
    assert.equal(calls.asked.length, 1);
    assert.deepEqual(calls.applied, []);
  });
}

test('a newer autosave of the same song does not ask', async () => {
  const { mw, app, calls, store } = await waitingTab(false);
  await store('sketch', 200);
  app.song.blocks[0].rows[5][0].note = 20;
  assert.equal(await mw.storage.takeOver(), 'kept');
  assert.deepEqual(calls.asked, []);
  assert.deepEqual(calls.applied, []);
  assert.equal(await mw.storage.saveNow(), true);
  assert.equal((await mw.storage.adapter.load()).snapshot.songList[0].blocks[0].rows[5][0].note, 20);
});

/* A page that is closing gets no more turns, so a save on exit only lands if
   the whole write is requested at once. */
const { IDBDatabase, IDBObjectStore } = require('fake-indexeddb');

async function openTab() {
  const { mw, app } = setup({ indexedDB });
  mw.app = app;
  mw.storage.init();
  return { mw, app, save(name) { app.song.name = name; mw.storage.schedule(); return mw.storage.saveNow(); } };
}
const slotName = async slot => {
  const record = await idbRequest('snapshots', 'readonly', store => store.get(slot));
  return record && record.snapshot.songList[0].name;
};
const pointer = async () => (await idbRequest('meta', 'readonly', store => store.get('current'))).slot;

test('a save after restore requests its whole write at once', async t => {
  const { mw, save } = await openTab();
  await mw.storage.clear();
  await mw.storage.restore();
  const started = t.mock.method(IDBDatabase.prototype, 'transaction');
  const saving = save('exit');
  const calls = started.mock.calls.map(call => [Array.from(call.arguments[0]), call.arguments[1]]);
  assert.deepEqual(calls, [[['snapshots', 'meta'], 'readwrite']]);
  assert.equal(await saving, true);
  assert.equal(await slotName(await pointer()), 'exit');
});

test('a failed save leaves both the song and the pointer as they were', async t => {
  const { mw, save } = await openTab();
  await mw.storage.clear();
  await mw.storage.restore();
  await save('first');
  await save('second');
  const put = IDBObjectStore.prototype.put;
  const broken = t.mock.method(IDBObjectStore.prototype, 'put', function (...args) {
    if (this.name === 'meta') throw new Error('no pointer');
    return put.apply(this, args);
  });
  assert.equal(await save('third'), false);
  assert.equal(mw.storage.state, 'error');
  broken.mock.restore();
  assert.equal(await pointer(), 'b');
  assert.equal(await slotName('a'), 'first');
  assert.equal(await slotName('b'), 'second');
  assert.equal(await save('fourth'), true);
  assert.equal(await pointer(), 'a');
  assert.equal(await slotName('b'), 'second');
});

test('two saves in quick succession use different slots', async () => {
  const { mw, save } = await openTab();
  await mw.storage.clear();
  await mw.storage.restore();
  assert.deepEqual(await Promise.all([save('one'), save('two')]), [true, true]);
  assert.equal(await slotName('a'), 'one');
  assert.equal(await slotName('b'), 'two');
  assert.equal(await pointer(), 'b');
});

test('a tab taking over follows the slot order it has just read', async () => {
  const first = await openTab();
  await first.mw.storage.clear();
  await first.save('one');
  const second = await openTab();
  await second.mw.storage.restore();
  await first.save('two');
  await second.mw.storage.adapter.load();
  await second.save('three');
  assert.equal(await pointer(), 'a');
  assert.equal(await slotName('b'), 'two');
});

test('muting a track schedules an autosave, repainting the lamps does not', () => {
  const mw = runtime(['store', 'storage']);
  mw.app = { mutedTracks: [false] };
  mw.store = mw.createStore(mw.app);
  let scheduled = 0;
  mw.storage.schedule = () => { scheduled++; };
  mw.storage.init();
  mw.store.commit(['mutedTracks'], 'status');
  assert.equal(scheduled, 0);
  mw.store.commit(['mutedTracks'], 'mute');
  assert.equal(scheduled, 1);
});
