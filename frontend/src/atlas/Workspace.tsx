import Tree, { TreeState } from './Tree';
import Icon from './Icon';
import { projectImpact } from './impact';
import NodeMark from './NodeMark';
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import Canvas, { type Camera } from './Canvas';
import LayoutControls, { readLayout } from './LayoutControls';
import { LARGE_MAP_SIZE } from './force';
import Viewer, { type Evidence } from './Evidence';
import { Inspector, Search, PlaceList, type SearchState } from './Details';
import {
  placeName,
  useQuery,
  linkId,
  relations,
  changes,
  type Link,
  type MapData,
  type Place,
  type Pair,
} from './query';

type Op = 'overview' | 'neighbors' | 'paths';
const motionKey = 'codeweave.atlas.motion.v1';

function readMotion() {
  try {
    const saved = localStorage.getItem(motionKey);
    if (saved !== null) return saved === 'on';
  } catch { /* Follow the system setting. */ }
  return !matchMedia('(prefers-reduced-motion: reduce)').matches;
}

type Side = 'A' | '叠加' | 'B';
type Panel = '列表' | '图层' | '搜索' | '证据' | '路径终点';
interface Inquiry {
  op: 'neighbors' | 'impact';
  direction?: 'in' | 'out';
  focus?: string;
  single?: 'A' | 'B';
  selected?: string;
  edge?: string;
}
interface Frame {
  title: string;
  view: 'functional' | 'source';
  op: Op;
  focus?: string;
  target?: string;
  side: Side;
  single?: 'A' | 'B';
  spot?: { place: Place; direction: 'in' | 'out' };
  changed?: boolean;
  camera: Camera;
  reveal?: string;
  selected?: string;
  edge?: string;
  panel?: Panel;
  hidden: string[];
  allLinks?: boolean;
  tree: TreeState;
  picked?: Place;
  calls?: string;
  located?: Place;
  search?: SearchState;
  call?: { link: Link; places: Place[] };
  inquiry?: Inquiry;
}
interface Props {
  initialView: Frame['view'];
  rootCamera: Camera;
  graphView: 'files' | 'functional';
  setGraphView: (view: 'files' | 'functional') => void;
  pair: Pair;
  project: string;
  projectName: string;
  graph: boolean;
  setGraph: (value: boolean) => void;
  dark: boolean;
  focus?: string;
  coverage: string;
  profileFocus: React.RefObject<string | undefined>;
}
const camera = (): Camera => ({ positions: new Map() });
function initial(focus?: string): Frame {
  return {
    tree: new TreeState(),
    op: 'overview',
    focus,
    view: 'functional',
    title: focus ? '当前位置' : '全部',
    side: '叠加',
    camera: camera(),
    hidden: [],
  };
}
function onSide(node: Place, side: Side) {
  return side === '叠加' || node.change !== (side === 'A' ? 'added' : 'removed');
}
function coverageNote(data: MapData) {
  if (!data.tests?.length) return '测试覆盖未知';
  const count = data.test_total && data.test_total > data.tests.length ? ' ' + data.tests.length + '/' + data.test_total : '';
  return '关联测试' + count + ' · ' + data.tests.map((t) => t.name + ' (' + t.profile + ' · ' + t.sha.slice(0, 8) + ')').join(' / ');
}
function warningText(raw: string) {
  const labels: Record<string, string> = {
    profile_missing: '缺少配置',
    incomplete: '收录不完整',
    configuration_changed: '构建配置有变化',
    conflicting_definitions: '定义差异',
    context_variants: '编译上下文差异 · 待核验',
    edges_truncated: '仅显示部分关系，可查询邻接',
    selection_changed: '收录范围改变',
    definitions_truncated: '仅显示部分定义，请选择单个配置查看',
    tests_truncated: '仅显示部分关联测试',
    coverage_missing: '缺少该版本的测试覆盖报告',
  };
  return raw.replace(/[^:]+$/, (key) => labels[key] ?? key);
}
function CoverageWarnings({ warnings }: { warnings: string[] }) {
  const groups = new Map<string, string[]>();
  for (const raw of warnings) {
    const i = raw.lastIndexOf(':');
    const code = raw.slice(i + 1);
    const profiles = groups.get(code) ?? [];
    if (i > 0) profiles.push(raw.slice(0, i));
    groups.set(code, profiles);
  }
  return (
    <>
      {[...groups].map(([code, profiles]) =>
        profiles.length > 1 ? (
          <details className="breakdown" key={code}>
            <summary>
              {warningText(code)} · {profiles.length} 个配置
            </summary>
            {profiles.map((p) => (
              <small key={p}>{p}</small>
            ))}
          </details>
        ) : (
          <small key={code}>
            {profiles.length ? profiles[0] + ' · ' : ''}
            {warningText(code)}
          </small>
        ),
      )}
    </>
  );
}
// Keep resizing local to the divider so dragging never rerenders the graph.
function PanelGrip({ sidebar }: { sidebar: React.RefObject<HTMLElement | null> }) {
  const offset = useRef(0);
  const [{ width, max }, measure] = useState({ width: 290, max: 290 });
  useEffect(() => {
    const panel = sidebar.current!;
    const stage = panel.parentElement!;
    const read = () => measure({ width: panel.offsetWidth, max: Math.max(290, stage.clientWidth - 360) });
    const observer = new ResizeObserver(read);
    observer.observe(stage);
    observer.observe(panel);
    read();
    return () => observer.disconnect();
  }, [sidebar]);

  function resize(next?: number) {
    const stage = sidebar.current!.parentElement!;
    stage.style.setProperty('--panel-width', next === undefined ? '' : Math.round(Math.min(max, Math.max(290, next))) + 'px');
  }
  return (
    <div
      className="panel-grip nokey"
      role="separator"
      tabIndex={0}
      aria-label="调整右侧栏宽度"
      aria-orientation="vertical"
      aria-valuemin={290}
      aria-valuemax={max}
      aria-valuenow={width}
      aria-valuetext={width + ' 像素'}
      title="拖动或按左右方向键调整宽度，双击恢复默认"
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return;
        offset.current = e.clientX + sidebar.current!.offsetWidth;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(offset.current - e.clientX);
      }}
      onDoubleClick={() => resize()}
      onKeyDown={(e) => {
        const current = sidebar.current!.offsetWidth;
        if (e.key === 'ArrowLeft') resize(current + 16);
        else if (e.key === 'ArrowRight') resize(current - 16);
        else if (e.key === 'Home') resize(290);
        else if (e.key === 'End') resize(max);
        else if (e.key === 'Enter') resize();
        else return;
        e.preventDefault();
      }}
    />
  );
}

