import { islands, type LayoutSettings } from './islands';
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationNodeDatum } from 'd3-force';
export type Point = { x: number; y: number };
export const LARGE_MAP_SIZE = 80;

type Particle = SimulationNodeDatum & { id: string; x: number; y: number };
type Spring = { source: string | Particle; target: string | Particle; similarity: number; degree: number };

// A common simulation keeps the sparse overview and label-sized small maps stable.
export function placeNodes(saved: Map<string, Point>, places: { id: string }[], links: { source: string; target: string }[], portrait: boolean,
  large = Math.max(saved.size, places.length) >= LARGE_MAP_SIZE, origin?: Map<string, Point>, settings?: LayoutSettings,
  frames?: Float32Array[]) {
  const todo = places.filter((p) => !saved.has(p.id));
  if (!todo.length) return new Map(saved);
  const sx = large ? 1 : portrait ? 1.12 : 1.6;
  const sy = large ? 1 : portrait ? 0.78 : 0.92;
  const pinned: Particle[] = [...saved].map(([id, p]) => ({
    id, x: p.x / sx, y: p.y / sy, fx: p.x / sx, fy: p.y / sy,
  }));
  const fresh: Particle[] = [...todo].sort((a, b) => a.id.localeCompare(b.id)).map(({ id }, i) => {
    const angle = (i + pinned.length) * 2.39996323;
    const radius = Math.sqrt(i + pinned.length) * (large ? 140 : 102);
    return {
      id,
      x: Math.cos(angle) * radius * (portrait ? 0.76 : 1.25),
      y: Math.sin(angle) * radius * (portrait ? 1.27 : 0.86),
    };
  });
  const nodes = [...pinned, ...fresh];
  if (large && !saved.size && links.length) return islands(nodes, links, origin, settings, frames);
  const neighbors = new Map(nodes.map(({ id }) => [id, new Set<string>()]));
  const pairs = new Map<string, { source: string; target: string }>();
  for (const link of links) {
    if (link.source === link.target || !neighbors.has(link.source) || !neighbors.has(link.target)) continue;
    const [source, target] = [link.source, link.target].sort();
    neighbors.get(source)!.add(target);
    neighbors.get(target)!.add(source);
    pairs.set(JSON.stringify([source, target]), { source, target });
  }
  const connections: Spring[] = [...pairs.keys()].sort().map((key) => {
    const { source, target } = pairs.get(key)!;
    const peers = neighbors.get(source)!, others = neighbors.get(target)!;
    const [smaller, larger] = peers.size <= others.size ? [peers, others] : [others, peers];
    let shared = 0;
    for (const id of smaller) if (larger.has(id)) shared++;
    return { source, target, similarity: shared / Math.sqrt(peers.size * others.size), degree: larger.size };
  });
  const simulation = forceSimulation(nodes).stop()
    // Shared neighbors tighten local springs. Popular dependencies pull less.
    .force('link', forceLink<Particle, Spring>(connections).id((n) => n.id)
      .distance(({ similarity }) => large ? 180 - 65 * similarity : 220 - 111 * similarity)
      .strength(({ similarity, degree }) => large
        ? Math.min(1, (0.008 + 40 * similarity ** 3) / degree ** 0.49)
        : (0.1 + 3.4 * similarity ** 2) / degree ** 0.32))
    .force('charge', forceManyBody().strength(large ? -900 : -47).distanceMax(large ? 2600 : 900))
    .force('collision', forceCollide(large ? 54 : 66).iterations(large ? 1 : 3))
    .force('x', forceX().strength(large ? portrait ? 0.00525 : 0.003 : portrait ? 0.07 : 0.001))
    .force('y', forceY().strength(large ? portrait ? 0.003 : 0.00525 : portrait ? 0.001 : 0.017));
  const snapshot = (out = new Map<string, Point>()) => {
    for (const { id, x, y } of nodes) out.set(id, saved.get(id) ?? { x: x * sx, y: y * sy });
    return out;
  };
  // Keep one intermediate physics snapshot. CSS interpolates to the final positions.
  simulation.tick(large ? 32 : 72);
  if (origin) snapshot(origin);
  simulation.tick(large ? 12 : 24);
  // Finish with the collision constraint while the other forces are idle.
  simulation.force('link', null).force('charge', null).force('x', null).force('y', null).tick(large ? 12 : 24);
  return snapshot();
}
