import test from 'node:test';
import assert from 'node:assert/strict';
import { framesPerMs, recordings, sampleRate, synthesize } from '../src/fixtures/catalog.mjs';
import { canonicalRanges, parseRange } from '../src/consent/ranges.mjs';
import { appendCut, layoutCuts, locateSource, moveCut } from '../src/edit/cuts.mjs';
import { clearFade, normalizeFades, pruneFades, setFade } from '../src/edit/fades.mjs';
import { compile, coverage, partition, render, waveform } from '../src/audio/mix.mjs';
import { prepareRelease } from '../src/release/wav.mjs';
import { initialDraft, restoreDrafts, serializeDrafts } from '../src/workspace/drafts.mjs';

const demo = {
  id: 'demo', durationMs: 8, tracks: [
    { id: 'a', speech: [[0, 6]] },
    { id: 'b', speech: [[2, 8]] }
  ]
};
const grants = { a: [[0, 3]], b: [[4, 7]] };
const stems = {
  a: new Float32Array(8 * framesPerMs).fill(0.125),
  b: new Float32Array(8 * framesPerMs).fill(0.25)
};
const single = [{ id: 'cut-1', start: 0, end: 8 }];

test('seconds accept millisecond precision and reject negative, malformed and empty ranges', () => {
  assert.deepEqual(parseRange('3.019', '3.02', 3020), [3019, 3020]);
  for (const [start, end] of [['', '1'], ['-1', '1'], ['1e0', '2'], ['0.0001', '1'], ['8', '8'], ['0', '9']]) {
    assert.throws(() => parseRange(start, end, 8000), RangeError);
  }
});

test('unsorted touching licenses produce a deterministic union without mutating inputs', () => {
  const input = [[4, 8], [1, 3], [3, 5], [10, 12]];
  assert.deepEqual(canonicalRanges(input, 12), [[1, 8], [10, 12]]);
  assert.deepEqual(input, [[4, 8], [1, 3], [3, 5], [10, 12]]);
});

test('overlap table distinguishes withheld speech from silence and preserves other voices', () => {
  const regions = partition(demo, grants);
  assert.deepEqual(regions.find(region => region.start === 2), {
    start: 2, end: 3, active: ['a', 'b'], kept: ['a'], blocked: ['b']
  });
  assert.deepEqual(coverage(compile(demo, grants, single)), {
    withAudio: 6, silenced: 2, withBlocked: 5
  });
});

test('sample immediately before and at each half-open edge agrees with a direct frame oracle', () => {
  const publicAudio = render(compile(demo, grants, single), stems);
  const original = render(compile(demo, grants, single, 'original'), stems);
  for (let i = 0; i < 8 * framesPerMs; i += 1) {
    const time = i / framesPerMs;
    const expected = (time < 3 ? 0.125 : 0) + (time >= 4 && time < 7 ? 0.25 : 0);
    const raw = (time < 6 ? 0.125 : 0) + (time >= 2 ? 0.25 : 0);
    assert.equal(publicAudio.samples[i], expected);
    assert.equal(original.samples[i], raw);
  }
});

test('two appearances of the same source keep distinct cut IDs after reordering', () => {
  let cuts = appendCut(single, [4, 6], 8);
  cuts = appendCut(cuts, [4, 6], 8);
  cuts = moveCut(cuts, 'cut-3', -1);
  const layout = layoutCuts(cuts);
  assert.deepEqual(layout.map(cut => cut.id), ['cut-1', 'cut-3', 'cut-2']);
  assert.deepEqual(locateSource(layout, 8), { id: 'cut-3', sourceMs: 4 });
  assert.deepEqual(locateSource(layout, 10), { id: 'cut-2', sourceMs: 4 });
  assert.equal(locateSource(layout, 12), null);
  assert.equal(render(compile(demo, grants, cuts), stems).samples[10 * framesPerMs], 0.25);
});

