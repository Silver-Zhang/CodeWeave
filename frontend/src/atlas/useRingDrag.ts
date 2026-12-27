import { useEffectEvent, useLayoutEffect, useRef, type PointerEvent as Press } from 'react';
import { flushSync } from 'react-dom';
import { forceCollide, forceLink, forceSimulation, type SimulationNodeDatum } from 'd3-force';
import type { Viewport } from '@xyflow/react';
import type { Point } from './layout';
import type { Link } from './query';

type Body = Point & SimulationNodeDatum & { id: string; home: Point; radius: number; pull: number; el?: HTMLElement };

// Only resolve collisions on release. Search outwards without displacing the map.
function singleDrop(anchor: Body, points: Map<string, Point>, rings: Map<string, number>, diameter: number): Point {
  const occupied = [...points].filter(([key]) => key !== anchor.id).map(([key, p]) => ({
    ...p, distance: anchor.radius + diameter * rings.get(key)! / 2 + 1.5,
  }));
  const step = diameter / 12;
  const travel = Math.hypot(anchor.x - anchor.home.x, anchor.y - anchor.home.y);
  for (let layer = 0; layer * step < travel; layer++) {
    const samples = Math.max(1, 6 * layer);
    for (let i = 0; i < samples; i++) {
      const angle = i * 2 * Math.PI / samples;
      const x = anchor.x + Math.cos(angle) * layer * step;
      const y = anchor.y + Math.sin(angle) * layer * step;
      if (occupied.every(p => (p.x - x) ** 2 + (p.y - y) ** 2 >= p.distance ** 2)) return { x, y };
    }
  }
  return anchor.home;
}

