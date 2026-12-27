import type { Impact, Place } from './query';

type Step = NonNullable<Place['impact_paths']>[number];
export type Trace = { from: string; to: string; direct: boolean };
const rank = { origin: 0, hit: 1, indirect: 2 };

// A path is valid only within one revision and one compilation profile.
export function projectImpact(nodes: Place[], side: string, visible: Map<string, Place> | undefined, selected?: string) {
  const marks = new Map<string, Impact>();
  const traces = new Map<string, Trace>();
  const related: Place[] = [];
  const steps = new Map<string, Step[]>();
  for (const p of nodes) {
    const paths = p.impact_paths?.filter(s => side === '叠加' || s.side === side.toLowerCase())
      ?? [{ side: 'b' as const, trail: [], distance: p.distance ?? 0 }];
    if (!paths.length) continue;
    steps.set(p.id, paths);
    related.push({ ...p, distance: Math.min(...paths.map(s => s.distance)) });
  }

  function mark(id: string, step: Step) {
    let point: string | undefined;
    for (const key of [...step.trail, id]) {
      const kind = !step.distance ? 'origin' : step.distance === 1 ? 'hit' : 'indirect';
      const old = marks.get(key);
      if (!old || rank[kind] < rank[old]) marks.set(key, kind);
      if (visible?.has(key)) point = key;
    }
    return point;
  }
  const chosen = selected ? steps.get(selected)?.reduce((a, b) => a.distance < b.distance ? a : b) : undefined;
  const origin = chosen?.distance === 0;
  for (const [id, paths] of steps) {
    if (chosen && !origin && id !== selected) continue;
    for (const first of paths) {
      if (chosen && !origin && first !== chosen) continue;
      const chain: [string, Step][] = [[id, first]];
      let step = first;
      while (step.toward) {
        const next = steps.get(step.toward)?.find(s =>
          s.side === step.side && s.profile === step.profile && s.distance === step.distance - 1);
        if (!next) break;
        chain.push([step.toward, next]);
        step = next;
        if (!chosen) break; // All other links are visited separately in overview mode.
      }
      if (origin && chain.at(-1)![0] !== selected) continue;
      let from: string | undefined;
      for (const [key, item] of chain.reverse()) {
        const to = mark(key, item);
        if (from && to && from !== to) {
          const k = from + ':' + to;
          if (!traces.has(k) || item.distance === 1) traces.set(k, { from, to, direct: item.distance === 1 });
        }
        from = to;
      }
    }
  }
  return { marks, related, traces: [...traces.values()] };
}
