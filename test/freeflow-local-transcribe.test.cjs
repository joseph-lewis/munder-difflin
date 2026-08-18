'use strict';

/**
 * Free Flow on-device (local) transcription helpers in src/main/meeting/transcribe.ts.
 * Pure, spawn-free units only — we never invoke the real whisper/ffmpeg CLIs here:
 *
 *   1. extForMime — the MIME→extension allowlist that REPLACES the untrusted
 *      renderer filename for temp-file path construction.
 *   2. WhisperSemaphore — the process-wide single whisper slot shared by meetings
 *      and dictation: tryAcquire fails fast when busy, acquire queues FIFO, and
 *      release hands the slot straight to the next waiter.
 *   3. Transcriber.transcribeClip guard paths that return BEFORE any spawn:
 *      unavailable (no whisper/ffmpeg on PATH in the test env), empty audio, and
 *      the size cap. (The happy path needs a real whisper install, so it's not
 *      unit-tested here.)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { Transcriber, WhisperSemaphore, extForMime } = loadTs('src/main/meeting/transcribe.ts');

// ── extForMime ──────────────────────────────────────────────────────────────
test('extForMime maps known audio MIMEs and strips codec params', () => {
  assert.equal(extForMime('audio/webm'), 'webm');
  assert.equal(extForMime('audio/webm;codecs=opus'), 'webm'); // param stripped
  assert.equal(extForMime('AUDIO/OGG'), 'ogg');               // case-insensitive
  assert.equal(extForMime('audio/wav'), 'wav');
  assert.equal(extForMime('audio/x-m4a'), 'm4a');
  assert.equal(extForMime('audio/mpeg'), 'mp3');
});

test('extForMime falls back to a neutral extension for unknown/hostile input', () => {
  assert.equal(extForMime(undefined), 'bin');
  assert.equal(extForMime(''), 'bin');
  assert.equal(extForMime('text/html'), 'bin');
  // A filename-looking value can never smuggle a path — we only read the MIME map.
  assert.equal(extForMime('../../etc/passwd'), 'bin');
});

// ── WhisperSemaphore ─────────────────────────────────────────────────────────
test('tryAcquire takes a free slot and refuses a busy one', () => {
  const s = new WhisperSemaphore();
  assert.equal(s.tryAcquire(), true);   // free → taken
  assert.equal(s.tryAcquire(), false);  // busy → refused (dictation fails fast)
  s.release();
  assert.equal(s.tryAcquire(), true);   // freed → takeable again
});

test('acquire queues behind a busy slot and release hands off FIFO', async () => {
  const s = new WhisperSemaphore();
  assert.equal(s.tryAcquire(), true); // slot held by "meeting"

  const order = [];
  const a = s.acquire().then(() => order.push('a'));
  const b = s.acquire().then(() => order.push('b'));

  // Neither waiter resolves while the slot is held.
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, []);

  s.release();                 // hand to A
  await Promise.resolve();     // let A's .then run
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(order, ['a']);
  // While A holds it, tryAcquire still fails (A owns the slot).
  assert.equal(s.tryAcquire(), false);

  s.release();                 // hand to B
  await b;
  assert.deepEqual(order, ['a', 'b']);

  s.release();                 // no waiters → slot goes idle
  assert.equal(s.tryAcquire(), true);
});

// ── transcribeClip guard paths (no whisper run) ──────────────────────────────
// These paths return without ever producing a transcript, so they're stable
// whether or not the test box has a real whisper/ffmpeg install. We assert
// fail-closed (ok:false) with a sensible error, tolerant of both environments
// (a box WITH whisper hits the input guard; a box WITHOUT hits "unavailable").
function clipTranscriber(model = 'tiny.en') {
  return new Transcriber(() => ({ model }));
}

test('transcribeClip rejects empty audio, fail-closed, no transcript', async () => {
  const tr = clipTranscriber();
  const out = await tr.transcribeClip(new Uint8Array(0), 'audio/webm');
  assert.equal(out.ok, false);
  assert.equal(typeof out.error, 'string');
  assert.equal(out.text, undefined);
});

test('transcribeClip rejects an oversized clip before running whisper', async () => {
  const tr = clipTranscriber();
  // 9 MB > the 8 MB clip cap. On a box with whisper this hits the size guard
  // (which precedes the whisper slot + spawn); on a box without, "unavailable".
  const big = new Uint8Array(9 * 1024 * 1024);
  const out = await tr.transcribeClip(big, 'audio/webm');
  assert.equal(out.ok, false);
  assert.match(out.error, /too large|unavailable/i);
  assert.equal(out.text, undefined);
});

test('transcribeClip on a null/empty buffer never throws', async () => {
  const tr = clipTranscriber();
  const out = await tr.transcribeClip(new Uint8Array(0), undefined);
  assert.equal(out.ok, false); // fail-closed, returned (not thrown)
});
