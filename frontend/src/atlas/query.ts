import { createContext, useContext, useEffect, useState } from 'react';

export interface Version {
  sha: string;
  subject: string;
  refs: string[];
  parents: string[];
  created: string;
  profiles: {
    name: string;
    state: string;
    total: number;
    done: number;
    conflicts: number;
    context_variants?: number;
    reason?: string;
  }[];
}
export interface Page {
  total: number;
  more: boolean;
}
export interface Versions extends Page {
  project: string;
  name: string;
  versions: Version[];
}
export interface Anchor {
  path: string;
  line: number;
  column: number;
  sha256: string;
}
interface Fact {
  kind: string;
  change: 'unchanged' | 'added' | 'removed' | 'modified' | 'moved' | 'unknown';
  profiles: string[];
  before: Anchor | null;
  after: Anchor | null;
}
export interface Place extends Fact {
  trail?: { id: string; name: string }[];
  id: string;
  name: string;
  count: number;
  expandable: boolean;
  signature?: string;
  unit?: string;
  distance?: number;
  impact_paths?: { side: 'a' | 'b'; trail: string[]; distance: number; profile?: string; toward?: string }[];
  unknown?: number;
  conflict?: boolean;
  context_variant?: boolean;
  change_evidence?: ('compiled' | 'relations')[];
}
export const impactText = { origin: '影响起点', hit: '可能直接受影响', indirect: '可能间接受影响' };
export type Impact = keyof typeof impactText;
export interface Link extends Fact {
  source: string;
  target: string;
  before_count: number;
  after_count: number;
  added_profiles: string[];
  removed_profiles: string[];
}
interface Definition extends Anchor {
  profile: string;
  units: number;
  example: string;
  variant: string;
}
export interface MapData extends Page {
  exact_total?: number;
  definitions?: { a?: Definition[]; b?: Definition[] };
  project: string;
  a: string | null;
  b: string;
  profiles: string[];
  partial: boolean;
  warnings: string[];
  nodes: Place[];
  edges: Link[];
  trail?: { id: string; name: string }[];
  path?: string[];
  path_profiles?: string[];
  test_total?: number;
  tests?: { name: string; profile: string; sha: string }[];
}
export interface Site extends Anchor {
  side: 'a' | 'b';
  profile: string;
}
export interface Snapshot {
  project: string;
  b: string;
  path: string;
  sha256: string;
  start: number;
  text: string;
  total_lines: number;
}
export type Params = Record<string, string | number | undefined>;
export interface Pair {
  a?: string;
  b: string;
  profile?: string;
}
export interface QueryResult<T> {
  data?: T;
  error?: string;
  code?: string;
}
export const Denied = createContext<(side?: string) => void>(() => {});
export function local(s: string) {
  const url = new URL(s, location.href);
  if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) throw Error('无效项目地址');
  return url;
}
const errors: Record<string, string> = {
  index_not_found: '该提交尚未建图',
  atlas_missing_side: '此版本暂时不可用',
  stale_index: '索引已过期',
  profile_not_found: '此配置尚未建图',
  invalid_profile: '当前版本未收录该配置',
  source_unavailable: '此版本未保存源码',
  source_not_registered: '此文件未被当前版本的代码地图收录',
  symbol_not_found: '此版本中未找到该对象',
  invalid_commit: '请指定完整且有效的提交号',
  invalid_request: '请检查版本与所选对象',
};
export function useQuery<T>(params: Params | null, project?: string): QueryResult<T> {
  const deny = useContext(Denied);
  const key = params && JSON.stringify([params, project]);
  const [state, set] = useState<QueryResult<T> & { key?: string }>({});
  useEffect(() => {
    if (!key) {
      set({});
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    async function read(key: string, graph?: MapData & { snapshots: string[] }): Promise<void> {
      const [p, expected]: [Params, string | undefined] = JSON.parse(key);
      const root = document.getElementById('root')!;
      const url = local(root.dataset.atlasApi ?? '/api/atlas');
      for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
      if (graph) url.searchParams.set('offset', String(graph.nodes.length + graph.edges.length));
      const response = await fetch(url, {
        signal,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
      const data = await response.json().catch(() => null);
      if (signal.aborted) return;
      const problem = data?.error;
      if (
        [401, 403].includes(response.status) ||
        response.redirected ||
        problem?.code === 'forbidden' ||
        (root.hasAttribute('data-atlas-api') &&
          response.status === 404 &&
          problem?.code !== 'atlas_missing_side' &&
          (!problem?.code || problem.code === 'not_found'))
      ) {
        deny(problem?.side ?? data?.side);
        return;
      }
      if (!response.ok || !data || problem) {
        const message = (Object.hasOwn(errors, problem?.code) && errors[problem.code]) || '暂时无法读取索引';
        set({ key, error: message, code: problem?.code });
        return;
      }
      const id = expected ?? root.dataset.projectId;
      if (
        (id && id !== data.project) ||
        (p.op === 'versions'
          ? !Array.isArray(data.versions) || (p.b && (data.versions.length !== 1 || data.versions[0].sha !== p.b))
          : data.b !== p.b || (data.a ?? null) !== (p.a ?? null))
      ) {
        set({ key, error: '项目或版本不匹配' });
        return;
      }
      // Transport chunks form one pinned graph. Edges may arrive after both endpoints.
      if (data.common_profiles)
        for (const row of [...data.nodes, ...data.edges]) row.profiles ??= data.common_profiles;
      if (graph) {
        if (JSON.stringify(data.snapshots) !== JSON.stringify(graph.snapshots)) {
          set({ key, error: '索引已更新，请重新打开此层' });
          return;
        }
        graph.nodes.push(...data.nodes);
        graph.edges.push(...data.edges);
      }
      if (p.edges === 'map' && data.more) {
        const full = graph ?? data;
        if (data.next_offset !== full.nodes.length + full.edges.length || !(data.nodes.length + data.edges.length))
          throw Error('地图未完整读取');
        return read(key, full);
      }
      set({ key, data: graph ? { ...data, nodes: graph.nodes, edges: graph.edges } : data });
    }
    read(key).catch(() => {
      if (!signal.aborted) set({ key, error: '暂时无法读取索引' });
    });
    return () => controller.abort();
  }, [key, deny]);
  return key && state.key === key ? state : {};
}
export const changes = {
  unchanged: '',
  added: '+ 新增',
  removed: '− 删除',
  modified: 'Δ 修改',
  moved: '↗ 移动',
  unknown: '? 未知',
};
export function callChange(link: Link) {
  if (!['direct', 'virtual'].includes(link.kind)) return changes[link.change];
  return { added: '新增调用', removed: '移除调用', modified: '调用变化', moved: '调用位置移动',
    unknown: '调用变化未知', unchanged: '' }[link.change];
}

export const relations: Record<string, string> = {
  direct: '直接调用',
  virtual: '虚调用 · 静态目标',
  include: '包含',
  inherits: '继承',
  member: '归属',
};
export const linkId = (link: Link) => JSON.stringify([link.source, link.target, link.kind]);
// A header-local symbol's definition line belongs to its source anchor, not the translation unit.
export const definitionLine = (p: Place) => (p.unit ? (p.after ?? p.before)?.line : undefined);
// Clang gives anonymous call operators the entire enclosing signature.
// Keep the original name for evidence and use only reported anchors here.
export function symbolLocation(p: Place, siblings: Place[]) {
  const a = p.after ?? p.before;
  if (!a || p.unit || p.expandable || !['function', 'method'].includes(p.kind)) return;
  const anonymous = p.name.endsWith('(anonymous class)::operator()');
  const peers = siblings.filter((q) =>
    q.id !== p.id && q.name === p.name && !q.unit && !q.expandable &&
    (anonymous || (p.signature && q.kind === p.kind && q.signature === p.signature)),
  );
  if (!anonymous) {
    if (!peers.length) return;
    const file = a.path.split('/').at(-1);
    const paths = peers.map((q) => (q.after ?? q.before)?.path);
    const repeated = paths.some((path) => path !== a.path && path?.split('/').at(-1) === file);
    return 'L' + a.line + ' · ' + (repeated ? a.path : file);
  }
  const sameLine = peers.filter((q) => (q.after ?? q.before)?.line === a.line);
  let label = 'L' + a.line;
  if (!sameLine.length) return label;
  const sameFile = sameLine.filter((q) => (q.after ?? q.before)?.path === a.path);
  if (sameFile.length < sameLine.length) label = a.path + ':' + label;
  if (!sameFile.length) return label;
  label += ':' + a.column;
  const samePoint = sameFile.filter((q) => (q.after ?? q.before)?.column === a.column);
  if (!samePoint.length || !p.profiles.length) return label;
  const profiles = samePoint.some((q) => q.profiles.length === p.profiles.length)
    ? p.profiles.join(' / ')
    : p.profiles.length + ' 个配置';
  return label + ' · ' + profiles;
}
// Clang may return a type such as "void (int)" without the function name.
export function symbolLabel(p: Place, name = p.name) {
  if (!p.signature || p.signature === p.name || !['function', 'method'].includes(p.kind)) return name;
  const args = p.signature.startsWith(p.name + '(') ? p.name.length : p.signature.indexOf('(');
  return args < 0 ? name : name + p.signature.slice(args);
}
export function placeName(p?: Place) {
  if (!p) return undefined;
  if (!p.unit) return symbolLabel(p);
  const line = definitionLine(p);
  return p.name + ' · ' + p.unit + (line ? ' · 定义 L' + line : '');
}
export const locationText = (a: Anchor) => a.path + ':' + a.line + ':' + a.column;

export const kinds: Record<string, string> = {
  instances: '编译实例',
  module: '模块',
  namespace: '命名空间',
  class: '类',
  struct: '结构体',
  function: '函数',
  method: '方法',
  file: '文件',
  directory: '目录',
  field: '字段',
};

export const changedLink = (l: Link) => ['added', 'removed', 'modified', 'moved'].includes(l.change);

// Limit visual density only. The inspector still exposes every returned relation.
export function mainLinks(links: Link[], selected?: string, edge?: string) {
  const strongest = new Map<string, Link>();
  const incoming = new Map<string, Link>();
  const count = (l: Link) => Math.max(l.before_count, l.after_count);
  const prefer = (best: Link | undefined, item: Link) => {
    if (!best) return true;
    if (changedLink(best) !== changedLink(item)) return changedLink(item);
    if ((best.source === best.target) !== (item.source === item.target)) return item.source !== item.target;
    return count(item) > count(best);
  };
  for (const l of links) {
    if (prefer(strongest.get(l.source), l)) strongest.set(l.source, l);
    if (prefer(incoming.get(l.target), l)) incoming.set(l.target, l);
  }
  // A sink can have no outgoing relation. Retain one observed inbound edge
  // if it would otherwise appear isolated in the overview.
  const retained = new Set(strongest.values());
  // Keep rare changes even when their endpoints already have a stronger edge.
  // If most edges changed, limit them to representatives per endpoint.
  const changed = links.filter(changedLink);
  const endpoints = new Set([...strongest.keys(), ...incoming.keys()]);
  if (changed.length <= endpoints.size) for (const l of changed) retained.add(l);
  else for (const l of incoming.values()) if (changedLink(l)) retained.add(l);
  const covered = new Set([...retained].filter((l) => l.source !== l.target).flatMap((l) => [l.source, l.target]));
  for (const [id, l] of incoming) if (!covered.has(id)) retained.add(l);
  return links.filter(
    (l) => retained.has(l) || l.source === selected || l.target === selected || linkId(l) === edge,
  );
}