export default function Workspace({
  initialView,
  rootCamera,
  graphView,
  setGraphView,
  pair,
  project,
  projectName,
  graph,
  setGraph,
  dark,
  focus,
  coverage,
  profileFocus,
}: Props) {
  const [stack, set] = useState<Frame[]>(() => {
    const home = { ...initial(), view: initialView };
    return focus ? [home, { ...initial(focus), view: initialView }] : [home];
  });
  const f = stack[stack.length - 1];
  const tree = (!graph || !!f.located) && f.op === 'overview';
  const graphRoot = !tree && f.op === 'overview' && !f.focus;
  const [settings, setSettings] = useState(readLayout);
  const [motion, setMotion] = useState(readMotion);
  useEffect(() => {
    const system = matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setMotion(readMotion());
    system.addEventListener('change', update);
    return () => system.removeEventListener('change', update);
  }, []);
  function changeMotion(enabled: boolean) {
    setMotion(enabled);
    try { localStorage.setItem(motionKey, enabled ? 'on' : 'off'); } catch { /* Session only. */ }
  }
  const fileMap = graphRoot && graphView === 'files';
  const view = graphRoot ? (fileMap ? 'source' : 'functional') : f.view;
  const [input, show] = useState<Evidence>();

  const sidebar = useRef<HTMLElement>(null);
  const lastAction = useRef<string>('');
  const panelTrigger = useRef<HTMLElement | null>(null);
  const sourceTrigger = useRef<HTMLElement | null>(null);
  const single = (side: 'A' | 'B'): Pair => ({ profile: pair.profile, b: side === 'A' ? pair.a! : pair.b });
  const scope = f.single ? single(f.single) : pair;
  const { data, error, code } = useQuery<MapData>(
    f.located ? null : {
      ...scope,
      view: graphRoot ? graphView : f.view,
      op: f.op,
      edges: tree ? '0' : 'map',
      focus: f.focus,
      target: f.target,
      direction: f.op === 'neighbors' ? 'both' : undefined,
      changes: f.changed ? '1' : undefined,
      limit: tree ? 48 : 150,
    },
    project,
  );
  useEffect(() => {
    // Deep links carry an opaque group or symbol ID, never infer it from text.
    if (focus && f.focus === focus && f.op === 'overview' && code === 'symbol_not_found') {
      patch({ op: 'neighbors', selected: focus, panel: '证据' });
    }
  }, [code, focus, f.focus, f.op]);
  function patch(update: Partial<Frame>) {
    const next = { ...f, reveal: undefined, ...update };
    if (next.panel !== '证据' || next.side !== f.side || 'selected' in update) next.inquiry = undefined;
    if (next.side !== f.side || next.changed !== f.changed) next.spot = undefined;
    if (next.panel !== '证据' || !next.edge) next.call = undefined;
    if (next.panel !== '证据' && next.panel !== '路径终点') next.picked = undefined;
    set([...stack.slice(0, -1), next]);
  }
  function push(next: Partial<Frame>) {
    const parent = f.panel === '路径终点' ? { ...f, panel: '证据' as const } : f;
    set([
      ...stack.slice(0, -1),
      parent,
      { ...initial(), view: f.view, hidden: f.hidden, allLinks: f.allLinks, ...next },
    ]);
  }
  function back(i = stack.length - 2) {
    lastAction.current = stack[i].panel === '证据' && f.op === 'paths' ? '查路径' : '';
    set(stack.slice(0, i + 1));
  }
  function panel(name: Panel, trigger?: HTMLButtonElement) {
    if (trigger) panelTrigger.current = trigger;
    patch({ panel: name });
  }
  function dismiss() {
    if (input) {
      show(undefined);
      requestAnimationFrame(() => sourceTrigger.current?.focus());
      return;
    }
    if (f.panel === '路径终点') {
      lastAction.current = '查路径';
      patch({ panel: '证据' });
      return;
    }
    if (f.spot) {
      if (f.panel) patch({ panel: undefined });
      else exitSpot();
      return;
    }
    if (f.panel) {
      if (tree && f.picked) f.tree.current = undefined;
      patch({ panel: undefined, selected: undefined, edge: undefined });
      if (tree && (f.call || f.picked) && panelTrigger.current?.matches('.call-row') && panelTrigger.current.isConnected) {
        panelTrigger.current.focus();
        return;
      }
      if (tree && f.picked) {
        const row = document.querySelector<HTMLElement>(
          `.atlas .twig[data-place="${CSS.escape(f.picked.id)}"]`,
        );
        row?.querySelector<HTMLButtonElement>('button:not([aria-expanded])')?.focus({ preventScroll: true });
        return;
      }
      const origin = panelTrigger.current;
      const id = origin?.getAttribute('data-id');
      if (!id) {
        origin?.focus({ preventScroll: true });
        return;
      }
      // Flow remounts SVG edges after measuring the resized canvas.
      // Leave focus alone if the user has already moved to another control.
      const selector = `.atlas .canvas [data-id="${CSS.escape(id)}"]`;
      let focused: SVGElement | HTMLElement | null = null;
      function restore(remaining: number) {
        if (!focused?.isConnected) {
          if (document.activeElement !== document.body) return;
          focused = document.querySelector<SVGElement | HTMLElement>(selector);
          focused?.focus({ preventScroll: true });
        } else if (document.activeElement !== focused) return;
        // A second measurement may replace the edge after a stable frame.
        if (remaining > 0) requestAnimationFrame(() => restore(remaining - 1));
      }
      requestAnimationFrame(() => restore(8));
      return;
    }
    if (tree && f.calls) patch({ calls: undefined });
    else if (stack.length > 1) back();
  }
  function select(selected?: string, edge?: string) {
    if (!f.panel) panelTrigger.current = document.activeElement as HTMLElement;
    if (f.call && selected) {
      patch({ selected, edge: undefined, picked: f.call.places.find((p) => p.id === selected) });
      return;
    }
    patch({ selected, edge, panel: selected || edge ? '证据' : undefined });
  }
  useEffect(() => {
    if (f.panel && sidebar.current) {
      sidebar.current.scrollTop = 0;
      if (!sidebar.current.contains(document.activeElement))
        sidebar.current.querySelector<HTMLElement>('input,button')?.focus();
    }
  }, [f.panel, f.selected, f.edge, f.inquiry]);
  useEffect(() => {
    if (!data || !lastAction.current) return;
    const action = [...(sidebar.current?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent === lastAction.current,
    );
    action?.focus();
    lastAction.current = '';
  }, [data, f.panel]);
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('.veil')) dismiss();
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  });
  const spot = f.spot;
  const fetchPeers = spot && !spot.place.expandable && spot.place.kind !== 'file'
    && !(f.op === 'neighbors' && spot.place.id === f.focus);
  const peers = useQuery<MapData>(fetchPeers ? {
    ...scope, op: 'neighbors', focus: spot.place.id, direction: spot.direction, edges: 'map', limit: 150,
  } : null, project);
  // Side panels and text input do not change the graph or its layout.
  const { nodes, names, links, visibleLink, spotlight } = useMemo(() => {
    const nodes = (f.located ? [f.located] : data?.nodes ?? []).filter((n) => onSide(n, f.side));
    const names = new Map(nodes.map((p) => [p.id, p]));
    const visibleLink = (l: Link) =>
      !f.hidden.includes(l.kind) && (f.side === '叠加' || (f.side === 'A' ? l.before_count : l.after_count) > 0);
    if (f.call) for (const node of f.call.places) names.set(node.id, node);
    const links = (tree ? [] : data?.edges ?? []).filter(
      (l) => names.has(l.source) && names.has(l.target) && visibleLink(l),
    );
    // Group edges already aggregate their descendants. A symbol may also have callers outside the current layer.
    const ids = new Set<string>();
    if (spot) {
      const local = new Set(links.map(linkId));
      const includeCall = (l: Link) => {
        if (l.kind !== 'direct' && l.kind !== 'virtual') return false;
        if ((spot.direction === 'in' ? l.target : l.source) !== spot.place.id) return false;
        ids.add(l.source);
        ids.add(l.target);
        return true;
      };
      links.forEach(includeCall);
      for (const l of peers.data?.edges ?? [])
        if (visibleLink(l) && includeCall(l) && !local.has(linkId(l))) links.push(l);
      ids.add(spot.place.id);
      for (const p of [spot.place, ...(peers.data?.nodes ?? [])]) {
        if (ids.has(p.id) && !names.has(p.id) && onSide(p, f.side)) {
          names.set(p.id, p);
          nodes.push(p);
        }
      }
    }
    return { nodes, names, links, visibleLink, spotlight: spot && { id: spot.place.id, direction: spot.direction, ids } };
  }, [data, f.call, f.hidden, f.located, f.side, peers.data, spot, tree]);
  const selected = f.picked ?? names.get(f.selected ?? '');
  useEffect(() => {
    profileFocus.current =
      selected && !selected.expandable ? selected.id : f.op === 'neighbors' ? f.focus : undefined;
  }, [selected, f.op, f.focus, profileFocus]);
  const edge = f.call?.link ?? links.find((l) => linkId(l) === f.edge);
  const previous = stack.at(-2);
  const backLabel = '返回' + (previous?.panel || previous?.title || '上一级');
  const directoryLayer = f.view === 'source' && f.op === 'overview' && !!data?.nodes.length &&
    data.nodes.every((p) => p.kind === 'directory' || p.kind === 'file');
  const dense = links.length > nodes.length * 2;
  function exitSpot() {
    const keep = data?.nodes.some((p) => p.id === spot?.place.id);
    patch({ spot: undefined, selected: keep ? spot?.place.id : undefined, edge: undefined, panel: keep ? '证据' : undefined });
  }
  function neighbors(direction: 'in' | 'out') {
    if (!selected) return;
    if (tree) return inquire('neighbors', selected, direction);
    if (spot?.place.id === selected.id && spot.direction === direction) return exitSpot();
    patch({ spot: { place: selected, direction }, panel: '证据' });
  }
  function switchLayer(side: Side) {
    if (f.inquiry || (tree && f.calls)) {
      patch({ side, calls: undefined, selected: undefined, edge: undefined, panel: undefined });
      return;
    }
    const retain =
      side === '叠加' ||
      (edge ? (side === 'A' ? edge.before_count : edge.after_count) > 0 : selected && onSide(selected, side));
    if (!retain && (edge || selected))
      patch({ side, selected: undefined, edge: undefined, panel: undefined });
    else patch({ side });
  }
  const pointSide = f.single ?? (f.side === 'A' || selected?.change === 'removed' ? 'A' : 'B');
  // Keep the current tree or canvas mounted while inspecting relationships.
  const q = f.inquiry;
  const resultPair = q?.single ? single(q.single) : scope;
  const { data: result, error: issue } = useQuery<MapData>(q ? {
    ...resultPair, op: q.op, focus: q.focus, view, edges: 'map', limit: 150,
    direction: q.op === 'neighbors' ? q.direction ?? 'both' : undefined,
  } : null, project);
  const impact = useMemo(() => result && q?.op === 'impact'
    ? projectImpact(result.nodes, q.single ? '叠加' : f.side, tree ? undefined : names, q.selected) : undefined,
  [result, q, f.side, tree, names]);
  const related = impact?.related ?? result?.nodes.filter((p) => q?.single || onSide(p, f.side)) ?? [];
  const lookup = q ? new Map(related.map((p) => [p.id, p])) : names;
  const rows = q ? (result?.edges ?? []).filter((l) => lookup.has(l.source) && lookup.has(l.target) &&
    (q.single ? !f.hidden.includes(l.kind) : visibleLink(l))) : links;
  const detail = !!(q?.selected || q?.edge);
  const active = q?.selected ?? (!detail && q?.op === 'neighbors' ? q.focus : undefined);
  const item = q ? lookup.get(active ?? '') : selected;
  const line = q ? rows.find((l) => q.edge && linkId(l) === q.edge) : edge;
  const facts = q ? result : data;
  const caption = q?.direction ? (q.direction === 'in' ? '调用者' : '被调者')
    : q?.op === 'neighbors' ? '邻接' : q?.focus ? '影响' : '变化影响';
  function inquire(op: Inquiry['op'], place?: Place, direction?: Inquiry['direction']) {
    const single = op === 'impact' && place ? pointSide : f.single;
    if (!f.panel) panelTrigger.current = document.activeElement as HTMLElement;
    patch({ inquiry: { op, focus: place?.id, single, direction }, panel: '证据' });
  }
  function expand(p: Place) {
    push({
      op: p.expandable ? 'overview' : 'neighbors',
      view: graphRoot && p.kind !== 'file' ? 'functional' : view,
      focus: p.id,
      title: p.name,
      selected: p.expandable ? undefined : p.id,
      panel: !p.expandable && (p.conflict || p.context_variant) ? '证据' : undefined,
      single: f.single,
      side: f.side,
      changed: p.expandable ? f.changed : undefined,
    });
  }
  // Opening evidence can cover or shift a file node between the two clicks.
  const fileClick = useRef<string | undefined>(undefined);
  function captureFileClick(event: MouseEvent) {
    const first = fileClick.current;
    const node = (event.target as Element).closest<HTMLElement>('.react-flow__node')?.dataset.id;
    fileClick.current = event.detail === 1 && !f.panel ? node : undefined;
    if (event.detail !== 2 || !first || first === node || selected?.kind !== 'file' ||
        first !== encodeURIComponent(selected.id)) return;
    event.preventDefault();
    event.stopPropagation();
    expand(selected);
  }
  function findEntry() {
    patch({ panel: '搜索', search: { q: '入口', offset: 0, guide: true } });
  }
  function locate(p: Place) {
    const previous = f.search?.guide
      ? { ...f, search: undefined, panel: undefined }
      : { ...f, search: { q: f.search?.q ?? '', offset: f.search?.offset ?? 0, id: p.id } };
    const side = onSide(p, f.side) ? f.side : '叠加';
    set([...stack.slice(0, -1), previous, {
      ...initial(), side, single: f.single,
      ...(f.search?.guide && !tree
        ? { op: 'neighbors' as const, focus: p.id, selected: p.id }
        : { located: p, calls: p.id }),
      title: p.name.split('::').at(-1) ?? p.name,
    }]);
  }
  function choose(p: Place) {
    if (f.panel === '路径终点' && selected) {
      push({
        op: 'paths',
        title: selected.name + ' → ' + p.name,
        focus: selected.id,
        target: p.id,
        single: pointSide,
      });
    } else if (f.panel === '搜索' && graphRoot && names.has(p.id)) {
      patch({ selected: p.id, reveal: p.id, spot: undefined, edge: undefined, panel: '证据' });
    } else if (f.panel === '列表') select(p.id);
    else if (p.expandable) expand(p);
    else
      push({
        op: 'neighbors',
        focus: p.id,
        title: p.name,
        single: f.single,
        side: f.side,
        selected: p.id,
        panel: '证据',
      });
  }
  const warnings = [...new Set(data?.warnings)];
  const notices: string[] = [];

  if (data?.path?.length) notices.push(data.path.map((id) => placeName(names.get(id)) ?? '…').join(' → '));
  if (spot && peers.error) notices.push(peers.error);
  else if (fetchPeers && !peers.data) notices.push('正在读取调用关系…');
  else if (spotlight?.ids.size === 1) notices.push('当前范围未收录其他调用节点');
  if (f.op === 'paths' && data)
    notices.push(
      data.path?.length ? '静态路径 · ' + data.path_profiles?.join(' / ') : '当前范围内未找到路径',
    );
  return (
    <main className={tree ? 'workspace hierarchy' : 'workspace'}>
      <nav inert={!!input} className="bar controls" aria-label="地图工具">
        {f.op === 'overview' && (
          <div className="strip map-mode">
            {['树状图', '关系图'].map((name, i) => (
              <button
                key={name}
                aria-label={name}
                title={name}
                aria-pressed={i === Number(!tree)}
                onClick={() => {
                  if (i === Number(!tree)) return;
                  if (f.located) return expand(f.located);
                  setGraph(!graph);
                  patch({ panel: undefined, selected: undefined, edge: undefined, calls: undefined, spot: undefined });
                }}
              >
                <Icon name={i ? '关系图' : '树状图'} />
                <span>{name}</span>
              </button>
            ))}
          </div>
        )}
        {tree ? (
          <div className="strip">
            {(['functional', 'source'] as const).map((view) => (
              <button
                key={view}
                aria-pressed={f.view === view}
                onClick={() => {
                  if (f.view !== view) push({ view, title: view === 'source' ? '源码' : '功能' });
                }}
              >
                {view === 'functional' ? '功能' : '源码'}
              </button>
            ))}
          </div>
        ) : (
          <>
            {graphRoot && (
              <div className="strip map-scope">
                {(['files', 'functional'] as const).map((mode) => (
                  <button
                    key={mode}
                    aria-pressed={graphView === mode}
                    onClick={() => {
                      if (mode === graphView) return;
                      setGraphView(mode);
                      patch({ panel: undefined, selected: undefined, edge: undefined, spot: undefined });
                    }}
                  >
                    {mode === 'files' ? '文件' : '功能'}
                  </button>
                ))}
              </div>
            )}
            {previous && !graphRoot && (
              <button className="graph-back" title={backLabel} aria-label="上一级" onClick={() => back()}>
                <Icon name="返回" />
              </button>
            )}
            {f.single && pair.a && <small>版本 {f.single}</small>}
            {spot ? (
              <button className="graph-action" onClick={exitSpot}>退出聚焦</button>
            ) : (dense || (graphRoot && links.length > 0)) && (
              <button
                className="graph-action link-toggle"
                title={f.allLinks ? (graphRoot ? '只在悬停或选中节点时显示连线' : '切换到主要连线') : '显示全部连线'}
                aria-pressed={!!f.allLinks}
                onClick={() => patch({ allLinks: !f.allLinks })}
              >
                {f.allLinks ? '全部连线' : graphRoot ? '按需连线' : '主要连线'}
              </button>
            )}
          </>
        )}
        {scope.a && (
          <>
            <div className="strip">
              {(['A', '叠加', 'B'] as const).map((side) => (
                <button
                  key={side}
                  title={side === '叠加' ? '同时查看两个版本的新增、删除和修改' :
                    '只看版本 ' + side + ' · ' + (side === 'A' ? scope.a! : scope.b).slice(0, 8)}
                  aria-pressed={f.side === side}
                  disabled={side === 'A' && scope.a === 'empty'}
                  onClick={() => switchLayer(side)}
                >
                  {side}
                </button>
              ))}
            </div>
            {f.op === 'overview' && !f.located && (
              <button
                aria-label="只看变化"
                title="只看变化"
                className="compact-action"
                aria-pressed={!!f.changed}
                onClick={() =>
                  patch({
                    tree: new TreeState(),
                    calls: undefined,
                    changed: !f.changed,
                    selected: undefined,
                    edge: undefined,
                    panel: undefined,
                  })
                }
              >
                <Icon name="变化" />
                <span>只看变化</span>
              </button>
            )}
            <button
              className="compact-action"
              aria-label="变化影响"
              title="变化影响"
              aria-pressed={q?.op === 'impact' && !q.focus}
              onClick={() => q?.op === 'impact' && !q.focus ? patch({ panel: undefined }) : inquire('impact')}
            >
              <Icon name="影响" />
              <span>变化影响</span>
            </button>
          </>
        )}
        {fileMap && !spot && !!nodes.length && (
          <div className="file-key">
            <button onClick={findEntry} aria-label="找程序入口" title="在搜索中查找程序入口">
              <Icon name="搜索" /><span>找<span className="key-detail">程序</span>入口</span>
            </button>
            <span title="文件 · 环越大，引用来源越多">
              <NodeMark change="unchanged" />
              <span className="key-full">文件 · 环越大，引用来源越多</span>
              <span className="key-short">文件 · 引用<span className="key-detail">来源</span>多环大</span>
            </span>
            {scope.a && (
              <span className="file-change">
                <NodeMark change="modified" />修改
                <NodeMark change="moved" />移动
              </span>
            )}
          </div>
        )}
        <div className="nav-tools">
          {(data?.partial || warnings.length > 0) && (
            <button
              className="warn"
              aria-label="覆盖提示"
              title="覆盖提示"
              aria-expanded={f.panel === '图层'}
              onClick={(e) => (f.panel === '图层' ? dismiss() : panel('图层', e.currentTarget))}
            >
              <Icon name="注意" />
              {warnings.length || null}
            </button>
          )}
          {(['搜索', '列表', '图层'] as const).map((name) => (
            <button
              key={name}
              className={!tree && name === '列表' ? 'list-action' : undefined}
              aria-label={name}
              title={name}
              aria-pressed={f.panel === name}
              onClick={(e) => (f.panel === name ? dismiss() : panel(name, e.currentTarget))}
            >
              <Icon name={name} />
              <span>{name}</span>
            </button>
          ))}
        </div>
      </nav>
      {tree && (
        <div inert={!!input} className="bar trail">
          {stack.length > 1 && (
            <button onClick={() => back()} aria-label="上一级">
              <Icon name="返回" />
            </button>
          )}
          <div className="crumbs">
            {stack.map((s, i) => (
              <button key={i} onClick={() => back(i)} disabled={s === f}>
                {s === f && s.title === '当前位置'
                  ? data?.trail?.at(-1)?.name || selected?.name || s.title
                  : s.title}
              </button>
            ))}
          </div>
          {f.single && pair.a && <small>版本 {f.single}</small>}
          {data && <small>{directoryLayer ? `本层 ${data.total} 项 · 文件和目录` : `${data.total} 项`}</small>}
        </div>
      )}
      {notices.length > 0 && (
        <div className="notice" role="status">
          {notices.join('　·　')}
        </div>
      )}
      <div inert={!!input} className="stage" data-side={fileMap && pair.a ? f.side : undefined} onClickCapture={fileMap ? captureFileClick : undefined}>
        {tree ? (
          (f.located ? nodes.length > 0 : !!data?.nodes.length) && (
            <Tree
              root={projectName}
              key={JSON.stringify([stack.length, f.changed, f.focus, f.view])}
              state={f.tree}
              pair={scope}
              view={f.view}
              project={project}
              data={data}
              located={f.located}
              focus={f.focus}
              guide={!f.located && !f.focus && f.view === 'functional' ? findEntry : undefined}
              changed={f.changed}
              visible={(p) => onSide(p, f.side)}
              selected={item?.id ?? selected?.id ?? f.tree.current}
              impact={impact?.marks}
              calls={f.calls}
              toggleCalls={(calls) => {
                f.tree.current = undefined;
                patch({ calls, panel: undefined, selected: undefined, edge: undefined });
              }}
              visibleLink={visibleLink}
              selectedCall={f.call?.link}
              inspectCall={(link, places, origin) => {
                panelTrigger.current = origin;
                patch({ panel: '证据', edge: linkId(link), call: { link, places }, selected: undefined, picked: undefined });
              }}
              inspect={(p) => {
                panelTrigger.current = null;
                f.tree.current = p.id;
                patch({ picked: p, selected: p.id, edge: undefined, panel: '证据' });
              }}
            />
          )
        ) : (
          <Canvas
            key={graphRoot ? graphView : stack.length}
            motionEnabled={motion}
            contrast={settings.contrast}
            settings={fileMap ? settings : undefined}
            layoutControl={graphRoot && !spot &&
              <LayoutControls settings={settings} motion={motion} onMotionChange={changeMotion}
                showSliders={fileMap && nodes.length >= LARGE_MAP_SIZE && links.length > 0}
                onChange={(value, reset) => {
                  if (reset) rootCamera.reset = (rootCamera.reset ?? 0) + 1;
                  setSettings({ ...value });
                }} />}
            camera={graphRoot ? rootCamera : f.camera}
            reveal={f.reveal}
            places={nodes}
            links={links}
            allLinks={f.allLinks}
            onDemand={graphRoot && !f.allLinks && !spot}
            spotlight={!fetchPeers || peers.data ? spotlight : undefined}
            dark={dark}
            impact={impact?.marks}
            suspendHover={q?.op === 'impact'}
            traces={impact?.traces}
            traceFocus={q?.selected}
            selection={impact ? undefined : item && names.has(item.id) ? item.id : selected?.id}
            edge={line && linkId(line)}
            select={select}
            expand={(p) => expand(p)}
          />
        )}
        {(!tree || !data || !data.nodes.length) && !nodes.length && (
          <div className="empty" role="status">
            {error ||
              (!data
                ? '读取地图…'
                : !f.focus && view === 'functional' && !f.changed
                ? '暂无功能分组'
                : '当前范围未显示节点')}
            {tree && data && f.view === 'functional' && (
              <button onClick={() => push({ view: 'source', title: '源码' })}>查看源码层级</button>
            )}
            {error && f.focus && <button onClick={() => push({ title: '全部' })}>查看全部</button>}
          </div>
        )}
        {f.panel && <PanelGrip sidebar={sidebar} />}
        {f.panel && (
          <aside className="nokey" ref={sidebar} aria-label={f.panel}>
            <div className="bar">
              {q && (detail || selected) ? (
                <button className="panel-back inquiry-back" onClick={() => patch({
                  inquiry: detail ? { ...q, selected: undefined, edge: undefined } : undefined,
                })}>
                  <Icon name="返回" />返回{detail ? caption : '证据'}
                </button>
              ) : stack.length > 1 && (
                <button className="panel-back" title={backLabel} onClick={() => back()}>
                  <Icon name="返回" /><span>{backLabel}</span>
                </button>
              )}
              <strong>{q ? caption : f.panel}</strong>
              <span className="space" />
              {!tree && f.panel === '证据' && (
                <button className="inspect-collapse" onClick={() => patch({ panel: undefined })}>收起证据</button>
              )}
              <button aria-label="关闭侧栏" title={tree && f.panel === '证据' && !spot ? '关闭侧栏，保留当前位置' : '关闭侧栏'} onClick={dismiss}>
                <Icon name="关闭" />
              </button>
            </div>
            {f.panel === '图层' && (
              <>
                <h3>构建覆盖</h3>
                {data?.partial && <small>部分收录</small>}
                <CoverageWarnings warnings={warnings} />
                <details className="breakdown">
                  <summary>各配置收录情况</summary>
                  <small style={{ whiteSpace: 'pre-line' }}>{coverage}</small>
                </details>
                <h3>关系</h3>
                {Object.entries(relations).map(([key, label]) => (
                  <label key={key}>
                    <input
                      type="checkbox"
                      checked={!f.hidden.includes(key)}
                      onChange={() =>
                        patch({
                          hidden: f.hidden.includes(key)
                            ? f.hidden.filter((h) => h !== key)
                            : [...f.hidden, key],
                        })
                      }
                    />
                    {label}
                  </label>
                ))}
                <small>箭头指向目标。静态关系不代表实际执行。</small>
                <h3>变化</h3>
                {Object.entries(changes).map(
                  ([key, label]) =>
                    label && (
                      <p className={key} key={key}>
                        {label}
                      </p>
                    ),
                )}
              </>
            )}
            {f.panel === '列表' && <PlaceList nodes={nodes} choose={choose} />}
            {(f.panel === '搜索' || f.panel === '路径终点') && (
              <Search
                key={JSON.stringify([stack.length, f.panel, f.search?.guide])}
                saved={f.panel === '搜索' ? f.search : undefined}
                canvas={f.panel === '搜索' && graphRoot ? nodes : undefined}
                remember={f.panel === '搜索' ? (search) => patch({ search }) : undefined}
                locate={f.panel === '搜索' ? locate : undefined}
                pair={f.panel === '搜索' ? scope : single(pointSide)}
                project={project}
                view={f.view}
                choose={choose}
                target={f.panel === '路径终点' ? placeName(selected) : undefined}
              />
            )}
            {q && (
              <>
                <small className="inquiry-meta">
                  {resultPair.a ? 'A ' + resultPair.a.slice(0, 8) + ' → B ' : pair.a ? q.single + ' ' : ''}
                  {resultPair.b.slice(0, 8)}{result?.partial && ' · 部分收录'}
                </small>
                {q.focus && (detail || q.op === 'impact') && <small>起点 · {selected?.name}</small>}
                {!result && <p role="status">{issue || '正在读取…'}</p>}
                {result && q.op === 'neighbors' && !line && !item && <p>当前版本未收录此节点</p>}
                {result && q.op === 'impact' && !detail && (
                  <>
                    <p className="notice" role="status">{coverageNote(result)}</p>
                    <h3>静态影响 · {related.length} 项</h3>
                    {!!related.length && <small className="impact-key">
                      {tree ? '橙色起点 · 蓝线直接影响 · 虚线间接影响' : '橙线直接影响 · 蓝线间接影响'}
                    </small>}
                    <PlaceList nodes={related} choose={(p) => patch({ inquiry: { ...q, selected: p.id } })} />
                  </>
                )}
              </>
            )}
            {f.panel === '证据' && (
              <Inspector
                key={item?.id}
                place={item}
                inspection={q?.op}
                truncated={facts?.warnings.includes('definitions_truncated')}
                definitions={(q ?? f).op === 'neighbors' && item?.id === (q ?? f).focus ? facts?.definitions : undefined}
                link={line}
                links={rows}
                names={lookup}
                pair={resultPair}
                project={project}
                view={view}
                open={(item) => {
                  sourceTrigger.current = document.activeElement as HTMLElement;
                  show(item);
                }}
                select={q ? (selected, edge) => patch({ inquiry: { ...q, selected, edge } }) : select}
                expand={() => selected!.expandable ? expand(selected!) : inquire('neighbors', selected)}
                neighbors={neighbors}
                side={q?.single ?? f.single ?? (f.side === '叠加' ? undefined : f.side)}
                spotlight={q ? (!detail ? q.direction : undefined) : spot?.place.id === selected?.id ? spot?.direction : undefined}
                path={() => panel('路径终点')}
                impact={() => inquire('impact', selected)}
              />
            )}
          </aside>
        )}
      </div>
      {input && <Viewer input={input} dark={dark} project={project} pair={resultPair} close={dismiss} />}
    </main>
  );
}