test('published WAV contains recent grants and precisely the samples in public audition', () => {
  const cuts = [{ id: 'cut-1', start: 2, end: 5 }, { id: 'cut-2', start: 0, end: 1 }];
  const next = { ...grants, a: [] };
  const release = prepareRelease(demo, { grants: next, cuts }, stems);
  const view = new DataView(release.bytes);
  const chunk = offset => String.fromCharCode(...new Uint8Array(release.bytes, offset, 4));
  assert.equal(release.filename, 'demo-public.wav');
  assert.equal(chunk(0), 'RIFF');
  assert.equal(chunk(8), 'WAVE');
  assert.equal(chunk(36), 'data');
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), sampleRate);
  assert.equal(view.getUint32(40, true), 4 * framesPerMs * 2);
  const audition = render(compile(demo, next, cuts), stems).samples;
  assert.equal(view.byteLength, 44 + audition.length * 2);
  for (let i = 0; i < audition.length; i += 1) {
    assert.equal(view.getInt16(44 + i * 2, true), Math.round(audition[i] * 32767));
  }
  assert.throws(() => prepareRelease(demo, { grants: next, cuts: [] }, stems), RangeError);
});

test('a needed but absent stem aborts release', () => {
  assert.throws(() => prepareRelease(demo, { grants, cuts: single }, { a: stems.a }), /完整声部/);
});

test('drafts recover cut order and isolate shared track names across recordings', () => {
  const drafts = restoreDrafts(recordings, null);
  drafts.window.grants.he = [[6000, 6600]];
  drafts.window.cuts.reverse();
  const roundTrip = restoreDrafts(recordings, serializeDrafts(drafts));
  assert.deepEqual(roundTrip, drafts);
  assert.deepEqual(roundTrip.ferry.grants.he, recordings[1].defaultGrants.he);
  drafts.window.grants.he = [[4000, 40500]];
  assert.throws(() => restoreDrafts(recordings, serializeDrafts(drafts)), RangeError);
  assert.throws(() => restoreDrafts(recordings, '{"version":1,"drafts":{}}'));
});

test('synthetic assets actually render bounded, audible public and original mixes for both projects', () => {
  for (const recording of recordings) {
    const stemMap = synthesize(recording);
    const { grants, cuts } = initialDraft(recording);
    const publicPeaks = waveform(render(compile(recording, grants, cuts), stemMap).samples, 200);
    const originalPeaks = waveform(render(compile(recording, grants, cuts, 'original'), stemMap).samples, 200);
    assert.ok(publicPeaks.some(peak => peak > 0.05));
    assert.ok(publicPeaks.every(peak => peak < 1));
    assert.ok(originalPeaks.some((peak, index) => peak > 0.05 && publicPeaks[index] === 0));
  }
});

const trio = [
  { id: 'cut-1', start: 0, end: 4 },
  { id: 'cut-2', start: 2, end: 5 },
  { id: 'cut-3', start: 5, end: 8 }
];

test('fade settings normalize into cut order and reject malformed durations', () => {
  assert.deepEqual(normalizeFades(undefined, trio), []);
  assert.deepEqual(normalizeFades([
    { left: 'cut-2', right: 'cut-3', durationMs: 1 },
    { left: 'cut-1', right: 'cut-2', durationMs: 2 }
  ], trio), [
    { left: 'cut-1', right: 'cut-2', durationMs: 2 },
    { left: 'cut-2', right: 'cut-3', durationMs: 1 }
  ]);
  for (const durationMs of [0, -3, 1.5, NaN, '400', undefined]) {
    assert.throws(() => normalizeFades([{ left: 'cut-1', right: 'cut-2', durationMs }], trio), /整毫秒/);
  }
  assert.throws(() => normalizeFades({}, trio), RangeError);
});

