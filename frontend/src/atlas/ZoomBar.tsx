export default function ZoomBar({ level, change, reset, label, large, children }: {
  level: number; change: (factor: number) => void; reset: () => void; label?: string; large?: boolean; children?: React.ReactNode;
}) {
  return (
    <div className="zoom strip">
      <button aria-label="缩小" onClick={() => change(0.8)}>−</button>
      <button title={label ?? '适应全图'} aria-label={label ?? '看全图'} onClick={reset}>
        {large && <span className="fit-label">适应全图 </span>}{Math.round(level * 100)}%
      </button>
      <button aria-label="放大" onClick={() => change(1.25)}>＋</button>
      {children}
    </div>
  );
}
