import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY,
  type SimulationLinkDatum, type SimulationNodeDatum } from 'd3-force';
import type { Point } from './force';

type Node = Point & SimulationNodeDatum & { id: string };
type Hub = Point & SimulationNodeDatum & { radius: number };

// Group by dependencies. Give ubiquitous headers less weight than local ones.
// Co-use is a layout hint only; it never becomes an edge in the returned map.
function communities(count: number, edges: number[][]) {
  const incoming = Array.from({ length: count }, () => new Set<number>());
  const outgoing = incoming.map(() => new Set<number>());
  for (const [a, b] of edges) {
    incoming[b].add(a);
    outgoing[a].add(b);
  }
  let graph = incoming.map(() => new Map<number, number>());
  const add = (a: number, b: number, w: number) => graph[a].set(b, (graph[a].get(b) ?? 0) + w);
  incoming.forEach((fan, i) => {
    const weight = 1 / fan.size ** .42;
    for (const a of fan) {
      add(i, a, weight);
      add(a, i, weight);
      if (fan.size <= 48) for (const b of fan) {
        if (a !== b) add(a, b, 1.45 / (fan.size * Math.sqrt(outgoing[a].size * outgoing[b].size)));
      }
    }
  });

  // Deterministic local modularity moves, followed by folding each community.
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  let members = incoming.map((_, i) => [i]);
  for (let level = 0; level < 6; level++) {
    const degree = graph.map(row => sum([...row.values()]));
    const weight = sum(degree);
    if (!weight) break;
    const group = graph.map((_, i) => i), total = degree.slice();
    for (let step = 0; step < 20; step++) {
      let changed = false;
      for (let j = 0; j < graph.length; j++) {
        const a = step % 2 ? graph.length - 1 - j : j;
        const prev = group[a], scores = new Map([[prev, 0]]);
        total[prev] -= degree[a];
        for (const [b, w] of graph[a]) if (a !== b) scores.set(group[b], (scores.get(group[b]) ?? 0) + w);
        let best = -Infinity;
        for (const [g, w] of scores) {
          const score = w - 1.08 * degree[a] * total[g] / weight;
          if (score > best + 1e-9) {
            best = score;
            group[a] = g;
          }
        }
        total[group[a]] += degree[a];
        if (group[a] !== prev) changed = true;
      }
      if (!changed) break;
    }
    const ids = new Map([...new Set(group)].map((g, i) => [g, i]));
    if (ids.size === graph.length) break;
    const next = group.map(g => ids.get(g)!);
    const old = graph, sets = members;
    graph = Array.from(ids, () => new Map());
    members = Array.from(ids, () => []);
    old.forEach((row, a) => {
      members[next[a]].push(...sets[a]);
      for (const [b, w] of row) add(next[a], next[b], w);
    });
  }
  return members.sort((a, b) => b.length - a.length);
}

export type LayoutSettings = { spacing: number; cohesion: number; separation: number };
export const DEFAULT_LAYOUT: LayoutSettings = { spacing: 50, cohesion: 50, separation: 50 };

// First place the islands, then relax the files within and between them.
export function islands(nodes: Node[], links: { source: string; target: string }[], origin?: Map<string, Point>,
  settings = DEFAULT_LAYOUT, frames?: Float32Array[]) {
  const distance = .61 + (settings.spacing - 50) * (settings.spacing > 50 ? .0056 : .0036);
  const attraction = (settings.cohesion - 50) * .0004;
  const radius = 68 + (settings.separation - 50) * .32;
  const ids = new Map(nodes.map(({ id }, i) => [id, i]));
  const edges = links.map(l => [ids.get(l.source)!, ids.get(l.target)!])
    .filter(([a, b]) => a !== b && a != null && b != null).sort(([a, b], [c, d]) => a - c || b - d);
  const groups = communities(nodes.length, edges);
  const region: number[] = [];
  const hubs: Hub[] = groups.map((group, i) => {
    group.forEach(a => region[a] = i);
    const angle = i * 2.39996, r = 1050 * Math.sqrt(i);
    return { radius: Math.sqrt(group.length) * 104 + 120, x: r * Math.cos(angle) * 1.18, y: r * Math.sin(angle) * .91 };
  });
  const between = new Map<number, SimulationLinkDatum<Hub> & { weight: number }>();
  const within: SimulationLinkDatum<Node>[] = [], external: SimulationLinkDatum<Node>[] = [];
  for (const [source, target] of edges) {
    const a = region[source], b = region[target];
    (a === b ? within : external).push({ source, target });
    if (a === b) continue;
    const id = Math.min(a, b) * hubs.length + Math.max(a, b);
    if (!between.has(id)) between.set(id, { source: hubs[a], target: hubs[b], weight: 0 });
    between.get(id)!.weight++;
  }
  forceSimulation(hubs).stop()
    .force('links', forceLink([...between.values()]).distance(l => (l.source as Hub).radius + (l.target as Hub).radius + 125)
      .strength(l => Math.sqrt(l.weight) * .008))
    .force('repel', forceManyBody().strength(-4200))
    .force('x', forceX().strength(.008)).force('y', forceY().strength(.024))
    .force('space', forceCollide<Hub>(d => d.radius).iterations(4)).tick(155);
  groups.forEach((group, i) => {
    const h = hubs[i];
    h.x *= distance;
    h.y *= distance;
    group.forEach((a, k) => {
      nodes[a].x = h.x + Math.cos(k * 2.39996) * 99 * Math.sqrt(k);
      nodes[a].y = h.y + Math.sin(k * 2.39996) * 99 * Math.sqrt(k);
    });
  });
  const sim = forceSimulation(nodes).stop().velocityDecay(.47)
    .force('in', forceLink(within).distance(240).strength(.064))
    .force('out', forceLink(external).distance(720).strength(.00165))
    .force('repel', forceManyBody().distanceMax(1050).strength(-1750))
    .force('x', forceX<Node>((_, i) => hubs[region[i]].x).strength(.038 + attraction))
    .force('y', forceY<Node>((_, i) => hubs[region[i]].y).strength(.040 + attraction))
    .force('space', forceCollide(radius));
  const save = (map = new Map<string, Point>()) => {
    for (const { id, x, y } of nodes) map.set(id, { x: x * 1.13, y: y * 1.08 });
    return map;
  };
  // Sample the actual solver. The last frame and the static layout share the same order.
  function capture() {
    if (!frames) return;
    const xy = new Float32Array(nodes.length * 2);
    nodes.forEach(({ x, y }, i) => { xy[2 * i] = x * 1.13; xy[2 * i + 1] = y * 1.08; });
    frames.push(xy);
  }
  if (frames) {
    capture();
    for (const steps of [2, 3, 5, 8, 13]) { sim.tick(steps); capture(); }
  } else sim.tick(31);
  if (origin) save(origin);
  sim.tick(14);
  capture();
  sim.force('in', null).force('out', null).force('repel', null).force('x', null).force('y', null).tick(14);
  capture();
  return save();
}