test('invalid seams are named: not adjacent, duplicated, or crossing one side', () => {
  assert.throws(() => normalizeFades([{ left: 'cut-1', right: 'cut-3', durationMs: 1 }], trio),
    /接缝 cut-1 → cut-3 不成立：两段摘录在成片中不相邻。/);
  assert.throws(() => normalizeFades([{ left: 'cut-2', right: 'cut-1', durationMs: 1 }], trio),
    /接缝 cut-2 → cut-1 不成立/);
  assert.throws(() => normalizeFades([
    { left: 'cut-1', right: 'cut-2', durationMs: 1 },
    { left: 'cut-1', right: 'cut-2', durationMs: 2 }
  ], trio), /接缝 cut-1 → cut-2 重复设置叠化。/);
  assert.throws(() => normalizeFades([{ left: 'cut-1', right: 'cut-2', durationMs: 5 }], trio),
    /接缝 cut-1 → cut-2 的叠化（5 毫秒）越过 cut-1 一侧的范围（该摘录仅 4 毫秒）。/);
  assert.throws(() => normalizeFades([{ left: 'cut-1', right: 'cut-2', durationMs: 4 }], trio),
    /越过 cut-2 一侧的范围（该摘录仅 3 毫秒）。/);
});

test('fades at both ends of a short excerpt must not claim the same segment', () => {
  const fades = [
    { left: 'cut-1', right: 'cut-2', durationMs: 2 },
    { left: 'cut-2', right: 'cut-3', durationMs: 2 }
  ];
  assert.throws(() => normalizeFades(fades, trio),
    /接缝 cut-1 → cut-2 与接缝 cut-2 → cut-3 的叠化在 cut-2 中抢到同一段（该摘录仅 3 毫秒）。/);
  assert.deepEqual(normalizeFades([
    { left: 'cut-1', right: 'cut-2', durationMs: 2 },
    { left: 'cut-2', right: 'cut-3', durationMs: 1 }
  ], trio).map(fade => fade.durationMs), [2, 1]);
});

test('set, clear and prune keep only seams that still hold', () => {
  let fades = setFade([], trio, 'cut-1', 'cut-2', 2);
  fades = setFade(fades, trio, 'cut-1', 'cut-2', 3);
  assert.deepEqual(fades, [{ left: 'cut-1', right: 'cut-2', durationMs: 3 }]);
  assert.throws(() => setFade(fades, trio, 'cut-2', 'cut-3', 2), /抢到同一段/);
  assert.deepEqual(fades, [{ left: 'cut-1', right: 'cut-2', durationMs: 3 }]);
  assert.deepEqual(clearFade(fades, trio, 'cut-1', 'cut-2'), []);
  fades = setFade(setFade([], trio, 'cut-1', 'cut-2', 1), trio, 'cut-2', 'cut-3', 1);
  assert.deepEqual(pruneFades(fades, moveCut(trio, 'cut-3', -1)), []);
  assert.deepEqual(pruneFades(fades, trio.filter(cut => cut.id !== 'cut-2')), []);
  assert.deepEqual(pruneFades(fades, moveCut(trio, 'cut-3', 0)), fades);
});

const cross = {
  id: 'cross', durationMs: 10, tracks: [
    { id: 'x', speech: [[0, 10]] },
    { id: 'y', speech: [[0, 10]] }
  ]
};
const crossGrants = { x: [[0, 10]], y: [[4, 6]] };
const crossStems = {
  x: new Float32Array(10 * framesPerMs).fill(0.5),
  y: new Float32Array(10 * framesPerMs).fill(0.25)
};
const crossCuts = [{ id: 'cut-1', start: 0, end: 4 }, { id: 'cut-2', start: 4, end: 10 }];
const crossFades = [{ left: 'cut-1', right: 'cut-2', durationMs: 2 }];

