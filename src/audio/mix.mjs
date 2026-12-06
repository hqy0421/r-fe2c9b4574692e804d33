import { framesPerMs, sampleRate } from '../fixtures/catalog.mjs';
import { covers } from '../consent/ranges.mjs';
import { layoutCuts } from '../edit/cuts.mjs';
import { normalizeFades } from '../edit/fades.mjs';

export function partition(recording, grants, start = 0, end = recording.durationMs, edges = []) {
  const boundaries = new Set([start, end]);
  for (const edge of edges) {
    if (start < edge && edge < end) boundaries.add(edge);
  }
  for (const track of recording.tracks) {
    for (const [first, last] of [...track.speech, ...grants[track.id]]) {
      if (start < first && first < end) boundaries.add(first);
      if (start < last && last < end) boundaries.add(last);
    }
  }

  const times = [...boundaries].sort((a, b) => a - b);
  return times.slice(0, -1).map((first, index) => {
    const active = recording.tracks.filter(track => covers(track.speech, first));
    const kept = active.filter(track => covers(grants[track.id], first)).map(track => track.id);
    return {
      start: first, end: times[index + 1],
      active: active.map(track => track.id), kept,
      blocked: active.filter(track => !kept.includes(track.id)).map(track => track.id)
    };
  });
}

export function compile(recording, grants, cuts, mode = 'public', fades = []) {
  if (mode !== 'public' && mode !== 'original') throw new RangeError('试听模式无效。');
  const layout = layoutCuts(cuts, normalizeFades(fades, cuts));
  const regions = layout.flatMap((cut, index) => {
    const fadeOut = layout[index + 1]?.fadeIn ?? 0;
    const edges = [];
    if (cut.fadeIn) edges.push(cut.start + cut.fadeIn);
    if (fadeOut) edges.push(cut.end - fadeOut);
    return partition(recording, grants, cut.start, cut.end, edges).map(region => {
      let ramp = null;
      if (cut.fadeIn && region.end <= cut.start + cut.fadeIn) {
        ramp = { outputMs: cut.outputStart, durationMs: cut.fadeIn, direction: 'in' };
      } else if (fadeOut && region.start >= cut.end - fadeOut) {
        ramp = { outputMs: cut.outputEnd - fadeOut, durationMs: fadeOut, direction: 'out' };
      }
      return {
        ...region,
        cutId: cut.id,
        outputStart: cut.outputStart + region.start - cut.start,
        outputEnd: cut.outputStart + region.end - cut.start,
        voices: mode === 'original' ? region.active : region.kept,
        ramp
      };
    });
  });
  return { mode, layout, regions, durationMs: layout.at(-1)?.outputEnd ?? 0 };
}

export function render(plan, stems) {
  const samples = new Float32Array(plan.durationMs * framesPerMs);
  for (const region of plan.regions) {
    const from = region.start * framesPerMs;
    const until = region.end * framesPerMs;
    const output = region.outputStart * framesPerMs;
    for (const id of region.voices) {
      const stem = stems[id];
      if (!(stem instanceof Float32Array) || stem.length < until) {
        throw new Error('无法读取摘录需要的完整声部。');
      }
      if (!region.ramp) {
        for (let i = from; i < until; i += 1) samples[output + i - from] += stem[i];
      } else {
        // 叠化区内的线性渐变：淡入从 0 升到 1，淡出从 1 降到 0，按成片采样位置取增益。
        const zero = region.ramp.outputMs * framesPerMs;
        const span = region.ramp.durationMs * framesPerMs;
        const falling = region.ramp.direction === 'out';
        for (let i = from; i < until; i += 1) {
          const position = output + i - from;
          const mix = (position - zero) / span;
          samples[position] += stem[i] * (falling ? 1 - mix : mix);
        }
      }
    }
  }
  return { sampleRate, samples, layout: plan.layout, durationMs: plan.durationMs };
}

// 把混音方案按成片时间切成互不重叠的小段；叠化区内两头的分量合并统计，
// 保留与屏蔽仍按各声部在叠化区任何一侧的状态取并集。
export function outputRegions(plan) {
  const edges = new Set([0, plan.durationMs]);
  for (const region of plan.regions) {
    edges.add(region.outputStart);
    edges.add(region.outputEnd);
  }
  const times = [...edges].sort((a, b) => a - b);
  return times.slice(0, -1).map((first, index) => {
    const end = times[index + 1];
    const active = new Set();
    const kept = new Set();
    const cutIds = new Set();
    for (const region of plan.regions) {
      if (region.outputStart <= first && region.outputEnd >= end) {
        for (const id of region.active) active.add(id);
        for (const id of region.kept) kept.add(id);
        cutIds.add(region.cutId);
      }
    }
    return {
      start: first, end,
      active: [...active], kept: [...kept],
      blocked: [...active].filter(id => !kept.has(id)),
      cutIds: [...cutIds]
    };
  });
}

export function coverage(plan) {
  const result = { withAudio: 0, silenced: 0, withBlocked: 0 };
  for (const segment of outputRegions(plan)) {
    const duration = segment.end - segment.start;
    if (segment.kept.length) result.withAudio += duration;
    if (segment.blocked.length) result.withBlocked += duration;
    if (segment.active.length && !segment.kept.length) result.silenced += duration;
  }
  return result;
}

export function waveform(samples, count) {
  return Array.from({ length: count }, (_, column) => {
    const start = Math.floor(samples.length * column / count);
    const end = Math.floor(samples.length * (column + 1) / count);
    let peak = 0;
    for (let i = start; i < end; i += 1) peak = Math.max(peak, Math.abs(samples[i]));
    return peak;
  });
}
