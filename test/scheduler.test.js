const test = require('node:test');
const assert = require('node:assert/strict');
const runtime = require('./helpers/runtime');

function setup(lines) {
  const mw = runtime(['engine']); const s = mw.createSong();
  s.blocks = [mw.createBlock(1, lines)]; s.tempo2 = 1;
  mw.player.setSong(s); mw.player.offline = true; mw.player.playing = true;
  const rows = [], notes = [];
  mw.player.onRow = row => rows.push(row.line);
  mw.player.trigger = (ch, note) => notes.push(note);
  return { mw, s, p: mw.player, rows, notes };
}

test('1602 repeats the marked section twice, then reaches the following row', () => {
  const { s, p, rows } = setup(4);
  Object.assign(s.blocks[0].rows[0][0], { cmd: 0x16, dat: 0 });
  Object.assign(s.blocks[0].rows[2][0], { cmd: 0x16, dat: 2 });
  for (let n = 0; n < 20 && !p.offlineDone; n++) p.step(n * 0.02);
  assert.deepEqual(rows, [0, 1, 2, 0, 1, 2, 0, 1, 2, 3]);
  assert.equal(p.offlineDone, true);
});

test('consecutive loops start with fresh repeat counts', () => {
  const { s, p, rows } = setup(5);
  for (const [row, dat] of [[0, 0], [1, 1], [2, 0], [3, 1]]) {
    Object.assign(s.blocks[0].rows[row][0], { cmd: 0x16, dat });
  }
  for (let n = 0; n < 20 && !p.offlineDone; n++) p.step(n * 0.02);
  assert.deepEqual(rows, [0, 1, 0, 1, 2, 3, 2, 3, 4]);
});

for (const row of [0, 2]) {
  test(`1E02 holds row ${row} and triggers every note once, including at block end`, () => {
    const { s, p, rows, notes } = setup(3);
    s.blocks[0].rows.forEach((r, n) => { r[0].note = n + 13; });
    Object.assign(s.blocks[0].rows[row][0], { cmd: 0x1e, dat: 2 });
    for (let n = 0; n < 12 && !p.offlineDone; n++) p.step(n * 0.02);
    assert.deepEqual(rows, row === 0 ? [0, 0, 0, 1, 2] : [0, 1, 2, 2, 2]);
    assert.deepEqual(notes, [13, 14, 15]);
    assert.equal(p.offlineDone, true);
  });
}

test('stop and song replacement clear pending loop and delay state', () => {
  const { mw, p } = setup(3);
  for (const reset of [() => p.stop(), () => p.setSong(mw.createSong())]) {
    Object.assign(p, { loopStart: 2, loopCount: 3, loopLine: 2, lineDelay: 2, delayLine: true });
    reset();
    assert.equal(p.loopStart, -1); assert.equal(p.loopCount, 0);
    assert.equal(p.loopLine, null); assert.equal(p.lineDelay, 0); assert.equal(p.delayLine, false);
  }
});

/* ---- position jumps and block breaks ---- */

/* Plays one-line-per-step songs of four-line, two-track blocks and records
   each row as seq:line. commands are [position, row, track, cmd, dat]. */
function flow({ positions = 1, commands, steps = 40, blockOnly = false, speed = 1 }) {
  const mw = runtime(['engine']); const s = mw.createSong();
  s.blocks = Array.from({ length: positions }, () => mw.createBlock(2, 4));
  s.playseq = s.blocks.map((_, i) => i);
  s.tempo2 = speed;
  for (const [pos, row, track, cmd, dat] of commands) Object.assign(s.blocks[pos].rows[row][track], { cmd, dat });
  const p = mw.player;
  p.setSong(s);
  Object.assign(p, { offline: true, playing: true, blockOnly });
  const rows = [], at = [];
  let n = 0;
  p.onRow = row => { rows.push(`${row.seq}:${row.line}`); at.push(n); };
  for (; n < steps && !p.offlineDone; n++) p.step(n * 0.02);
  return { rows: rows.join(' '), at, done: !!p.offlineDone };
}

