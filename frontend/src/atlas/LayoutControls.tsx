import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Icon from './Icon';
import { DEFAULT_LAYOUT, type LayoutSettings } from './islands';

const storageKey = 'codeweave.atlas.layout.v1';
const fields = [['spacing', '簇间距'], ['cohesion', '聚合度'], ['separation', '节点间距'], ['contrast', '大小差异']] as const;
type Settings = LayoutSettings & { contrast: number };
const defaults: Settings = { ...DEFAULT_LAYOUT, contrast: 50 };
const contrastHint = '0 等大，50 默认，100 突出高引用节点';

export function readLayout(): Settings {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) || '{}');
    const settings = { ...defaults };
    for (const [k] of fields)
      if (Number.isInteger(stored[k]) && stored[k] >= 0 && stored[k] <= 100) settings[k] = stored[k];
    return settings;
  } catch { /* Storage may be unavailable. */ }
  return defaults;
}

export default function LayoutControls({ settings, onChange, motion, onMotionChange, showSliders = true }: {
  motion: boolean; onMotionChange: (enabled: boolean) => void; showSliders?: boolean;
  settings: Settings; onChange: (value: Settings, reset: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(settings);
  const tools = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  // Preview through CSS. Commit hit areas and link geometry just once on release.
  useLayoutEffect(() => {
    if (!open || draft.contrast === settings.contrast) return;
    const style = tools.current?.closest<HTMLElement>('.canvas')?.style;
    style?.setProperty('--preview-contrast', String(draft.contrast / 50));
    return () => { style?.removeProperty('--preview-contrast'); };
  }, [open, draft.contrast, settings.contrast]);
  useEffect(() => {
    if (!open) return;
    function outside(e: PointerEvent) {
      if (!tools.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  function commit(value: Settings, reset = false) {
    if (!reset && fields.every(([k]) => value[k] === settings[k])) return;
    onChange(value, reset);
    try { localStorage.setItem(storageKey, JSON.stringify(value)); } catch { /* Keep the session preference. */ }
  }

  return (
    <div className="layout-tools" ref={tools}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
      onKeyDown={e => {
        if (open && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          toggle.current?.focus();
        }
      }}>
      <button ref={toggle} title={motion ? '布局' : '布局 · 开启动态效果可拖动节点'} aria-label="布局" aria-expanded={open}
        onClick={() => { setDraft(settings); setOpen(!open); }}>
        <Icon name="布局" />
        {!motion && <small>节点固定</small>}
      </button>
      {open && (
        <div className="layout-panel" role="group" aria-label="布局">
          <button type="button" className="layout-motion" role="switch" aria-checked={motion}
            onClick={() => onMotionChange(!motion)}>
            动态效果
          </button>
          {!motion && <small>仍可点击节点、平移和缩放</small>}
          <div className="bar">
            <strong>布局</strong>
            <button onClick={() => {
              const next = showSliders ? defaults : { ...settings, contrast: defaults.contrast };
              setDraft(next);
              commit(next, showSliders);
            }}>恢复默认</button>
          </div>
          {fields.map(([key, label]) => (showSliders || key === 'contrast') && (
            <label key={key} title={key === 'contrast' ? contrastHint : undefined}>
              {label}<span>{draft[key]}</span>
              <input type="range" min={0} max={100} step={1} aria-label={label} value={draft[key]}
                aria-valuetext={key === 'contrast' ? draft[key] + '，' + contrastHint : undefined}
                onChange={e => setDraft({ ...draft, [key]: e.currentTarget.valueAsNumber })}
                onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
                onPointerUp={() => commit(draft)}
                onPointerCancel={() => setDraft(settings)}
                onKeyUp={() => commit(draft)}
                onBlur={() => commit(draft)} />
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