export default function useRingDrag(view: Viewport, points: Map<string, Point>, incident: Map<string, Link[]>,
  rings: Map<string, number>, diameter: number, drop: (changes: Map<string, Point>) => void, leave: () => void, motionEnabled: boolean) {
  const wire = useRef<SVGSVGElement>(null);
  const cancel = useRef<() => void>(undefined);
  const cursor = useRef<PointerEvent>(undefined);
  useLayoutEffect(() => () => cancel.current?.(), [view, points, motionEnabled]);

  function track(e: Press<HTMLDivElement>) {
    if (e.pointerType === 'mouse') cursor.current = e.nativeEvent;
  }
  // Grab the ring already under the mouse. Holding Ctrl over empty space
  // must not pick up a ring the pointer happens to cross later.
  const grab = useEffectEvent((key: KeyboardEvent) => {
    const e = cursor.current;
    if (key.key !== 'Control' || key.repeat || key.shiftKey || key.altKey || key.metaKey || !e || cancel.current) return;
    const root = wire.current?.closest<HTMLDivElement>('.canvas');
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    if (root && hit && root.contains(hit) && !root.classList.contains('motion-map')) begin(root, hit, e, true);
  });
  useLayoutEffect(() => {
    if (!motionEnabled) return;
    window.addEventListener('keydown', grab);
    return () => window.removeEventListener('keydown', grab);
  }, [motionEnabled]);

  function press(e: Press<HTMLDivElement>) {
    cancel.current?.();
    if (!motionEnabled || !e.isPrimary || e.button || e.shiftKey || e.metaKey) return;
    return begin(e.currentTarget, e.target as Element, e.nativeEvent, false);
  }
  function begin(root: HTMLDivElement, hit: Element, e: PointerEvent, handsFree: boolean) {
    let single = handsFree || e.ctrlKey;
    const ring = hit.closest('.tile .orb, .tile strong, .tile small');
    const node = ring?.closest<HTMLElement>('.react-flow__node');
    if (!node?.dataset.id || !wire.current) return;
    if (e.pointerType === 'touch' && !ring?.closest('.active')) return;
    const wires = wire.current, target = node;
    const { pointerId, clientX, clientY } = e;
    const id = decodeURIComponent(node.dataset.id), center = points.get(id)!;
    const events = new AbortController(), { signal } = events;
    const bodies = new Map<string, Body>();
    const mounted = new Map<string, HTMLElement>();
    const incoming = new Set<Body>(), outgoing = new Set<Body>();
    let anchor: Body;
    let active = false, released = false, frame = 0, ticks = 0;
    let physics: ReturnType<typeof forceSimulation<Body>>;

    function add(key: string) {
      const home = points.get(key)!;
      const p: Body = { ...home, id: key, home, pull: 0, radius: diameter * rings.get(key)! / 2 + 1.5,
        el: mounted.get(encodeURIComponent(key)) };
      bodies.set(key, p);
      return p;
    }
    function start() {
      active = true;
      if (!handsFree) root.setPointerCapture(pointerId);
      target.classList.add('dragging');
      root.classList.add('ring-drag');
      for (const el of root.querySelectorAll<HTMLElement>('.react-flow__node')) mounted.set(el.dataset.id!, el);
      anchor = add(id);
      for (const link of incident.get(id) ?? []) {
        const inbound = link.target === id;
        const peer = inbound ? link.source : link.target;
        if (peer === id) continue;
        (inbound ? incoming : outgoing).add(bodies.get(peer) ?? add(peer));
      }
      wires.style.opacity = String(Math.min(.63, 1.65 / Math.sqrt(bodies.size - 1 || 1)));
      for (const direction of [incoming, outgoing]) {
        if (!direction.size) continue;
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('stroke', direction === incoming ? 'var(--incoming)' : 'var(--blue)');
        wires.appendChild(path);
      }
      if (single) return;
      // A peer may have links in both directions. It only gets one spring.
      const springs = [...bodies.values()].slice(1).map(p => {
        const length = Math.hypot(p.x - center.x, p.y - center.y);
        p.pull = .2 + .22 / (1 + length * view.zoom / 440);
        p.el?.classList.add('responding');
        return { source: anchor, target: p, length };
      });
      for (const key of points.keys()) if (!bodies.has(key)) add(key);
      physics = forceSimulation([...bodies.values()]).stop().velocityDecay(.4)
        .force('link', forceLink<Body, typeof springs[number]>(springs).distance(s => s.length).strength(.06))
        .force('follow', alpha => {
          // Carry transverse neighbors too, even when their link barely stretches.
          const dx = anchor.x - center.x, dy = anchor.y - center.y;
          for (const p of bodies.values()) {
            p.vx! += (p.home.x + dx * p.pull - p.x) * .17 * alpha;
            p.vy! += (p.home.y + dy * p.pull - p.y) * .17 * alpha;
          }
        })
        .force('space', forceCollide<Body>(p => p.radius + (p === anchor ? 8 : p.pull ? 1.5 : 0)));
    }

    function place(x: number, y: number) {
      anchor.x = anchor.fx = center.x + (x - clientX) / view.zoom;
      anchor.y = anchor.fy = center.y + (y - clientY) / view.zoom;
      ticks = 0;
      if (!frame) frame = requestAnimationFrame(paint);
    }

    function paint() {
      frame = 0;
      if (!single) physics.alpha(released ? .9 * (1 - ticks / 20) : .9).tick();
      for (const p of bodies.values()) {
        if (p.el && (p.x !== p.home.x || p.y !== p.home.y || p.el.style.translate))
          p.el.style.translate = (p.x - p.home.x) + 'px ' + (p.y - p.home.y) + 'px';
      }
      let i = 0;
      for (const direction of [incoming, outgoing]) {
        if (!direction.size) continue;
        let d = '';
        for (const p of direction) {
          const dx = p.x - anchor.x, dy = p.y - anchor.y;
          const k = Math.min(.09, 24 / (Math.hypot(dx, dy) || 1));
          d += 'M' + anchor.x + ',' + anchor.y + 'q' + (dx / 2 - dy * k) + ',' + (dy / 2 + dx * k) + ' ' + dx + ',' + dy;
        }
        wires.children[i++].setAttribute('d', d);
      }
      if (!single && ++ticks < 20) frame = requestAnimationFrame(paint);
      else if (released) stop();
    }

    function stop() {
      events.abort();
      cancelAnimationFrame(frame);
      cancel.current = undefined;
      target.classList.remove('nopan', 'dragging');
      if (!active) return;
      root.classList.remove('ring-drag');
      wires.replaceChildren();
      for (const p of bodies.values()) if (p.el) {
        if (p.pull) p.el.classList.remove('responding');
        p.el.style.translate = '';
      }
      if (released && single) {
        drop(new Map([[id, singleDrop(anchor, points, rings, diameter)]]));
      } else if (released) {
        for (const p of bodies.values()) p.vx = p.vy = 0;
        physics.alpha(0).velocityDecay(.28).tick(10);
        drop(new Map([...bodies].map(([key, { x, y }]) => [key, { x, y }])));
      }
      leave();
    }

    target.classList.add('nopan');
    cancel.current = stop;
    window.addEventListener('pointermove', (ev) => {
      if (ev.pointerId !== pointerId || released) return;
      if (handsFree ? !ev.ctrlKey || ev.buttons : !ev.buttons) return stop();
      if (!active && Math.hypot(ev.clientX - clientX, ev.clientY - clientY) <= 4) return;
      if (!active) start();
      place(ev.clientX, ev.clientY);
    }, { signal });
    window.addEventListener('pointerup', (ev) => {
      if (ev.pointerId !== pointerId || released) return;
      if (!active) return stop();
      released = true;
      place(ev.clientX, ev.clientY);
      if (single) return stop();
      // A second grab needs the new coordinates before React handles its press.
      window.addEventListener('pointerdown', () => flushSync(stop), { capture: true, signal });
    }, { signal });
    window.addEventListener('keydown', ev => {
      if (ev.key === 'Control') {
        if (released) return flushSync(stop);
        if (!active) single = true;
        return;
      }
      if (handsFree && ev.key !== 'Escape') return stop();
      if (ev.key !== 'Escape' || !active || released) return;
      ev.preventDefault();
      stop();
    }, { capture: true, signal });
    if (handsFree) {
      window.addEventListener('keyup', ev => {
        if (ev.key !== 'Control') return;
        released = active;
        stop();
      }, { signal });
      window.addEventListener('wheel', stop, { capture: true, signal });
      window.addEventListener('pointerout', ev => { if (!ev.relatedTarget) stop(); }, { signal });
    }
    window.addEventListener('pointercancel', stop, { signal });
    window.addEventListener('blur', stop, { signal });
    return true;
  }
  return { press, track, wire, cancel };
}
