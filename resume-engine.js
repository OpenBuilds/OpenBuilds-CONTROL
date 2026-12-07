// resume-engine.js — E-Stop Job Resume for OpenBuilds CONTROL
// Contributed by Dennis Schall (Struck by Lightning Designs)
// https://github.com/struckbylightningpa-creator
//
// Pure logic, no CONTROL dependencies: given the queued G-code lines of a
// job and the number of lines CONFIRMED EXECUTED (sent minus Grbl-buffered),
// compute a safe resume plan:
//   1. Scan the executed prefix to rebuild modal state (units, distance
//      mode, plane, feed, spindle, coolant) and the machine position, and
//      find the highest Z reached (the file's own safe/retract height).
//   2. Choose the re-entry door:
//      a. RETRACT entry — if the tool retracted to safe height within the
//         last RETRACT_WINDOW lines before the pickup, restart AT that
//         retract: the tool comes down exactly where the original program
//         intended, not mid-cut.
//      b. GROOVE entry (Dennis Schall's ruling, Dec 7 2026) — if the pass
//         has run longer than the window without lifting (a raster pass
//         can run thousands of lines), restart AT the pickup line: the
//         preamble restores modes/spindle/feed, lifts Z to safe height,
//         moves X then Y to the position the tool held just before the
//         pickup line, then FEEDS Z down to that height — the groove the
//         tool already cut, so the descent lands in open space and the
//         replayed overlap lines re-cut an open groove. Same idea as
//         Mach3's "run from here".
//   3. The re-entry moves are always in Dennis's order: Z up to safe
//      height, then X, then Y (axis by axis, never a diagonal sweep
//      across clamps and fixtures), then Z down last.

'use strict';

// A retract this many lines (or fewer) behind the pickup is close enough
// to use as the entry; beyond it, groove entry saves re-cutting the pass.
var RETRACT_WINDOW = 50;

function parseWords(line) {
  // Returns {letter: value} for a comment-free G-code line.
  var words = {};
  var re = /([A-Za-z])(-?\d+\.?\d*)/g;
  var m;
  while ((m = re.exec(line)) !== null) {
    words[m[1].toUpperCase()] = parseFloat(m[2]);
  }
  return words;
}

function scanExecuted(lines, executedCount) {
  var state = {
    units: 21,          // G21 mm default; 20 = inches
    absolute: true,     // G90 default
    plane: 17,          // G17 XY plane default
    feed: null,         // last F word
    spindle: 0,         // 0 off, 3 = M3 CW, 4 = M4 CCW
    spindleSpeed: null, // last S word
    coolant: null,      // 7 mist, 8 flood, 9 off (last one wins, simplified)
    pos: { x: 0, y: 0, z: 0 },
    maxZ: null          // highest Z endpoint seen in executed lines
  };
  var n = Math.min(executedCount, lines.length);
  for (var i = 0; i < n; i++) {
    var line = lines[i];
    if (!line) continue;
    var w = parseWords(line);
    var g = w.G;
    if (g === 20 || g === 21) state.units = g;
    if (g === 90) state.absolute = true;
    if (g === 91) state.absolute = false;
    if (g === 17 || g === 18 || g === 19) state.plane = g;
    if (w.M === 3 || w.M === 4) { state.spindle = w.M; }
    if (w.M === 5) { state.spindle = 0; }
    if (w.M === 7 || w.M === 8) { state.coolant = w.M; }
    if (w.M === 9) { state.coolant = 9; }
    if (typeof w.S === 'number') state.spindleSpeed = w.S;
    if (typeof w.F === 'number') state.feed = w.F;
    var isMotion = (g === 0 || g === 1 || g === 2 || g === 3);
    if (isMotion) {
      var axes = ['X', 'Y', 'Z'];
      for (var a = 0; a < 3; a++) {
        var letter = axes[a];
        if (typeof w[letter] === 'number') {
          var key = letter.toLowerCase();
          state.pos[key] = state.absolute ? w[letter] : state.pos[key] + w[letter];
        }
      }
      if (state.maxZ === null || state.pos.z > state.maxZ) {
        state.maxZ = state.pos.z;
      }
    }
  }
  return state;
}

