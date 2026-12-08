// Visible agent cursor.
//
// The motion model: duration grows with the logarithm of the distance, the
// path bows along an elbow, it overshoots slightly and settles, and the pointer
// leans while it is moving fast. A flat CSS transition reads as a slide; this
// reads as a hand.
//
//   document.dispatchEvent(new CustomEvent("oc-cursor", { detail: { x, y } }));
//   window.__ocCursor({ x, y, action: "click" });
//
// It never fades on a timer. If the page drops the node it re-attaches itself.
(() => {
  if (window.__ocCursorInstalled) return;
  window.__ocCursorInstalled = true;

  const ID = "__oc_cursor";
  const SIZE = 22;
  const MOTION = {
    baseMs: 80,
    perBitMs: 70,
    targetPx: 24,
    minMs: 140,
    maxMs: 380,
    arc: 0.1,
    arcMaxPx: 30,
    elbow: { x: 0.6, y: 0.8 },
    overshoot: 0.03,
    overshootMaxPx: 4,
    steps: 16,
    leanDeg: 9,
    leanAtPxPerMs: 1.8,
  };

  let position = { x: 0, y: 0 };
  let hasPosition = false;

  const clamp = (v, min, max) => Math.max(min, Math.min(v, max));
  const smoother = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * t * (10 - 15 * t + 6 * t * t));

  function ensurePointer() {
    let el = document.getElementById(ID);
    if (el && el.isConnected) return el;
    el = document.createElement("div");
    el.id = ID;
    el.setAttribute("aria-hidden", "true");
    el.style.cssText = [
      "position:fixed",
      "left:0",
      "top:0",
      `width:${SIZE}px`,
      `height:${SIZE}px`,
      "z-index:2147483647",
      "pointer-events:none",
      "opacity:0",
      "background:#111827",
      "border:1.5px solid #ffffff",
      "border-radius:2px",
      "clip-path:polygon(0% 0%, 0% 100%, 30% 74%, 48% 100%, 66% 90%, 46% 65%, 78% 62%)",
      "filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))",
      "will-change:transform",
      "transform-origin:8px 7px",
    ].join(";");
    (document.documentElement || document.body).appendChild(el);
    return el;
  }

  function ripple(x, y) {
    const ring = document.createElement("div");
    ring.setAttribute("aria-hidden", "true");
    ring.style.cssText = [
      "position:fixed",
      `left:${Math.round(x) - 13}px`,
      `top:${Math.round(y) - 13}px`,
      "width:26px",
      "height:26px",
      "border-radius:50%",
      "border:2px solid #111827",
      "z-index:2147483646",
      "pointer-events:none",
      "opacity:.85",
      "transform:scale(.4)",
    ].join(";");
    (document.documentElement || document.body).appendChild(ring);
    ring
      .animate(
        [
          { transform: "scale(.4)", opacity: 0.85 },
          { transform: "scale(1.7)", opacity: 0 },
        ],
        { duration: 420, easing: "ease-out" },
      )
      .addEventListener("finish", () => ring.remove());
  }

  function pathBetween(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.max(Math.hypot(dx, dy), 1e-6);
    const raw = MOTION.baseMs + MOTION.perBitMs * Math.log2(distance / MOTION.targetPx + 1);
    const duration = Math.round(clamp(raw, MOTION.minMs, MOTION.maxMs));
    const overshoot = Math.min(MOTION.overshoot * distance, MOTION.overshootMaxPx);
    const side = dx * MOTION.elbow.y - dy * MOTION.elbow.x > 0 ? -1 : 1;
    const bow = side * Math.min(MOTION.arc * distance, MOTION.arcMaxPx);
    const nx = distance === 0 ? 0 : -dy / distance;
    const ny = distance === 0 ? 0 : dx / distance;

    const points = [];
    for (let i = 0; i <= MOTION.steps; i += 1) {
      const t = smoother(i / MOTION.steps);
      const arc = Math.sin(Math.PI * t) * bow;
      const over = t > 0.82 ? Math.sin(Math.PI * (t - 0.82) * 3.2) * overshoot : 0;
      const scale = 1 + (over / distance || 0);
      points.push({
        x: from.x + dx * t + nx * arc + dx * (scale - 1),
        y: from.y + dy * t + ny * arc + dy * (scale - 1),
      });
    }
    const lean = clamp((distance / Math.max(duration, 1)) / MOTION.leanAtPxPerMs, 0, 1) * MOTION.leanDeg;
    return { points, duration, lean, side };
  }

  function move(x, y, action) {
    const el = ensurePointer();
    const to = { x: Math.round(x), y: Math.round(y) };
    const from = hasPosition ? position : { x: to.x + 40 * MOTION.elbow.x, y: to.y + 60 * MOTION.elbow.y };
    const { points, duration, lean, side } = pathBetween(from, to);

    el.style.opacity = "1";
    el.style.transform = `translate(${points[0].x}px, ${points[0].y}px)`;
    el.style.animation = "none";

    const frames = points.map((p, index) => {
      const t = index / points.length;
      const tilt = Math.sin(Math.PI * t) * lean * side;
      return { transform: `translate(${p.x}px, ${p.y}px) rotate(${tilt.toFixed(2)}deg)` };
    });

    el.animate(frames, { duration, easing: "linear", fill: "forwards" });
    position = to;
    hasPosition = true;
    el.dataset.x = String(to.x);
    el.dataset.y = String(to.y);

    if (action === "click") setTimeout(() => ripple(to.x, to.y), Math.max(60, duration - 40));
    return { x: to.x, y: to.y, duration };
  }

  window.__ocCursor = ({ x, y, action } = {}) => {
    if (typeof x !== "number" || typeof y !== "number") return null;
    return move(x, y, action);
  };

  window.__ocCursorShown = () => {
    const el = document.getElementById(ID);
    return !!(el && el.isConnected && getComputedStyle(el).opacity === "1");
  };

  document.addEventListener(
    "oc-cursor",
    (event) => {
      const detail = (event && event.detail) || {};
      if (typeof detail.x === "number" && typeof detail.y === "number") move(detail.x, detail.y, detail.action);
    },
    true,
  );

  // Some pages re-render their root and drop loose nodes; put the pointer back.
  const observer = new MutationObserver(() => {
    if (!hasPosition) return;
    const el = document.getElementById(ID);
    if (el && el.isConnected) return;
    if (!document.documentElement) return;
    const fresh = ensurePointer();
    fresh.style.transform = `translate(${position.x}px, ${position.y}px)`;
    fresh.style.opacity = "1";
  });
  try {
    observer.observe(document.documentElement, { childList: true });
  } catch {
    /* ignore */
  }
})();
