// Shape-preserving cubic tangents. Stop at direction changes instead of
// swinging past a D3 sample or cutting a corner with straight-line segments.
function tangent(a: number, b: number) {
  return a * b > 0 ? 2 * a * b / (a + b) : 0;
}

export function gather(
  root: HTMLElement,
  frames: Float32Array[],
  rings: { radius: number; change: string }[],
  view: { x: number; y: number; zoom: number },
): () => void {
  // The inspector can shrink .canvas, but React Flow still fills the stage.
  const host = root.querySelector<HTMLElement>('.react-flow') ?? root;
  const width = host.clientWidth, height = host.clientHeight;
  const skip = () => {};
  if (!width || !height || !rings.length || frames.length < 2 ||
      frames.some(f => f.length !== rings.length * 2)) return skip;

  const layer = document.createElement('canvas');
  const ctx = layer.getContext('2d');
  if (!ctx) return skip;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  layer.width = Math.round(width * dpr);
  layer.height = Math.round(height * dpr);
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:5;background:var(--back)';
  ctx.scale(layer.width / width, layer.height / height);

  const style = getComputedStyle(root);
  const css = (name: string) => style.getPropertyValue(name).trim();
  const back = css('--back');
  const base = root.closest('.atlas.night') ? '#aec2dc' : '#627b9f';
  const tones: Record<string, string> = {
    added: css('--green'), removed: css('--red'), modified: css('--gold'),
    moved: css('--gold'), unknown: css('--quiet'),
  };
  // SVG viewBox 24, circle r=10. The per-node ring factor cancels out of the rim.
  const stroke = parseFloat(css('--map-diameter')) * parseFloat(css('--map-rim')) * view.zoom / 24 || 1;
  ctx.lineCap = ctx.lineJoin = 'round';
  const last = frames.length - 1;
  const marks: Record<string, Path2D> = {
    added: new Path2D('M-4.4 0h8.8M0 -4.4v8.8'),
    removed: new Path2D('M-4.4 0h8.8'),
    modified: new Path2D('M0 -4.6 4.6 4H-4.6Z'),
    moved: new Path2D('M-4 4l8-8m-7 0h7v7'),
  };
  const paint = rings.map(({ change }) => ({ color: tones[change] || base, mark: marks[change] }));
  const events = new AbortController();
  let id = 0;
  function stop() {
    cancelAnimationFrame(id);
    events.abort();
    layer.remove();
  }
  const start = performance.now();
  const draw = (now: number) => {
    const elapsed = Math.max(0, now - start);
    if (elapsed >= 620) return stop();
    const t = Math.min(1, elapsed / 550);
    const position = t * (1.3 - .3 * t) * last;
    const k = Math.min(last - 1, Math.floor(position)), u = position - k;
    const a = frames[Math.max(0, k - 1)], b = frames[k], c = frames[k + 1], d = frames[Math.min(last, k + 2)];
    const mix = u * u * (3 - 2 * u), left = u * (1 - u) ** 2, right = u * u * (u - 1);
    function point(j: number) {
      const delta = c[j] - b[j];
      return b[j] + delta * mix + tangent(b[j] - a[j], delta) * left + tangent(delta, d[j] - c[j]) * right;
    }

    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = back;
    const awake = 1 - Math.max(0, 1 - elapsed / 260) ** 3;
    ctx.globalAlpha = .42 + .58 * awake;
    ctx.lineWidth = stroke;
    for (let i = 0; i < rings.length; i++) {
      const x = view.x + (point(2 * i) + 76) * view.zoom;
      const y = view.y + (point(2 * i + 1) + 22) * view.zoom;
      const r = rings[i].radius * (.64 + .36 * awake);
      if (!(r > 0) || x < -r || x > width + r || y < -r || y > height + r) continue;
      const { color, mark } = paint[i];
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      if (mark) {
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(r / 10, r / 10);
        ctx.lineWidth = stroke * 10 / r + .5;
        ctx.stroke(mark);
        ctx.restore();
      }
    }
    // Reveal the SVG labels only after both sets of rings coincide.
    if (elapsed > 550) layer.style.opacity = String((620 - elapsed) / 70);
    id = requestAnimationFrame(draw);
  };
  const options = { signal: events.signal, capture: true, passive: true };
  for (const type of ['resize', 'pointerdown', 'wheel', 'keydown', 'visibilitychange']) {
    window.addEventListener(type, stop, options);
  }
  draw(start);
  host.appendChild(layer);
  return stop;
}