function lastRetractIndex(lines, executedCount, safeZ) {
  // Index of the last executed line whose Z endpoint equals the safe
  // height (a retract), or -1 when the executed prefix never retracted.
  if (safeZ === null || safeZ === undefined) return -1;
  var pos = { x: 0, y: 0, z: 0 };
  var absolute = true;
  var lastRetract = -1;
  var n = Math.min(executedCount, lines.length);
  for (var i = 0; i < n; i++) {
    var w = parseWords(lines[i] || '');
    if (w.G === 90) absolute = true;
    if (w.G === 91) absolute = false;
    var g = w.G;
    if (g === 0 || g === 1 || g === 2 || g === 3) {
      if (typeof w.Z === 'number') {
        pos.z = absolute ? w.Z : pos.z + w.Z;
        if (Math.abs(pos.z - safeZ) < 0.001) lastRetract = i;
      }
    }
  }
  return lastRetract;
}

function findRestartLine(lines, executedCount, safeZ) {
  // v1 contract, kept for compatibility: last retract at or before the
  // executed count; falls back to the executed count itself.
  var r = lastRetractIndex(lines, executedCount, safeZ);
  return r >= 0 ? r : executedCount;
}

function positionBefore(lines, idx) {
  // Machine position just before lines[idx] executes.
  var pos = { x: 0, y: 0, z: 0 };
  var absolute = true;
  var n = Math.min(idx, lines.length);
  for (var i = 0; i < n; i++) {
    var w = parseWords(lines[i] || '');
    if (w.G === 90) absolute = true;
    if (w.G === 91) absolute = false;
    var g = w.G;
    if (g === 0 || g === 1 || g === 2 || g === 3) {
      var axes = ['X', 'Y', 'Z'];
      for (var a = 0; a < 3; a++) {
        var letter = axes[a];
        if (typeof w[letter] === 'number') {
          var key = letter.toLowerCase();
          pos[key] = absolute ? w[letter] : pos[key] + w[letter];
        }
      }
    }
  }
  return pos;
}

function fmt(v) {
  // Compact number formatting for generated G-code.
  return String(Math.round(v * 10000) / 10000);
}

function buildResumePlan(lines, executedCount) {
  var state = scanExecuted(lines, executedCount);
  var retract = lastRetractIndex(lines, executedCount, state.maxZ);

  // Choose the door: a retract within the window wins; otherwise the
  // groove entry at the pickup line itself.
  var entryMode;
  var restart;
  if (retract >= 0 && executedCount - retract <= RETRACT_WINDOW) {
    entryMode = 'retract';
    restart = retract;
  } else {
    entryMode = 'groove';
    restart = Math.min(executedCount, lines.length);
  }

  var before = positionBefore(lines, restart);
  var preamble = [];
  preamble.push('G' + state.units);            // units the file was using
  preamble.push('G90');                        // absolute for the approach
  preamble.push('G' + state.plane);            // arc plane
  if (state.feed !== null) preamble.push('F' + fmt(state.feed));
  if (state.spindle === 3 || state.spindle === 4) {
    preamble.push('M' + state.spindle + (state.spindleSpeed !== null ? ' S' + fmt(state.spindleSpeed) : ''));
  }
  if (state.coolant === 7 || state.coolant === 8) preamble.push('M' + state.coolant);
  if (state.maxZ !== null) {
    preamble.push('G0 Z' + fmt(state.maxZ));   // lift to the file's safe height first
  }
  // Dennis's re-entry order: X, then Y, then Z — axis by axis, no diagonal.
  preamble.push('G0 X' + fmt(before.x));
  preamble.push('G0 Y' + fmt(before.y));
  if (entryMode === 'groove') {
    // Z comes down LAST, at feed, into the groove the tool already cut:
    // 'before' is the position held just before the pickup line, so this
    // descent lands in open space. (If it is already at safe height the
    // approach simply ends there.) The pickup line then replays with the
    // tool already at working depth, and the overlap lines re-cut an
    // open groove.
    if (state.maxZ === null || before.z < state.maxZ - 0.001) {
      preamble.push('G1 Z' + fmt(before.z));
    }
  } else {
    // Retract entry: Z comes down last — unless the restart line itself
    // moves Z (it is the retract line), in which case the file's own
    // line owns the Z move and the approach ends at safe height.
    var restartWords = restart < lines.length ? parseWords(lines[restart] || '') : {};
    if (typeof restartWords.Z !== 'number') {
      preamble.push('G0 Z' + fmt(before.z));
    }
  }
  if (!state.absolute) preamble.push('G91');   // restore relative mode if the file used it
  return {
    restartIndex: restart,
    entryMode: entryMode,
    retractWindow: RETRACT_WINDOW,
    totalLines: lines.length,
    executedLines: executedCount,
    safeZ: state.maxZ,
    state: state,
    preamble: preamble
  };
}

module.exports = { buildResumePlan, scanExecuted, findRestartLine, lastRetractIndex, RETRACT_WINDOW };
