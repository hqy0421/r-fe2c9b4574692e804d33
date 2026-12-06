// 接缝叠化：相邻两段摘录之间的一小段交叉淡化。
// 叠化以左段身份、右段身份和整毫秒时长指定，只对当前相邻的接缝生效。

export function seamKey(left, right) {
  return left + '\0' + right;
}

function seamName(fade) {
  return '接缝 ' + fade.left + ' → ' + fade.right;
}

function readEntry(fade) {
  if (!fade || typeof fade !== 'object' || typeof fade.left !== 'string' || typeof fade.right !== 'string'
      || !Number.isInteger(fade.durationMs) || fade.durationMs < 1) {
    throw new RangeError('叠化须用不小于 1 的整毫秒数指定相邻两段摘录之间的接缝。');
  }
  return { left: fade.left, right: fade.right, durationMs: fade.durationMs };
}

export function normalizeFades(fades, cuts) {
  if (fades == null) return [];
  if (!Array.isArray(fades)) throw new RangeError('叠化设置无效。');
  const order = new Map(cuts.map((cut, index) => [cut.id, index]));
  const entries = fades.map(readEntry);
  const seen = new Set();
  for (const fade of entries) {
    const at = order.get(fade.left);
    if (at === undefined || cuts[at + 1]?.id !== fade.right) {
      throw new RangeError(seamName(fade) + ' 不成立：两段摘录在成片中不相邻。');
    }
    if (seen.has(seamKey(fade.left, fade.right))) throw new RangeError(seamName(fade) + ' 重复设置叠化。');
    seen.add(seamKey(fade.left, fade.right));
    for (const id of [fade.left, fade.right]) {
      const cut = cuts[order.get(id)];
      const span = cut.end - cut.start;
      if (fade.durationMs > span) {
        throw new RangeError(seamName(fade) + ' 的叠化（' + fade.durationMs + ' 毫秒）越过 ' + id
          + ' 一侧的范围（该摘录仅 ' + span + ' 毫秒）。');
      }
    }
  }
  const fromLeft = new Map(entries.map(fade => [fade.left, fade]));
  const fromRight = new Map(entries.map(fade => [fade.right, fade]));
  for (const cut of cuts) {
    const incoming = fromRight.get(cut.id);
    const outgoing = fromLeft.get(cut.id);
    if (incoming && outgoing && incoming.durationMs + outgoing.durationMs > cut.end - cut.start) {
      throw new RangeError(seamName(incoming) + ' 与' + seamName(outgoing) + ' 的叠化在 ' + cut.id
        + ' 中抢到同一段（该摘录仅 ' + (cut.end - cut.start) + ' 毫秒）。');
    }
  }
  return entries.sort((first, second) => order.get(first.left) - order.get(second.left));
}

export function setFade(fades, cuts, left, right, durationMs) {
  const rest = (fades ?? []).filter(fade => fade.left !== left || fade.right !== right);
  return normalizeFades([...rest, { left, right, durationMs }], cuts);
}

export function clearFade(fades, cuts, left, right) {
  return normalizeFades((fades ?? []).filter(fade => fade.left !== left || fade.right !== right), cuts);
}

// 调整摘录顺序或移除摘录后，丢弃已经不再相邻的接缝，保留的接缝仍需全部成立。
export function pruneFades(fades, cuts) {
  const order = new Map(cuts.map((cut, index) => [cut.id, index]));
  return normalizeFades((fades ?? []).filter(fade => {
    const at = order.get(fade?.left);
    return at !== undefined && cuts[at + 1]?.id === fade.right;
  }), cuts);
}
