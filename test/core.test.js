const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const runtime = require('./helpers/runtime');

global.document = { getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} };
require('../web/js/core.js');

test('note names reach octave 9 and A', () => {
  assert.equal(MW.noteName(1), 'C-1');
  assert.equal(MW.noteName(97), 'C-9');
  assert.equal(MW.noteName(109), 'C-A');
  assert.equal(MW.noteName(120), 'B-A');
});

test('note parsing accepts octave A', () => {
  assert.equal(MW.noteIndex('C-1'), 1);
  assert.equal(MW.noteIndex('C-9'), 97);
  assert.equal(MW.noteIndex('C-A'), 109);
  assert.equal(MW.noteIndex('C#A'), 110);
});

test('note names round-trip through parsing', () => {
  for (const n of [1, 12, 97, 109, 110, 120]) {
    assert.equal(MW.noteIndex(MW.noteName(n)), n);
  }
});

test('MIDI hexadecimal input accepts complete bytes and rejects incomplete or invalid input', () => {
  const mw = MW;
  assert.deepEqual(Array.from(mw.parseMidiHex('F0 01 aB F7')), [240, 1, 171, 247]);
  assert.deepEqual(Array.from(mw.parseMidiHex('')), []);
  assert.equal(mw.parseMidiHex('F0 A'), null);
  assert.equal(mw.parseMidiHex('F0 ZZ'), null);
});

test('tempo 1-10 uses the SoundTracker counts and 11+ the 470000/tempo count', () => {
  assert.equal(MW.tempoCount(1), 2417);
  assert.equal(MW.tempoCount(9), 21436);
  assert.equal(MW.tempoCount(10), 24163);
  assert.equal(MW.tempoCount(33), Math.floor(470000 / 33));
  /* a tick at tempo 33 is about 20 ms, the classic 50 Hz line rate */
  assert.ok(Math.abs(MW.pulseSeconds(33) - 0.020077) < 0.0001);
});

const close = (got, want) => assert.ok(Math.abs(got - want) < 1e-9, `${got} is not ${want}`);

test('a BPM tick depends on tempo and lines per beat only', () => {
  const song = { bpmMode: true, linesPerBeat: 4, flags: {} };
  for (const tempo2 of [1, 3, 6, 9]) close(MW.pulseSeconds(125, { ...song, tempo2 }), 0.02);
  close(MW.pulseSeconds(160, { ...song, linesPerBeat: 8 }), 10 / 1280);
  close(MW.pulseSeconds(125, { bpmMode: true }), 0.02);
});

test('BPM tempos under 7 play at 111.5', () => {
  const song = { bpmMode: true, linesPerBeat: 8, flags: {} };
  close(MW.pulseSeconds(6, song), 2.5 / 111.5);
  close(MW.pulseSeconds(7, song), 10 / 56);
});

test('split-channel songs have ten speeds of their own', () => {
  const song = { flags: { eightchannel: 1 } };
  const speeds = [179, 164, 152, 141, 131, 123, 116, 110, 104, 99];
  speeds.forEach((bpm, i) => close(MW.pulseSeconds(i + 1, song), 2.5 / bpm));
  close(MW.pulseSeconds(33, song), 2.5 / 99);
  close(MW.pulseSeconds(9, { ...song, bpmMode: true, linesPerBeat: 1 }), 2.5 / 104);
});

test('volume arguments convert between decimal digits and hex', () => {
  assert.equal(MW.volumeFromArg(0x40, false), 40);
  assert.equal(MW.volumeFromArg(0x40, true), 64);
  assert.equal(MW.volumeFromArg(0x99, false), 64);   // capped
  assert.equal(MW.volumeArg(40, false), 0x40);
  assert.equal(MW.volumeArg(64, true), 0x40);
  for (let v = 0; v <= 64; v++) {
    for (const hex of [false, true]) {
      assert.equal(MW.volumeFromArg(MW.volumeArg(v, hex), hex), v);
    }
  }
});

test('rewriting volumes keeps the sounding volume and skips instrument volumes', () => {
  const song = MW.createSong();
  song.flags.volhex = 0;
  song.blocks[0].rows[0][0] = { note: 1, ins: 1, cmd: 0x0c, dat: MW.volumeArg(40, false) };
  song.blocks[0].rows[1][0] = { note: 0, ins: 0, cmd: 0x0c, dat: 0x90 };
  const changed = MW.rewriteVolumeCommands(song, true);
  assert.equal(changed, 1);
  assert.equal(song.blocks[0].rows[0][0].dat, 40);   // hex 28 = 40 decimal
  assert.equal(song.blocks[0].rows[1][0].dat, 0x90); // instrument volume untouched
  assert.equal(MW.volumeFromArg(song.blocks[0].rows[0][0].dat, true), 40);
});

test('a range becomes a group and inserts from the cursor', () => {
  const block = MW.createBlock(2, 8);
  block.rows[2][1] = { note: 25, ins: 1, cmd: 0, dat: 0 };
  block.rows[3][1] = { note: 27, ins: 1, cmd: 0, dat: 0 };
  block.rows[4][1] = { note: 29, ins: 1, cmd: 0, dat: 0 };
  const group = MW.progGroupFromRange(block, { l0: 2, l1: 4, t0: 1, t1: 1 }, 1);
  assert.deepEqual(group.map(c => c.note), [25, 27, 29]);
  MW.insertProgGroup(block, 0, 6, group);
  assert.equal(block.rows[6][0].note, 25);
  assert.equal(block.rows[7][0].note, 27);
  assert.equal(block.rows[8] && block.rows[8][0].note, undefined);
});