test('F00 plays its whole line', () => {
  const { rows, at } = flow({ positions: 2, speed: 3, steps: 7, commands: [[0, 1, 0, 0x0f, 0]] });
  assert.equal(rows, '0:0 0:1 1:0');
  assert.deepEqual(at, [0, 3, 6]);
});

test('1D starts the next block at its line', () => {
  assert.equal(flow({ positions: 2, steps: 3, commands: [[0, 1, 0, 0x1d, 3]] }).rows, '0:0 0:1 1:3');
});

test('1D past the end of the next block starts at line 0', () => {
  assert.equal(flow({ positions: 2, steps: 3, commands: [[0, 1, 0, 0x1d, 9]] }).rows, '0:0 0:1 1:0');
});

test('a delayed line finishes before its break', () => {
  const commands = [[0, 0, 0, 0x1e, 2], [0, 0, 1, 0x0f, 0]];
  assert.equal(flow({ positions: 2, steps: 4, commands }).rows, '0:0 0:0 0:0 1:0');
});

test('0B and 1D on one line jump to that position and line', () => {
  const commands = [[0, 0, 0, 0x0b, 2], [0, 0, 1, 0x1d, 2]];
  const played = flow({ positions: 3, commands });
  assert.equal(played.rows, '0:0 2:2 2:3');
  assert.equal(played.done, true);
});

for (const [name, cmd, dat, expected] of [
  ['F00', 0x0f, 0, '0:0 0:1 0:0 0:1 0:0 0:1'],
  ['1D03', 0x1d, 3, '0:0 0:1 0:3 0:0 0:1 0:3'],
  ['0B01', 0x0b, 1, '0:0 0:1 0:0 0:1 0:0 0:1']
]) {
  test(`${name} stays inside Play Block`, () => {
    const played = flow({ positions: 2, steps: 6, blockOnly: true, commands: [[0, 1, 0, cmd, dat]] });
    assert.equal(played.rows, expected);
    assert.equal(played.done, false);
  });
}

test('an export stops when a jump reaches a row it has played', () => {
  const commands = [[0, 3, 0, 0x0b, 0], [0, 3, 1, 0x0f, 0]];
  const played = flow({ commands });
  assert.equal(played.rows, '0:0 0:1 0:2 0:3');
  assert.equal(played.done, true);
});

test('an export follows a jump to rows it has not played', () => {
  const commands = [[0, 0, 0, 0x0b, 0], [0, 0, 1, 0x1d, 2]];
  const played = flow({ commands });
  assert.equal(played.rows, '0:0 0:2 0:3');
  assert.equal(played.done, true);
});

test('an export plays a repeated block every time the sequence asks for it', () => {
  const mw = runtime(['engine']); const s = mw.createSong();
  s.blocks = [mw.createBlock(1, 2)]; s.playseq = [0, 0]; s.tempo2 = 1;
  mw.player.setSong(s);
  Object.assign(mw.player, { offline: true, playing: true });
  let rows = 0;
  mw.player.onRow = () => rows++;
  for (let n = 0; n < 20 && !mw.player.offlineDone; n++) mw.player.step(n * 0.02);
  assert.equal(rows, 4);
});

test('Continue after stopping on a break line still follows the break', () => {
  const mw = runtime(['engine']); const s = mw.createSong();
  s.blocks = [mw.createBlock(1, 4), mw.createBlock(1, 4)]; s.playseq = [0, 1]; s.tempo2 = 6;
  Object.assign(s.blocks[0].rows[1][0], { cmd: 0x0f, dat: 0 });
  Object.assign(mw.audio, { init: () => ({ currentTime: 0, state: 'running' }), unlock() {} });
  const p = mw.player;
  p.schedule = () => {};
  p.setSong(s);
  p.play(true);
  for (let n = 0; n < 8; n++) p.step(n * 0.02);   // two ticks into the break line
  p.stop();
  const rows = [];
  p.onRow = row => rows.push(`${row.seq}:${row.line}`);
  p.play(false);
  for (let n = 0; n < 7; n++) p.step(n * 0.02);
  assert.deepEqual(rows, ['0:1', '1:0']);
});
