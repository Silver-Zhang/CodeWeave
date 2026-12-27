import { lazy, Suspense, useMemo, useState } from 'react';
import SourceBoundary from '../SourceBoundary';
import {
  locationText,
  useQuery,
  type Anchor,
  type Link,
  type Pair,
  type Page,
  type Site,
  type Snapshot,
} from './query';
import type { Source, SourceDiff } from '../api';

const SourcePanel = lazy(() => import('../SourcePanel'));
const DiffPanel = lazy(() => import('../DiffPanel'));
export type Evidence = { before: Anchor | null; after: Anchor | null };
interface Props {
  pair: Pair;
  project: string;
}
export function Pages({
  page,
  offset,
  step,
  go,
}: {
  page: Page;
  offset: number;
  step: number;
  go: (offset: number) => void;
}) {
  if (!page.more && !offset) return null;
  return (
    <div className="pages">
      <button disabled={!offset} onClick={() => go(0)}>
        首页
      </button>
      <small>
        {offset + 1}–{offset + step} / {page.total}
      </small>
      <button disabled={!page.more || !step} onClick={() => go(offset + step)}>
        下一页
      </button>
    </div>
  );
}
export function Sites({
  view,
  link,
  pair,
  project,
  open,
}: { view: string; link: Link; open: (input: Evidence) => void } & Props) {
  const [offset, go] = useState(0);
  const { data, error } = useQuery<Page & { items: Site[] }>(
    { op: 'sites', view, ...pair, focus: link.source, target: link.target, kind: link.kind, offset },
    project,
  );
  const title = link.kind === 'direct' || link.kind === 'virtual' ? '调用位置' : '关系位置';
  return (
    <section aria-label={title}>
      <h3>{title}{data && ' · ' + data.total + ' 条配置记录'}</h3>
      {!data ? <small role="status">{error || '读取位置…'}</small> : (
        <>
          {data.items.map((s, i) => (
            <button
              className="row"
              key={i}
              onClick={() => open({ before: s.side === 'a' ? s : null, after: s.side === 'b' ? s : null })}
            >
              {s.side.toUpperCase()} · {s.profile}
              <small>{locationText(s)}</small>
            </button>
          ))}
          <Pages page={data} offset={offset} step={data.items.length} go={go} />
        </>
      )}
    </section>
  );
}
function useSource(anchor: Anchor | null, b: string | undefined, project: string) {
  const { data, error } = useQuery<Snapshot>(
    anchor && b && b !== 'empty' ? { op: 'source', b, path: anchor.path, line: anchor.line } : null,
    project,
  );
  return useMemo(() => {
    if (!anchor || !b || b === 'empty') return { error: '无可用位置' };
    if (!data) return { error };
    const end = data.start + data.text.split(/\r\n|\r|\n/).length - 1;
    if (
      data.path !== anchor.path ||
      !anchor.sha256 ||
      data.sha256 !== anchor.sha256 ||
      anchor.line < data.start ||
      anchor.line > end ||
      anchor.line > data.total_lines
    )
      return { error: '源码与位置不匹配' };
    const source: Source = {
      index_id: b,
      path: data.path,
      start_line: data.start,
      end_line: Math.min(end, data.total_lines),
      content: data.text,
      sha256: data.sha256,
    };
    return { source };
  }, [anchor, b, data, error]);
}
export function SourcePreview({ input, pair, project, open, side }: Props & {
  side?: 'A' | 'B';
  input: Evidence;
  open: (input: Evidence) => void;
}) {
  // A single-side query returns its selected revision in the API's B slot.
  const right = !!input.after && !(side === 'A' && pair.a);
  const anchor = right ? input.after : input.before;
  const sha = right ? pair.b : pair.a;
  const { source, error } = useSource(anchor, sha, project);
  if (!anchor || !sha) return null;
  const start = Math.max(source?.start_line ?? 1, anchor.line - 3);
  const lines = source?.content.split(/\r\n|\r|\n/).slice(
    start - source.start_line, Math.min(start + 10, source.end_line + 1) - source.start_line,
  );
  return (
    <section className="source-peek" aria-label="源码预览">
      <div className="bar">
        <small>{right && side !== 'A' ? 'B' : 'A'} · {sha.slice(0, 8)}</small>
        <span className="space" />
        {pair.a && input.before && input.after && (
          <button onClick={() => open(input)}>源码 Diff</button>
        )}
        <button onClick={() => open({ before: right ? null : anchor, after: right ? anchor : null })}>
          展开源码
        </button>
      </div>
      <small>{locationText(anchor)}</small>
      {lines ? (
        <pre tabIndex={0} aria-label="只读代码片段">{lines.map((line, i) => (
          <span key={i} className={start + i === anchor.line ? 'at-line' : undefined}>
            <i aria-hidden="true">{start + i}</i>{line}{'\n'}
          </span>
        ))}</pre>
      ) : <small role="status">{error || '读取源码…'}</small>}
    </section>
  );
}

export default function Viewer({
  pair,
  project,
  input,
  dark,
  close,
}: { input: Evidence; dark: boolean; close: () => void } & Props) {
  const l = useSource(input.before, pair.a, project),
    r = useSource(input.after, pair.b, project);
  const [side, setSide] = useState<'A' | 'B' | 'Diff'>(
    pair.a && input.before && input.after ? 'Diff' : input.after ? 'B' : 'A',
  );
  const diff = useMemo<SourceDiff | null>(
    () =>
      l.source && r.source
        ? {
            comparison_id: '',
            left_index_id: l.source.index_id,
            right_index_id: r.source.index_id,
            left: l.source,
            right: r.source,
            unified_diff: '',
            windowed: true,
          }
        : null,
    [l, r],
  );
  const src = side === 'A' ? l : r,
    pos = side === 'A' ? input.before : input.after;
  const rows = [
    ['A', pair.a, input.before, l],
    ['B', pair.b, input.after, r],
  ] as const;
  return (
    <section className="viewer" role="dialog" aria-label="源码">
      <div className="bar">
        <strong>只读源码</strong>
        <small>索引片段</small>
        <span className="space" />
        {pair.a && (
          <button aria-pressed={side === 'Diff'} disabled={!diff} onClick={() => setSide('Diff')}>
            Diff
          </button>
        )}
        <button autoFocus onClick={close}>
          关闭
        </button>
      </div>
      {rows.map(
        ([label, sha, a, res]) =>
          sha &&
          a && (
            <button key={label} className="row" aria-pressed={side === label} onClick={() => setSide(label)}>
              {label} · {sha.slice(0, 9)}　{locationText(a)}　
              {res.source ? 'L' + res.source.start_line + '–' + res.source.end_line : res.error || '读取中…'}
            </button>
          ),
      )}
      <SourceBoundary
        key={side}
        content={side === 'Diff' ? [l.source?.content, r.source?.content].join('\n') : (src.source?.content ?? '')}
      >
        <Suspense fallback={<p>打开源码…</p>}>
          {side === 'Diff' ? (
            diff ? (
              <DiffPanel source={diff} leftLine={input.before?.line} rightLine={input.after?.line} dark={dark} />
            ) : (
              <p>{l.error || r.error ? '缺少可核对的一侧。请选择可用的源码片段。' : '读取差异…'}</p>
            )
          ) : src.source && pos ? (
            <SourcePanel source={src.source} line={pos.line} column={pos.column} dark={dark} />
          ) : (
            <p>{src.error || '读取源码…'}</p>
          )}
        </Suspense>
      </SourceBoundary>
    </section>
  );
}