test('crossfade overlaps output positions and shortens the program by the fade length', () => {
  const layout = layoutCuts(crossCuts, normalizeFades(crossFades, crossCuts));
  assert.deepEqual(layout.map(cut => [cut.outputStart, cut.outputEnd, cut.fadeIn]), [[0, 4, 0], [2, 8, 2]]);
  const plan = compile(cross, crossGrants, crossCuts, 'public', crossFades);
  assert.equal(plan.durationMs, 8);
  assert.equal(compile(cross, crossGrants, crossCuts).durationMs, 10);
  assert.equal(compile(cross, crossGrants, crossCuts, 'original', crossFades).durationMs, 8);
  assert.deepEqual(compile(cross, crossGrants, crossCuts, 'original', crossFades).layout, plan.layout);
});

test('overlap keeps each side on its own grants, muted parts stay silent, kept sound ramps', () => {
  const { samples } = render(compile(cross, crossGrants, crossCuts, 'public', crossFades), crossStems);
  assert.equal(samples.length, 8 * framesPerMs);
  for (let i = 0; i < 2 * framesPerMs; i += 1) assert.equal(samples[i], 0.5);
  for (let i = 2 * framesPerMs; i < 4 * framesPerMs; i += 1) {
    assert.equal(samples[i], 0.5 + 0.25 * (i - 2 * framesPerMs) / (2 * framesPerMs));
  }
  for (let i = 4 * framesPerMs; i < 8 * framesPerMs; i += 1) assert.equal(samples[i], 0.5);
  const original = render(compile(cross, crossGrants, crossCuts, 'original', crossFades), crossStems).samples;
  assert.equal(original[0], 0.75);
  assert.equal(original[5 * framesPerMs], 0.75);
});

test('published WAV keeps the same faded seams and true length as the public audition', () => {
  const release = prepareRelease(cross, { grants: crossGrants, cuts: crossCuts, fades: crossFades }, crossStems);
  const view = new DataView(release.bytes);
  assert.equal(view.getUint32(40, true), 8 * framesPerMs * 2);
  const audition = render(compile(cross, crossGrants, crossCuts, 'public', crossFades), crossStems).samples;
  assert.equal(view.byteLength, 44 + audition.length * 2);
  for (let i = 0; i < audition.length; i += 1) {
    assert.equal(view.getInt16(44 + i * 2, true), Math.round(audition[i] * 32767));
  }
});

test('coverage counts overlapped output time only once', () => {
  const plan = compile(cross, crossGrants, crossCuts, 'public', crossFades);
  assert.deepEqual(coverage(plan), { withAudio: 8, silenced: 0, withBlocked: 6 });
});

test('drafts keep seam fades and restore them for drafts saved before fades existed', () => {
  const drafts = restoreDrafts(recordings, null);
  assert.deepEqual(drafts.window.fades, []);
  drafts.window.fades = [{ left: 'cut-1', right: 'cut-2', durationMs: 400 }];
  const roundTrip = restoreDrafts(recordings, serializeDrafts(drafts));
  assert.deepEqual(roundTrip, drafts);
  const legacy = JSON.parse(serializeDrafts(drafts));
  delete legacy.drafts.window.fades;
  assert.deepEqual(restoreDrafts(recordings, JSON.stringify(legacy)).window.fades, []);
  legacy.drafts.window.fades = [{ left: 'cut-1', right: 'cut-2', durationMs: 400 }];
  assert.deepEqual(restoreDrafts(recordings, JSON.stringify(legacy)).window.fades,
    [{ left: 'cut-1', right: 'cut-2', durationMs: 400 }]);
  legacy.drafts.window.fades = [{ left: 'cut-1', right: 'cut-3', durationMs: 400 }];
  assert.throws(() => restoreDrafts(recordings, JSON.stringify(legacy)), /不相邻/);
  legacy.drafts.window.fades = [{ left: 'cut-1', right: 'cut-2', durationMs: 99999 }];
  assert.throws(() => restoreDrafts(recordings, JSON.stringify(legacy)), /越过 cut-1 一侧/);
});
