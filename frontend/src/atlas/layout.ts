import { symbolLabel, type Link, type Place } from './query';
import type { Point } from './force';
export { placeNodes, LARGE_MAP_SIZE, type Point } from './force';

// Keep the shortest unambiguous suffix. A full signature and location remain
// available in the inspector even for two equal names in different files.
export function captions(places: Place[]) {
  const names = places.map((p) => p.unit || p.name);
  const parts = new Map<string, string[]>();
  const duplicates = new Set<string>();
  const suffixOwners = new Map<string, string | null>();
  for (const name of names) {
    if (parts.has(name)) {
      duplicates.add(name);
      continue;
    }
    const path = name.split(/::|\//);
    parts.set(name, path);
    for (let depth = 1; depth <= path.length; depth++) {
      const key = path.slice(-depth).join('/');
      suffixOwners.set(key, suffixOwners.has(key) ? null : name);
    }
  }
  return names.map((name, i) => {
    const path = parts.get(name)!;
    let depth = 1;
    while (depth < path.length && suffixOwners.get(path.slice(-depth).join('/')) === null) depth++;
    const short = depth === path.length ? name : path.slice(-depth).join(name.includes('::') ? '::' : '/');
    return !places[i].unit && duplicates.has(name) ? symbolLabel(places[i], short) : short;
  });
}

export function referenceCounts(places: Place[], links: Link[]) {
  const sources = new Map(places.map(({ id }) => [id, new Set<string>()]));
  for (const { source, target, kind } of links) {
    if (source !== target && sources.has(source) && ['direct', 'virtual', 'include', 'inherits'].includes(kind))
      sources.get(target)?.add(source);
  }
  return new Map([...sources].map(([id, references]) => [id, references.size]));
}

// Bound every ring by the same scale so hit areas stay separate and size still
// encodes reference count, including when layout has compact neighborhoods.
export function ringClearance(points: Map<string, Point>, rings: Map<string, number>, max = 85) {
  const entries = [...rings].map(([id, radius]) => ({ ...points.get(id)!, radius }));
  entries.sort((a, b) => a.x - b.x);
  const widest = entries.reduce((m, p) => Math.max(m, p.radius), 0);
  let size = max;
  for (const [i, a] of entries.entries()) {
    for (let j = i + 1; j < entries.length; j++) {
      const b = entries[j];
      const x = b.x - a.x;
      if (x >= size * (a.radius + widest) / 2 + 3) break;
      const y = Math.abs(a.y - b.y);
      const sum = (a.radius + b.radius) / 2;
      if (x >= size * sum + 3 || y >= size * sum + 3) continue;
      size = Math.min(size, (Math.hypot(x, y) - 3) / sum);
    }
  }
  return Math.max(5, size);
}

export function overviewLinks(links: Link[], limit: number) {
  const chosen: Link[] = [];
  const count = new Map<string, number>();
  const pairs = new Set<string>();
  const strength = (l: Link) => Math.max(l.before_count, l.after_count);
  for (const l of [...links].sort((a, b) => strength(b) - strength(a) ||
    a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind))) {
    const from = count.get(l.source) ?? 0, to = count.get(l.target) ?? 0;
    if (l.source === l.target || from >= 2 || to >= 2) continue;
    const pair = JSON.stringify([l.source, l.target].sort());
    if (pairs.has(pair)) continue;
    pairs.add(pair);
    count.set(l.source, from + 1);
    count.set(l.target, to + 1);
    chosen.push(l);
    if (chosen.length >= limit) break;
  }
  return chosen;
}

export function directionalNode(id: string, points: Map<string, Point>, direction: Point) {
  const origin = points.get(id);
  if (!origin) return;
  let nearest: string | undefined;
  let best = Infinity;
  for (const [candidate, p] of points) {
    const dx = p.x - origin.x, dy = p.y - origin.y;
    const forward = dx * direction.x + dy * direction.y;
    const lateral = dy * direction.x - dx * direction.y;
    if (forward <= 0) continue;
    const cost = forward * forward + 4 * lateral * lateral;
    if (cost < best) {
      nearest = candidate;
      best = cost;
    }
  }
  return nearest;
}

export function placeOutsideNeighbors(saved: Map<string, Point>, places: Place[], center: Point, portrait = false) {
  const slots = new Map(saved);
  const extra = places.filter(({ id }) => !saved.has(id)).sort((a, b) => a.id.localeCompare(b.id));
  const radius = Math.max(5, Math.ceil(Math.sqrt(extra.length * (portrait ? 4 : 2))));
  const available: Point[] = [];
  for (let y = -radius; y <= radius; y++)
    for (let x = -radius; x <= radius; x++)
      if (x || y) available.push({ x: x * 98, y: y * 82 });
  const depth = (p: Point) => ((portrait ? 2.7 : 1) * p.x) ** 2 + p.y ** 2;
  available.sort((a, b) => depth(a) - depth(b));
  let next = 0;
  for (const { id } of extra) {
    let point: Point | undefined;
    for (; next < available.length; next++) {
      const offset = available[next];
      const candidate = { x: center.x + offset.x, y: center.y + offset.y };
      if ([...slots.values()].some((p) =>
        ((candidate.x - p.x) / 100) ** 2 + ((candidate.y - p.y) / 80) ** 2 < 1)) continue;
      point = candidate;
      next++;
      break;
    }
    slots.set(id, point ?? { x: center.x, y: center.y + 82 * ++next });
  }
  return slots;
}

// At each intervening node, compare the two arcs at its projection onto
// the chord. Use the largest ring radius so zooming never flips the route.
export function arcBend(a: Point, b: Point, points: Point[]) {
  const x = b.x - a.x, y = b.y - a.y;
  const squared = x * x + y * y;
  const length = Math.sqrt(squared);
  if (!length) return 0;
  const bend = Math.min(35, length * 0.115);
  const alternate = -bend * 0.75;
  let normalRoom = 36, alternateRoom = 36;
  for (const p of points) {
    const u = p.x - a.x, v = p.y - a.y;
    const t = (u * x + v * y) / squared;
    if (t <= 0 || t >= 1) continue;
    const distance = (v * x - u * y) / length;
    const weight = 2 * t * (1 - t);
    normalRoom = Math.min(normalRoom, Math.abs(distance - weight * bend));
    alternateRoom = Math.min(alternateRoom, Math.abs(distance - weight * alternate));
  }
  return alternateRoom > normalRoom ? alternate : bend;
}
