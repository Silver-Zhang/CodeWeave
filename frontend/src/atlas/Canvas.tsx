import NodeMark from './NodeMark';
import useRingDrag from './useRingDrag';
import { gather } from './gather';
import type { Trace } from './impact';
import { DEFAULT_LAYOUT, type LayoutSettings } from './islands';
import ZoomBar from './ZoomBar';
import { memo, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import {
  Background,
  BaseEdge,
  type Edge,
  type EdgeProps,
  ConnectionMode,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ViewportPortal,
  getViewportForBounds,
  type Viewport,
  type NodeProps,
  type Node,
  type OnMove,
} from '@xyflow/react';
import {
  symbolLocation,
  changedLink,
  definitionLine,
  placeName,
  changes,
  impactText,
  type Impact,
  kinds,
  linkId,
  mainLinks,
  relations,
  type Place,
  type Link,
} from './query';

import {
  arcBend, captions, directionalNode, LARGE_MAP_SIZE, overviewLinks, placeNodes,
  placeOutsideNeighbors, referenceCounts, ringClearance, type Point,
} from './layout';
import './canvas.css';

export interface Camera {
  positions: Map<string, Point>;
  view?: Viewport;
  large?: { portrait: boolean };
  fitted?: boolean;
  settingsKey?: string;
  reset?: number;
}
type Tile = Node<{
  impact?: Impact;
  place: Place;
  caption: string;
  location?: string;
  references?: number;
  motionEnabled: boolean;
  ring: number;
  dim: boolean;
  active: boolean;
  spotCaption: boolean;
  captionAbove: boolean;
  captionBeside: boolean;
  landmark: boolean;
  landmarkAbove: boolean;
}, 'place'>;
const W = 152,
  H = 82;
const measured = { width: W, height: H };
const ringCenter = { x: W / 2, y: 22 };
// Incoming and outgoing edges share the fixed center, even before DOM measurement.
const handles: Tile['handles'] = [
  { ...ringCenter, type: 'source', position: Position.Right, width: 0, height: 0 },
];
const minimumLargeZoom = 0.012;
const equalRing = 0.84;
const hoverLinkLimit = 24;
const noCaptionSides = new Map<string, boolean>();
type SpotLabel = { above: boolean; beside: boolean; offset: number };
const noSpotLabels = new Map<string, SpotLabel>();
const noHighlightedNodes = new Set<string>();
const directions: Record<string, Point> = {
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
};
function subtitle(p: Place) {
  if (p.kind === 'instances') return kinds.instances + ' · ' + p.count;
  if (p.distance != null) return '距离 ' + p.distance;
  if (p.expandable) return p.count + ' 项';
  return p.unit ? p.name : kinds[p.kind] ?? p.kind;
}
const PlaceTile = memo(function PlaceTile({
  place: p, impact, caption, location, references, motionEnabled, ring, dim, active, spotCaption, captionAbove, captionBeside, landmark, landmarkAbove,
}: Tile['data']) {
  const mark = changes[p.change];
  const line = definitionLine(p);
  const fullCaption = spotCaption && p.name.split(/(?<=::|\/)|(?<=[a-z0-9])(?=[A-Z])/)
    .flatMap((part, index) => [part, <wbr key={index} />]);
  return (
    <div
      className={[
        'tile',
        motionEnabled ? '' : 'nopan',
        p.change,
        dim ? 'dim' : '',
        active ? 'active' : '',
        spotCaption ? 'spot-caption' : '',
        captionAbove ? 'caption-above' : '',
        captionBeside ? 'caption-beside' : '',
        landmark ? 'landmark-caption' : '',
        landmarkAbove ? 'landmark-above' : '',
        p.expandable ? 'region' : '',
      ].join(' ')}
      data-impact={impact}
      title={[placeName(p), location, kinds[p.kind] ?? p.kind, mark, impact && impactText[impact],
        references === undefined ? undefined : references + ' 个不同引用来源',
        motionEnabled ? '拖动带动相连节点，按住 Ctrl 移动鼠标只移动此节点' : '节点固定，可在布局中开启动效'].filter(Boolean).join(' · ')}
      style={references === undefined ? undefined : {
        '--ring': `calc(${equalRing} + var(--preview-contrast, var(--ring-contrast)) * ${ring})`,
        '--diameter': 'calc(var(--map-diameter) * var(--ring))',
        '--rim': 'calc(var(--map-rim) / var(--ring))',
      } as CSSProperties}
    >
      <NodeMark change={p.change} />
      {line || location ? (
        <strong className="instance">
          <span>{fullCaption || (location ? p.name.split('::').at(-1) : caption)}</span>
          <span>{location ?? '定义 L' + line}</span>
        </strong>
      ) : (
        <strong>{fullCaption || caption}</strong>
      )}
      <small>
        {subtitle(p)}
        {mark && <b> · {mark.slice(2)}</b>}
      </small>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});
function linkColor(link: Link) {
  if (link.change === 'removed') return 'var(--red)';
  if (link.change === 'added') return 'var(--green)';
  return changedLink(link) ? 'var(--gold)' : 'var(--wire)';
}

function Arc({
  id,
  data,
  sourceX: x,
  sourceY: y,
  targetX: u,
  targetY: v,
  style,
  markerEnd,
  interactionWidth,
  label,
}: EdgeProps) {
  const len = Math.hypot(u - x, v - y) || 1,
    dx = (u - x) / len,
    dy = (v - y) / len;
  const bend = Number(data?.bend);
  const cx = (x + u) / 2 - dy * bend,
    cy = (y + v) / 2 + dx * bend;
  // Trim along the curve tangents, in the same coordinate system as the ring.
  const trim = (px: number, py: number, gap: number) => {
    const factor = gap / (Math.hypot(cx - px, cy - py) || 1);
    return [px + (cx - px) * factor, py + (cy - py) * factor];
  };
  const sourceGap = Number(data?.sourceGap), targetGap = Number(data?.targetGap);
  const d = `M ${trim(x, y, Math.min(sourceGap, len * 0.42))} Q ${cx},${cy} ${trim(u, v, Math.min(targetGap, len * 0.42))}`;
  const r = sourceGap / Math.SQRT2;
  const loop = `M ${x - r},${y - r} c -58 -70 ${58 + r * 2} -70 ${r * 2} 0`;
  return (
    <BaseEdge
      id={id}
      path={len < 2 ? loop : d}
      style={style}
      markerEnd={markerEnd}
      label={label}
      labelX={cx}
      labelY={cy}
      labelBgStyle={{ fill: 'var(--surface)' }}
      labelStyle={{ fill: 'var(--ink)' }}
      interactionWidth={interactionWidth}
    />
  );
}
const edgeTypes = { arc: Arc };
const nodeTypes = { place: ({ data }: NodeProps<Tile>) => <PlaceTile {...data} /> };
interface Props {
  motionEnabled: boolean;
  contrast?: number;
  settings?: LayoutSettings;
  layoutControl?: ReactNode;
  traces?: Trace[];
  traceFocus?: string;
  impact?: Map<string, Impact>;
  suspendHover?: boolean;
  camera: Camera;
  places: Place[];
  links: Link[];
  selection?: string;
  reveal?: string;
  edge?: string;
  select: (id?: string, edge?: string) => void;
  expand: (place: Place) => void;
  dark: boolean;
  allLinks?: boolean;
  onDemand?: boolean;
  spotlight?: { id: string; direction: 'in' | 'out'; ids: Set<string> };
}
function stageSize(target: HTMLElement) {
  const stage = target.parentElement!;
  return stage.clientWidth + ':' + stage.clientHeight;
}

function fit(points: Point[], target: HTMLElement, minZoom: number, focus = false) {
  const x = points.map((p) => p.x),
    y = points.map((p) => p.y);
  const frame = target.getBoundingClientRect();
  const controls = target.closest('.workspace')?.querySelector('.trail')?.getBoundingClientRect();
  const zoom = target.querySelector('.zoom')?.getBoundingClientRect();
  const pixel = (n: number): `${number}px` => `${Math.round(n)}px`;
  const padded = focus || minZoom === minimumLargeZoom;
  const topOverlap = controls && controls.top < frame.top + frame.height / 3
    ? Math.max(0, controls.bottom - frame.top) : 0;
  const bottomOverlap = controls && controls.top > frame.top + frame.height / 2 && controls.top < frame.bottom
    ? frame.bottom - controls.top : 0;
  const bottom = Math.max(zoom ? frame.bottom - zoom.top : 0, bottomOverlap);
  const reserve = padded ? 0 : target.clientHeight < 300 ? 32 : 20;
  const width = target.clientWidth;
  const side = pixel(focus ? Math.min(80, width * 0.19) : Math.min(50, width * 0.08));
  const fitted = getViewportForBounds(
    {
      x: Math.min(...x),
      y: Math.min(...y),
      width: Math.max(...x) - Math.min(...x) + W,
      height: Math.max(...y) - Math.min(...y) + H,
    },
    width,
    target.clientHeight - reserve,
    focus ? minimumLargeZoom : minZoom,
    focus ? 1.35 : 1.15,
    padded ? {
      left: side, right: side,
      top: pixel(Math.min(frame.height / 3, Math.max(focus ? 33 : 14, topOverlap + 8))),
      bottom: pixel(Math.min(frame.height / 3, Math.max(24, bottom + 8))),
    } : 0.18,
  );
  return { ...fitted, y: fitted.y + reserve * 0.35 };
}

function overviewCaptions(places: Place[], positions: Map<string, Point>, labels: string[],
  counts: Map<string, number>, diameter: number, width: number, height: number, rings?: Map<string, number>) {
  const visible = new Map<string, boolean>();
  if (width <= 48 || height <= 70 || !places.length) return { visible, scale: 0 };
  const points = places.map(({ id }) => positions.get(id)!);
  const left = Math.min(...points.map((p) => p.x)), top = Math.min(...points.map((p) => p.y));
  const spanX = Math.max(...points.map((p) => p.x)) - left, spanY = Math.max(...points.map((p) => p.y)) - top;
  // At reading zoom, reserve a 152 × 34 box in graph coordinates. Panning and
  // zooming then transform the labels and rings together without reflow.
  const scale = rings ? 1 : Math.min((width - 48) / (spanX + W), (height - 58) / (spanY + H));
  const plot = points.map(({ x, y }, i) => ({
    x: (x - left) * scale, y: (y - top) * scale,
    radius: rings ? diameter * rings.get(places[i].id)! / 2 : 0,
  }));
  const ranked = places.map(({ id, kind }, i) => ({ id, kind, i, count: counts.get(id) ?? 0 }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  const files = ranked.filter((p) => p.kind === 'file');
  const boxes: { x: number; y: number; width: number }[] = [];
  const maximum = width < 460 ? 5 : 9;
  const halfHeight = rings ? 17 : 8;
  for (const p of !rings && files.length ? files : ranked) {
    const { x, y, radius } = plot[p.i];
    const gap = rings ? radius + 20 : diameter * scale * 0.68 + 8;
    const textWidth = rings ? 152 : Math.min(width < 460 ? 75 : 110, labels[p.i].length * 6 + 8);
    const preferred = y > spanY * scale / 2 ? [true, false] : [false, true];
    for (const above of preferred) {
      const labelY = y + (above ? -gap : gap);
      if (!rings && (x - textWidth / 2 < -14 || x + textWidth / 2 > spanX * scale + 14 ||
          labelY < -10 || labelY > spanY * scale + 10)) continue;
      if (boxes.some((box) => Math.abs(box.x - x) < (box.width + textWidth) / 2 + 5 &&
          Math.abs(box.y - labelY) < halfHeight * 2)) continue;
      if (plot.some((dot) => Math.abs(dot.x - x) < textWidth / 2 + dot.radius + 3 &&
          Math.abs(dot.y - labelY) < halfHeight + dot.radius + 1)) continue;
      boxes.push({ x, y: labelY, width: textWidth });
      visible.set(p.id, above);
      break;
    }
    if (!rings && visible.size === maximum) break;
  }
  return { visible, scale };
}

function alignLayout(slots: Camera['positions'], previous: Camera['positions'], selected?: string) {
  const before = selected ? previous.get(selected) : undefined;
  const after = selected ? slots.get(selected) : undefined;
  let dx = 0, dy = 0, count = 0;
  if (before && after) {
    dx = before.x - after.x;
    dy = before.y - after.y;
  } else {
    for (const [id, point] of slots) {
      const old = previous.get(id);
      if (!old) continue;
      dx += old.x - point.x;
      dy += old.y - point.y;
      count++;
    }
    if (count) {
      dx /= count;
      dy /= count;
    }
  }
  return new Map([...slots].map(([id, { x, y }]) => [id, { x: x + dx, y: y + dy }]));
}

function useGraphLayout({ camera, places, links, spotlight, selection, settings, motionEnabled }: Props) {
  const [revision, setRevision] = useState(0);
  const tuned = settings !== undefined;
  const { spacing, cohesion, separation } = settings ?? DEFAULT_LAYOUT;
  const plan = useMemo(() => {
    const same = !places.length || places.some(({ id }) => camera.positions.has(id));
    const portrait = window.innerWidth < 600 && window.innerHeight > window.innerWidth;
    const mode = (same && camera.large) || (places.length >= LARGE_MAP_SIZE ? { portrait } : undefined);
    const keep = same && Boolean(mode) === Boolean(camera.large);
    const tuning = tuned && mode && !spotlight ? { spacing, cohesion, separation } : undefined;
    const settingsKey = tuning ? `${spacing}:${cohesion}:${separation}:${camera.reset ?? 0}` : undefined;
    const reflow = settingsKey !== undefined && settingsKey !== camera.settingsKey && keep;
    const saved = keep && !reflow ? camera.positions : new Map<string, Point>();
    const center = spotlight && camera.positions.get(spotlight.id);
    const animated = motionEnabled && places.length > 1 && !keep && !spotlight;
    const origin = animated && !tuning ? new Map<string, Point>() : undefined;
    const frames = animated && tuning ? [] as Float32Array[] : undefined;
    const args: Parameters<typeof placeNodes> = [saved, places, links, mode?.portrait ?? portrait, !!mode, origin, tuning, frames];
    if (mode && !center && places.some(({ id }) => !saved.has(id))) {
      const previous = reflow && places.every(({ id }) => camera.positions.has(id)) ? camera.positions : undefined;
      return { mode, keep, settingsKey, job: args, previous, previousKey: camera.settingsKey };
    }
    const slots = center ? placeOutsideNeighbors(saved, places, center, portrait) : placeNodes(...args);
    return { mode, keep, settingsKey, slots, origin };
  }, [camera, camera.reset, places, links, spotlight, tuned, spacing, cohesion, separation, revision, motionEnabled]);

  const { job, previous } = plan;
  type Job = Parameters<typeof placeNodes>;
  type Solution = { slots: Camera['positions']; origin?: Camera['positions']; frames?: Float32Array[] };
  const [done, finish] = useState<(Solution & { job: Job })>();
  const latestJob = useRef(job);
  const selected = useRef(selection);
  useLayoutEffect(() => { latestJob.current = job; }, [job]);
  useLayoutEffect(() => { selected.current = selection; }, [selection]);
  useEffect(() => {
    if (!job) return;
    const [saved, nodes, edges, portrait, large, origin, tuning, frames] = job;
    let active = true;
    let worker: Worker | undefined;
    const accept = (solution: Solution) => {
      if (!active || latestJob.current !== job) return;
      active = false;
      const slots = previous ? alignLayout(solution.slots, previous, selected.current) : solution.slots;
      finish({ job, slots, origin: solution.origin, frames: solution.frames });
    };
    const fallback = () => {
      if (active && latestJob.current === job) accept({ slots: placeNodes(...job), origin, frames });
    };
    try {
      worker = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<Solution>) => { worker!.terminate(); accept(data); };
      worker.onerror = (event) => { event.preventDefault(); worker!.terminate(); fallback(); };
      // Layout parameters and topology are sufficient. Files and profile labels stay in the UI.
      worker.postMessage([saved, nodes.map(({ id }) => ({ id })),
        edges.map(({ source, target }) => ({ source, target })), portrait, large, origin, tuning, frames] satisfies Job);
    } catch {
      worker?.terminate();
      fallback();
    }
    return () => { active = false; worker?.terminate(); };
  }, [job, previous]);
  return useMemo(() => {
    const pending = !!job && done?.job !== job;
    const result = job ? (pending ? previous && { slots: previous, origin: undefined } : done) : plan;
    if (!result?.slots) return;
    const { slots, origin } = result;
    const visible = new Map(places.map(({ id }) => [id, slots.get(id)!]));
    function drop(changes: Map<string, Point>) {
      camera.positions = new Map(slots);
      for (const [id, point] of changes) camera.positions.set(id, point);
      camera.fitted = false;
      setRevision(v => v + 1);
    }
    return { slots, mode: plan.mode, keep: plan.keep, settingsKey: pending ? plan.previousKey : plan.settingsKey,
      origin, visible, drop, frames: 'frames' in result ? result.frames : undefined };
  }, [plan, job, previous, done, places, camera]);
}

export default function Canvas(props: Props) {
  const layout = useGraphLayout(props);
  if (!layout) return <div className="empty" role="status">排列节点…</div>;
  return <Scene {...props} layout={layout} />;
}

function Scene({ camera, places, links, selection, edge, select, expand, dark, allLinks, onDemand, spotlight, layout, impact, reveal, traces, traceFocus, suspendHover, layoutControl, settings, motionEnabled, contrast = 50 }:
  Props & { layout: NonNullable<ReturnType<typeof useGraphLayout>> }) {
  const holder = useRef<HTMLDivElement>(null);
  // The map fills the stage. The inspector changes only the usable area for
  // explicit actions such as fitting callers, never the camera itself.
  const [size, setSize] = useState({ width: 0, height: 0, stage: '' });
  useLayoutEffect(() => {
    const el = holder.current!;
    const stage = el.parentElement!;
    function resize() {
      const frame = spotlight ? el : stage;
      const width = frame.clientWidth, height = frame.clientHeight, key = stageSize(el);
      setSize((prev) => prev.width === width && prev.height === height && prev.stage === key
        ? prev : { width, height, stage: key });
    }
    const observer = new ResizeObserver(resize);
    observer.observe(stage);
    resize();
    return () => observer.disconnect();
  }, [spotlight]);
  const [view, move] = useState<Viewport>(camera.view ?? { x: 0, y: 0, zoom: 1 });

  const [hovered, hover] = useState<string>();
  const [focused, focus] = useState<string>();
  const moving = useRef(false);
  const hoverTimer = useRef<number | undefined>(undefined);
  const hoverTarget = useRef<string | undefined>(undefined);
  const leaveNode = useCallback(() => {
    window.clearTimeout(hoverTimer.current);
    hoverTarget.current = undefined;
    hover(undefined);
  }, []);
  useLayoutEffect(() => () => window.clearTimeout(hoverTimer.current), []);
  useLayoutEffect(() => { leaveNode(); }, [layout.settingsKey, leaveNode]);
  const [motion, animate] = useState<{ layout: Camera['positions']; points?: Camera['positions'] }>();
  // Only a completed worker result changes the key. Panel and selection changes
  // leave both the camera and the node transitions alone.
  useLayoutEffect(() => {
    if (!motionEnabled || !layout.settingsKey || !camera.settingsKey || layout.settingsKey === camera.settingsKey) return;
    const viewport = holder.current?.querySelector('.react-flow__viewport');
    if (!viewport) return;
    const nodes = viewport.querySelector('.react-flow__nodes');
    // A dense map can promote one compositor layer per ring. Fade a single
    // foreground wash instead, without animating any ancestor of the nodes.
    const dense = nodes && nodes.childElementCount >= LARGE_MAP_SIZE;
    const target = dense ? viewport.closest('.react-flow__renderer') : viewport;
    const effect = dense ? 'reflow-dense' : 'reflowing';
    const source = dense ? target : nodes;
    target?.classList.add(effect);
    const stop = (event?: Event) => {
      if (!event || event.target === source) target?.classList.remove(effect);
    };
    source?.addEventListener('animationend', stop);
    source?.addEventListener('animationcancel', stop);
    return () => {
      source?.removeEventListener('animationend', stop);
      source?.removeEventListener('animationcancel', stop);
      stop();
    };
  }, [camera, layout.settingsKey, motionEnabled]);
  const previousSpotlight = useRef('');
  const fittedSize = useRef('');
  const change = useCallback((next: Viewport) => {
    if (!spotlight) camera.view = next;
    move(next);
  }, [camera, spotlight]);
  const spotlightIds = spotlight?.ids ?? noHighlightedNodes;
  const spotlightKey = spotlight && JSON.stringify([spotlight.id, spotlight.direction, [...spotlightIds].sort()]);
  const large = !!layout.mode;
  const minZoom = large ? minimumLargeZoom : 0.12;
  const frame = spotlight ? undefined : motion?.layout === layout.slots ? motion.points : layout.origin;
  const points = useMemo(() => [...layout.visible.values()], [layout.visible]);
  const fitPoints = useMemo(() => {
    if (!layout.origin) return points;
    return [...points, ...layout.origin.values()];
  }, [layout.origin, points]);
  const fitOverview = useCallback((data: Point[]) => {
    const target = holder.current!;
    if (!data.length) return;
    if (!spotlightKey) {
      camera.fitted = true;
      fittedSize.current = stageSize(target);
    }
    change(fit(data, target, minZoom));
  }, [camera, change, minZoom, spotlightKey]);
  useLayoutEffect(() => {
    const target = holder.current!;
    if (spotlightKey) {
      const focusPoints = [...spotlightIds].flatMap((id) => {
        const p = layout.visible.get(id);
        return p ? [p] : [];
      });
      if (!focusPoints.length) return;
      const fittedKey = spotlightKey + ':' + focusPoints.length + ':' + stageSize(target);
      if (previousSpotlight.current !== fittedKey) {
        previousSpotlight.current = fittedKey;
        move(fit(focusPoints, target, minZoom, true));
      }
      return;
    }
    const fresh = camera.positions !== layout.slots && !layout.keep;
    camera.positions = layout.slots;
    camera.large = layout.mode;
    camera.settingsKey = layout.settingsKey;
    const restoring = !!previousSpotlight.current;
    previousSpotlight.current = '';
    if (restoring && camera.view) move(camera.view);
    else if (fresh || !camera.view) fitOverview(fitPoints);
  }, [camera, fitOverview, fitPoints, layout, minZoom, size.stage, spotlightIds, spotlightKey]);
  useLayoutEffect(() => {
    const point = reveal && layout.visible.get(reveal);
    if (!point) return;
    camera.fitted = false;
    const next = centerOn(point, Math.max(1, view.zoom));
    change(next);
    // Animate the landing, not the graph data. Keep React Flow's viewport
    // culling even when a search jumps from the full map into a tiny region.
    const scene = holder.current!;
    const layer = scene.querySelector<HTMLElement>('.react-flow__renderer');
    if (!motionEnabled || !settings || !layer?.animate) return;
    const dx = view.x - next.x + (point.x + ringCenter.x) * (view.zoom - next.zoom);
    const dy = view.y - next.y + (point.y + ringCenter.y) * (view.zoom - next.zoom);
    const travel = Math.min(1, 56 / (Math.hypot(dx, dy) || 1));
    const flight = layer.animate([
      { translate: dx * travel + 'px ' + dy * travel + 'px', scale: Math.max(.84, view.zoom / next.zoom), opacity: .68 },
      { translate: '0px 0px', scale: 1, opacity: 1 },
    ], { duration: 240, easing: 'cubic-bezier(.2,.64,.32,1)' });
    const events = new AbortController();
    layer.classList.add('locating');
    const stop = () => {
      events.abort();
      layer.classList.remove('locating');
      flight.cancel();
    };
    const options = { signal: events.signal, capture: true, passive: true };
    layer.addEventListener('animationend', e => { if (e.animationName === 'atlas-locate') stop(); }, options);
    scene.addEventListener('pointerdown', stop, options);
    scene.addEventListener('wheel', stop, options);
    return stop;
  }, [reveal]);
  useEffect(() => {
    if (!layout.origin) return;
    let done = 0;
    const start = requestAnimationFrame(() => {
      animate({ layout: layout.slots, points: layout.slots });
      done = window.setTimeout(() => animate({ layout: layout.slots }), 260);
    });
    return () => { cancelAnimationFrame(start); window.clearTimeout(done); };
  }, [layout]);
  useLayoutEffect(() => {
    if (size.stage && !spotlightKey && large && camera.fitted && fittedSize.current !== size.stage)
      fitOverview(points);
  }, [camera, fitOverview, large, points, size.stage, spotlightKey]);

  const topology = useMemo(() => {
    const byName = new Map<string, Place[]>();
    for (const p of places) {
      if (!byName.has(p.name)) byName.set(p.name, []);
      byName.get(p.name)!.push(p);
    }
    const locations = places.map((p) => symbolLocation(p, byName.get(p.name)!));
    const ids = new Map(places.map((p, i) => [p.id, [placeName(p), locations[i]].filter(Boolean).join(' · ')]));
    const shown = links.filter((l) => ids.has(l.source) && ids.has(l.target));
    const incident = new Map<string, Link[]>();
    for (const l of shown) {
      for (const id of new Set([l.source, l.target])) {
        if (!incident.has(id)) incident.set(id, []);
        incident.get(id)!.push(l);
      }
    }
    if (large) {
      const strength = (l: Link) => Math.max(l.before_count, l.after_count);
      for (const values of incident.values()) values.sort((a, b) => strength(b) - strength(a));
    }
    const counts = referenceCounts(places, shown);
    const weights = new Map(places.map(({ id }) =>
      [id, Math.min(large ? 1.46 : 1.2, 0.72 + 0.095 * Math.log2(1 + (counts.get(id) ?? 0))) - equalRing]));
    return { locations, ids, shown, incident, counts, weights, labels: captions(places),
      main: new Set(large ? overviewLinks(shown, Math.min(58, Math.ceil(places.length / 3))) : []),
    };
  }, [large, links, places]);
  const geometry = useMemo(() => ({
    ...topology,
    rings: new Map([...topology.weights].map(([id, weight]) => [id, equalRing + weight * contrast / 50])),
  }), [topology, contrast]);
  // Spacing changes positions, not the graph. Bend only the links being drawn.
  const bendFor = useCallback((link: Link) => {
    const a = layout.slots.get(link.source)!, b = layout.slots.get(link.target)!;
    return large ? Math.min(37, Math.hypot(b.x - a.x, b.y - a.y) * 0.095) : arcBend(a, b, points);
  }, [large, layout.slots, points]);
  const clearance = useMemo(() => ringClearance(layout.slots, geometry.rings, large ? 85 : 68),
    [layout.slots, geometry.rings, large]);

  const { press, track, wire, cancel } = useRingDrag(view, layout.visible, geometry.incident, geometry.rings, clearance, layout.drop, leaveNode, motionEnabled);
  const leaveUnlessHeld = useCallback(() => { if (!cancel.current) leaveNode(); }, [cancel, leaveNode]);
  const interactive = !suspendHover && !impact && (large || onDemand);
  const emphasis = spotlight?.id ?? selection ?? (interactive ? hovered ?? focused : undefined);
  useLayoutEffect(() => {
    if (!interactive || selection) leaveNode();
    if (!interactive) focus(undefined);
  }, [interactive, leaveNode, selection]);
  const related = useMemo(() => {
    const nodes = spotlight ? new Set(spotlightIds) : new Set([emphasis]);
    const active = new Set<Link>();
    const preferred = new Set<Link>();
    const neighbors = emphasis ? geometry.incident.get(emphasis) ?? [] : [];
    const shown = spotlight ? neighbors.filter((l) =>
        (l.kind === 'direct' || l.kind === 'virtual') &&
        (spotlight.direction === 'in' ? l.target === spotlight.id : l.source === spotlight.id) &&
        nodes.has(l.source) && nodes.has(l.target))
      : large && !selection ? neighbors.slice(0, hoverLinkLimit) : neighbors;
    const picked = edge && !spotlight ? geometry.shown.find((l) => linkId(l) === edge) : undefined;
    for (const l of picked ? [...shown, picked] : shown) {
      active.add(l);
      if (spotlight && (edge ? linkId(l) === edge :
        selection !== spotlight.id && (spotlight.direction === 'in' ? l.source : l.target) === selection)) {
        preferred.add(l);
      }
      nodes.add(l.source);
      nodes.add(l.target);
    }
    return { nodes, active, preferred };
  }, [edge, emphasis, geometry, large, selection, spotlight, spotlightIds]);
  // Transform the viewport during a wheel gesture; rescale ring styles and labels only when it ends.
  const [gesture, setGesture] = useState<number>();
  const zoomLevel = gesture ?? view.zoom;
  const tiny = zoomLevel < 0.55;
  const overview = large && tiny;
  // Keep edge geometry stable through small wheel deltas and every pan event.
  const paintZoom = large && !spotlight ? 2 ** (Math.round(Math.log2(zoomLevel) * 12) / 12) : zoomLevel;
  const previewDiameter = useMemo(() => frame ? ringClearance(frame, geometry.rings, clearance)
    : clearance, [frame, clearance, geometry.rings]);
  const diameter = Math.min(previewDiameter, large ? Math.max(29, 11 / paintZoom) : Math.max(28, 17 / paintZoom));
  const played = useRef<Float32Array[]>(undefined);
  useLayoutEffect(() => {
    const frames = layout.frames;
    if (!frames?.length || played.current === frames || camera.view !== view) return;
    played.current = frames;
    const changes = new Map(places.map(p => [p.id, p.change]));
    const rings = [...layout.slots.keys()].map(id => ({
      change: changes.get(id)!, radius: diameter * geometry.rings.get(id)! * view.zoom * 10 / 24,
    }));
    return gather(holder.current!, frames, rings, view);
  }, [layout.frames, view, dark]);
  const rim = Math.max(1.5, 32 / (diameter * paintZoom));
  const reading = large && !overview && !spotlight;
  const landmarks = useMemo(() => large ? overviewCaptions(places, layout.visible, geometry.labels, geometry.counts,
    reading ? Math.min(29, clearance) : clearance, size.width, size.height,
    reading ? geometry.rings : undefined) : undefined, [clearance, geometry, large, layout.visible, places, reading,
    size.height, size.width]);
  const landmarkLabels = !spotlight && landmarks && (reading || zoomLevel >= landmarks.scale * 0.86)
    ? landmarks.visible : noCaptionSides;
  const spotLabels = useMemo(() => {
    if (!spotlight) return noSpotLabels;
    const labels = new Map<string, SpotLabel>();
    const center = layout.visible.get(spotlight.id);
    if (!center) return labels;
    const peers = (spotlightIds.size <= 8 ? [...spotlightIds] : [spotlight.id])
      .filter((id) => layout.visible.has(id));
    const incomingHalf = [...spotlightIds].reduce((balance, id) =>
      balance + Math.sign((layout.visible.get(id)?.y ?? center.y) - center.y), 0);
    peers.sort((a, b) => a === spotlight.id ? -1 : b === spotlight.id ? 1
      : layout.visible.get(a)!.x - layout.visible.get(b)!.x || a.localeCompare(b));
    const width = size.width;
    const maxWidth = Math.min(176, width * 0.38);
    const projectPoint = (p: Point) => ({
      x: (p.x + ringCenter.x) * zoomLevel + view.x,
      y: (p.y + ringCenter.y) * zoomLevel + view.y,
    });
    const rings = peers.map((id) => ({
      ...projectPoint(layout.visible.get(id)!),
      radius: diameter * geometry.rings.get(id)! * zoomLevel / 2,
    }));
    // Sample the displayed arcs so labels can give nearby arrows room.
    const arcs = peers.length > 1 ? [...related.active].map((l) => {
      const from = projectPoint(layout.visible.get(l.source)!);
      const to = projectPoint(layout.visible.get(l.target)!);
      const dx = to.x - from.x, dy = to.y - from.y;
      const bend = bendFor(l) * zoomLevel / (Math.hypot(dx, dy) || 1);
      return Array.from({ length: 17 }, (_, i) => {
        const t = (i + 2) / 20;
        return {
          x: from.x + dx * t - 2 * dy * bend * t * (1 - t),
          y: from.y + dy * t + 2 * dx * bend * t * (1 - t),
        };
      });
    }) : [];
    const boxes: { x: number; y: number; halfWidth: number; halfHeight: number }[] = [];
    for (const id of peers) {
      const p = layout.visible.get(id)!;
      const index = places.findIndex((item) => item.id === id);
      const { x, y } = projectPoint(p);
      const name = places[index].name;
      const textWidth = name.length * 7 + 8;
      const halfWidth = Math.min(maxWidth, textWidth) / 2;
      const lines = Math.ceil(textWidth / Math.max(1, maxWidth));
      const wrapsQualifier = lines > 1 && /::|\//.test(name);
      const hasLocation = geometry.locations[index] || definitionLine(places[index]);
      const halfHeight = (lines + Number(wrapsQualifier) + Number(!!hasLocation)) * 7.5;
      const ringGap = diameter * geometry.rings.get(id)! * zoomLevel / 2 + 4;
      const preferAbove = id === spotlight.id ? incomingHalf > 0 : p.y < center.y;
      const offset = Math.min(32, halfWidth / 2);
      const options = [
        ...[preferAbove, !preferAbove].flatMap((above) =>
          [0, -offset, offset].map((shift) => ({ above, beside: false, shift }))),
        ...[-1, 1].map((side) => ({ above: false, beside: true, shift: side * (ringGap + halfWidth) })),
      ];
      const candidates = options.map(({ above, beside, shift }) => {
        const cx = x + shift, cy = beside ? y : y + (above ? -1 : 1) * (ringGap + halfHeight);
        const collisions = boxes.filter((box) => Math.abs(box.x - cx) < box.halfWidth + halfWidth + 3 &&
          Math.abs(box.y - cy) < box.halfHeight + halfHeight + 2).length;
        const hiddenRings = rings.filter((ring) => Math.abs(ring.x - cx) < halfWidth + ring.radius &&
          Math.abs(ring.y - cy) < halfHeight + ring.radius).length;
        const crossings = arcs.filter((arc) => arc.some((point) =>
          Math.abs(point.x - cx) < halfWidth + 2 && Math.abs(point.y - cy) < halfHeight + 2)).length;
        const overflow = Math.max(0, halfWidth - cx, cx + halfWidth - width,
          halfHeight - cy, cy + halfHeight - size.height);
        return { above, beside, shift, x: cx, y: cy,
          score: 16 * collisions + 9 * hiddenRings + 6 * crossings + 2 * overflow };
      });
      const best = candidates.reduce((fit, item) => item.score < fit.score ? item : fit);
      boxes.push({ x: best.x, y: best.y, halfWidth, halfHeight });
      labels.set(id, { above: best.above, beside: best.beside, offset: best.shift / zoomLevel });
    }
    return labels;
  }, [bendFor, diameter, geometry, layout.visible, places, size.height, size.width,
    related.active, spotlight, spotlightIds, view.x, view.y, zoomLevel]);
  // Only materialize individual edges where arrows or interaction are useful.
  const batch = large && allLinks && !spotlight && !impact;
  const nearby = batch && !overview && !gesture ? view : undefined;
  const viewportLinks = useMemo(() => {
    if (impact) return [];
    if (onDemand) return [...related.active];
    if (!large) return !allLinks && !spotlight && geometry.shown.length > places.length * 2
      ? mainLinks(geometry.shown, selection, edge) : geometry.shown;
    const active = new Set([...geometry.main, ...related.active]);
    if (batch) {
      const visible = new Set<string>();
      if (nearby) {
        for (const [id, p] of layout.visible) {
          const x = (p.x + ringCenter.x) * nearby.zoom + nearby.x;
          const y = (p.y + ringCenter.y) * nearby.zoom + nearby.y;
          if (x >= 0 && y >= 0 && x < size.width && y < size.height) visible.add(id);
        }
      }
      for (const l of geometry.shown)
        if (l.source === l.target || (visible.has(l.source) && visible.has(l.target))) active.add(l);
    }
    return [...active];
  }, [allLinks, batch, edge, geometry, large, layout.visible, nearby, onDemand, places.length, size, related.active,
    selection, spotlight, impact]);
  // At overview scale hundreds of dependencies can share just two SVG paths.
  const strokes = useMemo(() => {
    if (!traces?.length) return;
    const direct: string[] = [], indirect: string[] = [];
    for (const { from, to, direct: first } of traces) {
      const a = layout.visible.get(from)!, b = layout.visible.get(to)!;
      const dx = b.x - a.x, dy = b.y - a.y;
      const distance = Math.hypot(dx, dy);
      const start = diameter * geometry.rings.get(from)! / 2;
      const end = diameter * geometry.rings.get(to)! / 2;
      if (distance <= start + end) continue;
      (first ? direct : indirect).push(`M${a.x + dx * start / distance} ${a.y + dy * start / distance}L${b.x - dx * end / distance} ${b.y - dy * end / distance}`);
    }
    return { direct: direct.join(''), indirect: indirect.join('') };
  }, [diameter, geometry.rings, layout.visible, traces]);
  const backdrop = useMemo(() => {
    if (!batch) return;
    const foreground = new Set(viewportLinks);
    const strokes = new Map<string, string[]>();
    for (const link of geometry.shown) {
      if (foreground.has(link)) continue;
      const source = layout.visible.get(link.source)!, target = layout.visible.get(link.target)!;
      const color = linkColor(link);
      if (!strokes.has(color)) strokes.set(color, []);
      strokes.get(color)!.push('M' + Math.round(source.x) + ' ' + Math.round(source.y) +
        'L' + Math.round(target.x) + ' ' + Math.round(target.y));
    }
    return [...strokes].map(([color, segments]) => ({ color, d: segments.join('') }));
  }, [batch, geometry, layout.visible, viewportLinks]);
  const edges = useMemo<Edge[]>(() => (frame ? [] : viewportLinks).map((l) => {
    const id = linkId(l), bend = bendFor(l);
    const picked = id === edge;
    const connected = related.active.has(l);
    const focusedCall = !!spotlight && connected;
    const preferred = related.preferred.has(l);
    const changed = changedLink(l);
    const color = connected
      ? emphasis === l.target ? 'var(--incoming)' : 'var(--blue)'
      : linkColor(l);
    const pad = large ? Math.min(13, Math.max(2.5, 1.6 / paintZoom)) : Math.max(2.5, 1.6 / paintZoom);
    const from = layout.visible.get(l.source)!, to = layout.visible.get(l.target)!;
    const arcPixels = Math.hypot(from.x - to.x, from.y - to.y) * paintZoom;
    const marker = spotlight && connected ? Math.min(14, Math.max(7, arcPixels * 0.34)) / paintZoom
      : large ? Math.min(78, (connected ? 7 : 4) / paintZoom) : 13;
    const fixedStroke = large || !!spotlight;
    // Flow scales the entire SVG. Keep highlighted calls legible even at the overview scale.
    const stroke = preferred ? 3.5 : spotlight && connected ? 2.2 : large ? connected ? 1.55 : changed ? 1.2 : 0.9
      : connected ? 2.2 : changed ? 1.9 : 1.25;
    return {
      id: encodeURIComponent(id),
      source: encodeURIComponent(l.source),
      target: encodeURIComponent(l.target),
      type: 'arc',
      className: focusedCall ? 'focused-call' : undefined,
      interactionWidth: focusedCall ? (preferred ? 22 : 18) / paintZoom : 18,
      data: { bend,
        sourceGap: diameter * geometry.rings.get(l.source)! / 2 + pad,
        targetGap: diameter * geometry.rings.get(l.target)! / 2 + pad },
      ariaLabel: geometry.ids.get(l.source) + ' → ' + geometry.ids.get(l.target) + ' · ' +
        (relations[l.kind] ?? l.kind) + ' ' + changes[l.change],
      style: {
        stroke: color,
        strokeWidth: fixedStroke ? stroke / paintZoom : stroke,
        strokeDasharray: l.kind === 'virtual' ? '6 5' : l.kind === 'direct' ? undefined : '3 3',
        opacity: spotlight && !connected ? 0.065 :
          focusedCall && related.preferred.size > 0 && !preferred ? 0.35 :
          (emphasis || edge) && !connected ? large ? 0.15 : 0.2
          : connected || changed ? 1 : large ? 0.6 : 0.72,
      },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: marker, height: marker,
        markerUnits: fixedStroke ? 'userSpaceOnUse' : undefined },
      label: picked ? (relations[l.kind] ?? l.kind) + ' ' + changes[l.change] : undefined,
      // Raise the selected call above the other hit strokes where they meet.
      zIndex: preferred ? 5 : connected && large ? 4 : changed ? 1 : 0,
    };
  }), [bendFor, diameter, edge, emphasis, frame, geometry, large, layout.visible, paintZoom, related.active, related.preferred, spotlight, viewportLinks]);
  const nodeEmphasis = spotlight?.id ?? selection;
  const highlightedNodes = nodeEmphasis || edge ? related.nodes : noHighlightedNodes;
  const positions = frame ?? layout.slots;
  // Let compact module labels grow away from the middle of the graph.
  const moduleMidY = useMemo(() => {
    if (large || !points.length || !places.every((p) => p.kind === 'module')) return undefined;
    const ys = points.map((p) => p.y);
    return (Math.min(...ys) + Math.max(...ys)) / 2;
  }, [large, places, points]);
  const finalNodes = useMemo<Tile[]>(() => places.map((p, i) => ({
    id: encodeURIComponent(p.id),
    position: layout.visible.get(p.id)!,
    type: 'place',
    zIndex: p.id === nodeEmphasis && large ? 6 : spotLabels.has(p.id) ? 5 : p.change === 'unchanged' ? 2 : 3,
    width: W,
    height: H,
    measured,
    handles,
    style: spotLabels.has(p.id)
      ? { '--spot-offset': spotLabels.get(p.id)!.offset + 'px' } as CSSProperties : undefined,
    ariaLabel: [geometry.ids.get(p.id), changes[p.change], impact?.has(p.id) && impactText[impact.get(p.id)!]].filter(Boolean).join(' · '),
    data: {
      impact: impact?.get(p.id),
      place: p,
      caption: geometry.labels[i],
      location: geometry.locations[i],
      references: geometry.counts.get(p.id),
      motionEnabled,
      ring: geometry.weights.get(p.id)!,
      dim: Boolean((nodeEmphasis || edge) && !highlightedNodes.has(p.id)),
      active: p.id === selection || p.id === spotlight?.id,
      spotCaption: spotLabels.has(p.id),
      captionAbove: spotLabels.get(p.id)?.above ?? (moduleMidY != null && layout.visible.get(p.id)!.y < moduleMidY),
      captionBeside: spotLabels.get(p.id)?.beside ?? false,
      landmark: landmarkLabels.has(p.id),
      landmarkAbove: landmarkLabels.get(p.id) ?? false,
    },
  })), [edge, impact, layout.visible, geometry, highlightedNodes, landmarkLabels, large, moduleMidY, nodeEmphasis, places, selection,
    spotlight?.id, spotLabels, motionEnabled]);
  const nodes = useMemo(() => positions === layout.slots ? finalNodes :
    finalNodes.map((node) => ({ ...node, position: positions.get(node.data.place.id)! })),
  [positions, layout.slots, finalNodes]);
  function centerOn(point: Point, zoom: number): Viewport {
    const target = holder.current!;
    return {
      x: target.clientWidth / 2 - (point.x + ringCenter.x) * zoom,
      y: target.clientHeight / 2 - (point.y + ringCenter.y) * zoom,
      zoom,
    };
  }
  function zoom(by: number) {
    const target = holder.current!;
    const z = Math.max(minZoom, Math.min(2.5, view.zoom * by));
    if (!spotlight) camera.fitted = false;
    const point = emphasis && layout.visible.get(emphasis);
    if (large && by > 1 && point) {
      change(centerOn(point, z));
      return;
    }
    const adjust = (n: number, center: number) => center + ((n - center) * z) / view.zoom;
    change({
      zoom: z,
      x: adjust(view.x, target.clientWidth / 2),
      y: adjust(view.y, target.clientHeight / 2),
    });
  }
  function handleKeys(event: KeyboardEvent<HTMLDivElement>) {
    const item = event.target as HTMLElement;
    if (!item.matches('.react-flow__node,.react-flow__edge')) return;
    const id = decodeURIComponent(item.getAttribute('data-id')!);
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      if (item.matches('.react-flow__node')) select(id);
      else select(undefined, id);
      return;
    }
    const direction = directions[event.key];
    if (!large || !direction || event.altKey || event.ctrlKey || event.metaKey || !item.matches('.react-flow__node')) return;
    event.preventDefault();
    event.stopPropagation();
    const next = directionalNode(id, layout.visible, direction);
    if (!next) return;
    const target = holder.current!;
    const selector = '[data-id="' + CSS.escape(encodeURIComponent(next)) + '"].react-flow__node';
    const displayed = target.querySelector<HTMLElement>(selector);
    if (displayed) {
      displayed.focus({ preventScroll: true });
      return;
    }
    if (!spotlight) camera.fitted = false;
    change(centerOn(layout.visible.get(next)!, view.zoom));
    function restore(tries: number) {
      if (![item, document.body].includes(document.activeElement as HTMLElement)) return;
      const node = target.querySelector<HTMLElement>(selector);
      if (node) node.focus({ preventScroll: true });
      else if (tries > 0) requestAnimationFrame(() => restore(tries - 1));
    }
    requestAnimationFrame(() => restore(8));
  }
  const beginMove = useCallback<OnMove>((event) => {
    if (!event?.isTrusted) return;
    moving.current = true;
    if (large && !spotlight && event.type === 'wheel') setGesture(view.zoom);
    if (!spotlight) camera.fitted = false;
    leaveNode();
  }, [camera, spotlight, large, view.zoom, leaveNode]);
  const endMove = useCallback(() => { moving.current = false; setGesture(undefined); }, []);
  const moveOverNode = useCallback((event: MouseEvent, node: Tile) => {
    const id = node.data.place.id;
    // A ring may land under a stationary pointer as the graph mounts or refits.
    if (moving.current || cancel.current || event.buttons || hoverTarget.current === id) return;
    hoverTarget.current = id;
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => hover(id), 60);
  }, []);
  // Browsers can snap a touch click to a neighbouring ring. Keep the original
  // point, but only pick after React Flow has distinguished a click from a pan.
  const tap = useRef<string | undefined>(undefined);
  function nearest(point: Point) {
    const hit = document.elementFromPoint(point.x, point.y);
    const text = hit?.closest('strong')?.closest<HTMLElement>('.react-flow__node');
    if (text?.dataset.id) return decodeURIComponent(text.dataset.id);
    const bounds = holder.current!.getBoundingClientRect();
    const x = point.x - bounds.left - view.x;
    const y = point.y - bounds.top - view.y;
    let closest: string | undefined;
    let distance = 9;
    for (const [id, p] of layout.visible) {
      const d = Math.hypot(x - (p.x + ringCenter.x) * view.zoom, y - (p.y + ringCenter.y) * view.zoom);
      if (d < distance) { distance = d; closest = id; }
    }
    return closest;
  }
  const pick = useCallback((event: MouseEvent, node?: Tile) => {
    const candidate = tap.current;
    tap.current = undefined;
    select((event.detail ? candidate : undefined) ?? node?.data.place.id);
  }, [select]);
  const expandNode = useCallback((_: unknown, node: Tile) => expand(node.data.place), [expand]);
  const selectEdge = useCallback((_: unknown, item: Edge) => select(undefined, decodeURIComponent(item.id)), [select]);
  return (
    <div
      onPointerMoveCapture={track}
      onPointerDownCapture={(e) => {
        if (!frame && press(e)) window.clearTimeout(hoverTimer.current);
        tap.current = overview && !spotlight && !frame && e.isPrimary && (e.pointerType === 'touch' || innerWidth <= 850)
          ? nearest({ x: e.clientX, y: e.clientY }) : undefined;
      }}
      onKeyDownCapture={handleKeys}
      onFocusCapture={(event) => {
        const node = (event.target as HTMLElement).closest<HTMLElement>('.react-flow__node');
        if (interactive) focus(node?.dataset.id && node.matches(':focus-visible') ? decodeURIComponent(node.dataset.id) : undefined);
      }}
      onBlurCapture={(event) => {
        if (interactive && !(event.relatedTarget as HTMLElement | null)?.closest('.react-flow__node')) focus(undefined);
      }}
      onPointerLeave={interactive ? leaveUnlessHeld : undefined}
      style={
        {
          '--caption': Math.round(12 / paintZoom) + 'px',
          '--diameter': diameter + 'px',
          '--map-zoom': paintZoom,
          '--map-diameter': diameter + 'px',
          '--ring-contrast': contrast / 50,
          '--rim': rim,
          '--map-rim': large ? Math.min(5, rim) : rim,
          '--spot-label': Math.round(Math.min(176, 0.38 * Math.max(1, size.width)) / paintZoom) + 'px',
          '--landmark-label': Math.round((size.width < 460 ? 75 : 110) / paintZoom) + 'px',
        } as CSSProperties
      }
      className={
        'canvas' + (settings ? ' file-map' : '') + (motionEnabled ? '' : ' static-map') +
        (large ? ' large-map' : '') + (overview ? ' overview-map' : '') + (reading ? ' reading-map' : '') +
        (moduleMidY != null && !spotlight ? ' module-map' : '') +
        (spotlight ? ' spotlight-map' : '') + (frame ? ' motion-map' : '') +
        (onDemand && selection && !edge && !impact && edges.length >= LARGE_MAP_SIZE ? ' dense-selection' : '') +
        (impact?.size ? ' show-impact' : '') + (onDemand && hovered && !selection && !edge && !spotlight ? ' graph-hover' : '') +
        (zoomLevel < 0.18
          ? ' distant tiny mini micro'
          : zoomLevel < 0.35
          ? ' distant tiny mini'
          : zoomLevel < 0.48
          ? ' distant tiny compact'
          : tiny
          ? ' distant tiny'
          : zoomLevel < 0.82
          ? ' distant'
          : '')
      }
      ref={holder}
    >
      <ReactFlow
        nodes={nodes}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        edges={edges}
        colorMode={dark ? 'dark' : 'light'}
        viewport={view}
        onViewportChange={change}
        onMoveStart={beginMove}
        onMoveEnd={endMove}
        minZoom={minZoom}
        maxZoom={2.5}
        elevateEdgesOnSelect={false}
        nodesDraggable={false}
        nodesConnectable={false}
        connectionMode={ConnectionMode.Loose}
        onNodeMouseMove={interactive ? moveOverNode : undefined}
        onNodeMouseLeave={interactive ? leaveUnlessHeld : undefined}
        onNodeClick={pick}
        onNodeDoubleClick={expandNode}
        onEdgeClick={selectEdge}
        onPaneClick={spotlight ? undefined : pick}
        zoomOnDoubleClick={false}
        deleteKeyCode={null}
        onlyRenderVisibleElements
      >
        {strokes && !frame && (
          <ViewportPortal>
            <svg aria-hidden="true" className="impact-lines" fill="none"
              transform={`translate(${ringCenter.x} ${ringCenter.y})`}>
              {strokes.indirect && <path d={strokes.indirect} stroke="var(--blue)"
                strokeWidth={(traceFocus ? 1.8 : 1) / paintZoom} opacity={traceFocus ? .95 : large ? .17 : .32} />}
              {strokes.direct && <path d={strokes.direct} stroke="var(--gold)"
                strokeWidth={(traceFocus ? 2.3 : 1.65) / paintZoom} opacity={traceFocus ? 1 : .88} />}
            </svg>
          </ViewportPortal>
        )}
        {backdrop && !frame && (
          <ViewportPortal>
            <svg aria-hidden="true" style={{ position: 'absolute', overflow: 'visible', pointerEvents: 'none' }}
              fill="none" transform={`translate(${ringCenter.x} ${ringCenter.y})`} strokeWidth={0.6 / paintZoom}
              opacity={emphasis || edge ? 0.065 : 0.18}>
              {backdrop.map(({ color, d }) => <path key={color} d={d} stroke={color} />)}
            </svg>
          </ViewportPortal>
        )}
        <ViewportPortal>
          <svg ref={wire} aria-hidden="true" className="pull-links" fill="none" stroke="var(--blue)" strokeWidth={1.15 / paintZoom}
            transform={`translate(${ringCenter.x} ${ringCenter.y})`} />
        </ViewportPortal>
        <Background gap={22} size={1} color="var(--dot)" />
      </ReactFlow>
      <ZoomBar level={view.zoom} change={zoom} reset={() => fitOverview(points)} large={large} children={layoutControl} />
    </div>
  );
}