test('a plain definition still inserts a single cell', () => {
  const block = MW.createBlock(1, 4);
  const prog = { note: 30, ins: 2, cmd: 0, dat: 0 };
  MW.applyProgDefinition(block, 0, 1, prog);
  assert.equal(block.rows[1][0].note, 30);
  assert.equal(block.rows[1][0].ins, 2);
  assert.equal(block.rows[2][0].note, 0);
});

test('rewriting volumes twice leaves them unchanged', () => {
  const song = MW.createSong();
  song.flags.volhex = 0;
  song.blocks[0].rows[0][0] = { note: 1, ins: 1, cmd: 0x0c, dat: MW.volumeArg(40, false) };
  MW.rewriteVolumeCommands(song, true);
  const once = song.blocks[0].rows[0][0].dat;
  MW.rewriteVolumeCommands(song, true);
  assert.equal(song.blocks[0].rows[0][0].dat, once);
  assert.equal(MW.volumeFromArg(once, true), 40);
});

test('a definition with no fields leaves the cell alone', () => {
  const block = MW.createBlock(1, 2);
  block.rows[0][0] = { note: 30, ins: 2, cmd: 0x0c, dat: 0x40 };
  MW.applyProgDefinition(block, 0, 0, { note: null, ins: null, cmd: null, dat: null });
  assert.equal(block.rows[0][0].note, 30);
  assert.equal(block.rows[0][0].dat, 0x40);
});

test('group insertion reports only the lines that fit', () => {
  const block = MW.createBlock(1, 4);
  const cells = [21, 22, 23, 24, 25].map(note => ({ note, ins: 1, cmd: 0, dat: 0 }));
  assert.equal(MW.applyProgDefinition(block, 0, 2, { cells }), 2);
  assert.equal(block.rows[2][0].note, 21);
  assert.equal(block.rows[3][0].note, 22);
});

test('meter levels decay per second and ease toward their target', () => {
  assert.equal(MW.decayLevel(100, 0.5, 160), 20);
  assert.equal(MW.decayLevel(10, 0.5, 160), 0);
  assert.equal(MW.decayLevel(100, 0, 160), 100);

  const up = MW.easeLevel(0, 100, 1 / 30, 14);
  assert.ok(up > 0 && up < 100, 'moves toward the target without overshooting');
  const more = MW.easeLevel(up, 100, 1 / 30, 14);
  assert.ok(more > up && more < 100);
  assert.equal(MW.easeLevel(40, 100, 0, 14), 40, 'no time, no movement');
  const down = MW.easeLevel(100, 0, 1 / 30, 14);
  assert.ok(down < 100 && down > 0);
});

test('a fresh song reads as empty and any content ends that', () => {
  const song = MW.createSong();
  assert.equal(MW.songIsEmpty(song), true);
  assert.equal(MW.songIsEmpty(null), true);
  /* the default name is the template's, not the user's */
  assert.equal(MW.songIsEmpty(Object.assign(MW.createSong(), { name: 'untitled' })), true);

  const withNote = MW.createSong();
  withNote.blocks[0].rows[3][1].note = 25;
  assert.equal(MW.songIsEmpty(withNote), false);

  const withCommand = MW.createSong();
  withCommand.blocks[0].rows[0][0].cmd = 0x0c;
  assert.equal(MW.songIsEmpty(withCommand), false);

  const named = MW.createSong();
  named.name = 'my tune';
  assert.equal(MW.songIsEmpty(named), false);

  const annotated = MW.createSong();
  annotated.annotation = 'from a module';
  assert.equal(MW.songIsEmpty(annotated), false);

  const namedBlock = MW.createSong();
  namedBlock.blocks[0].name = 'verse';
  assert.equal(MW.songIsEmpty(namedBlock), false);

  const withInstrument = MW.createSong();
  withInstrument.instruments[0] = MW.createInstrument();
  assert.equal(MW.songIsEmpty(withInstrument), false);

  const sequenced = MW.createSong();
  sequenced.playseq.push(0);
  assert.equal(MW.songIsEmpty(sequenced), false);
});

test('escapeHtml is safe inside a quoted attribute', () => {
  const mw = runtime();
  assert.equal(mw.escapeHtml(`" onfocus="x' <b>&`), '&quot; onfocus=&quot;x&#39; &lt;b&gt;&amp;');
  assert.equal(mw.escapeHtml(null), '');
  assert.equal(mw.escapeHtml(0), '0');
});

test('there is only one escapeHtml implementation', () => {
  for (const file of ['app', 'ui-displays']) {
    const source = fs.readFileSync(path.join(__dirname, '../web/js', file + '.js'), 'utf8');
    assert.doesNotMatch(source, /function escapeHtml/);
  }
});

test('relative volumes stay between 1 and 64', () => {
  const s = MW.createSong();
  MW.setRelativeVolume(s, 2, -6);
  MW.setRelativeVolume(s, null, 0);
  assert.equal(s.trkvol[2], 1);
  assert.equal(s.mastervol, 1);
  MW.setRelativeVolume(s, 2, 70);
  assert.equal(s.trkvol[2], 64);
});

test('a stored relative volume of 0 means 64', () => {
  assert.equal(MW.relativeVolume(0), 64);
  assert.equal(MW.relativeVolume(undefined), 64);
  assert.equal(MW.relativeVolume(1), 1);
});
