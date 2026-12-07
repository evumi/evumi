// The supplied landing's animation engine, scoped and disposed on route changes.
export function initializeReport(root, translate) {
  const cleanups = [];
  const timeouts = new Set(), frames = new Set();
  const listeners = new AbortController();
  let disposed = false;
  const listen = (target, type, fn, options = {}) => target.addEventListener(type, fn, { ...options, signal: listeners.signal });
  const setTimeout = (fn, ms) => { if (disposed) return; const id = window.setTimeout(() => { timeouts.delete(id); if (!disposed) fn(); }, ms); timeouts.add(id); return id; };
  const clearTimeout = id => { window.clearTimeout(id); timeouts.delete(id); };
  const requestAnimationFrame = fn => { if (disposed) return 0; const id = window.requestAnimationFrame(t => { frames.delete(id); if (!disposed) fn(t); }); frames.add(id); return id; };
  const cancelAnimationFrame = id => { window.cancelAnimationFrame(id); frames.delete(id); };
  const observe = Native => class extends Native { constructor(callback, options) { super((...args) => { if (!disposed) callback(...args); }, options); cleanups.push(() => this.disconnect()); } };
  const IntersectionObserver = observe(window.IntersectionObserver), ResizeObserver = observe(window.ResizeObserver), MutationObserver = observe(window.MutationObserver);
  const addEventListener = (type, fn, options) => listen(window, type, fn, options);
  const matchMedia = query => { const media = window.matchMedia(query); return { get matches(){return media.matches;}, addEventListener(type,fn){listen(media,type,fn);} }; };
  const document = { documentElement: root, fonts: window.document.fonts, get hidden(){return window.document.hidden;},
    getElementById: id => root.querySelector('#'+id), querySelector: selector => root.querySelector(selector), querySelectorAll: selector => root.querySelectorAll(selector),
    createElement: tag => window.document.createElement(tag), createRange: () => window.document.createRange(),
    addEventListener(type,fn,options){listen(window.document,type,fn,options);}
  };
  const localize = value => typeof value === 'string' ? translate(value) : Array.isArray(value) ? value.map(localize) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v])=>[k,localize(v)])) : value;

  // Timers retain their remaining delay while their own demo is out of view.
  function activity(host, onChange = () => {}, threshold = 0) {
    let visible = false, active = false;
    const tasks = new Set();
    function start(task) {
      task.started = performance.now();
      task.id = setTimeout(() => { tasks.delete(task); task.fn(); }, task.remaining);
    }
    function update() {
      const next = visible && !document.hidden && !disposed;
      if (next === active) return;
      active = next;
      for (const task of tasks) {
        if (active) start(task);
        else { clearTimeout(task.id); task.remaining = Math.max(0, task.remaining - (performance.now() - task.started)); }
      }
      onChange(active);
    }
    new IntersectionObserver(([entry]) => { visible = entry.isIntersecting && entry.intersectionRatio >= threshold; update(); }, { threshold }).observe(host);
    document.addEventListener('visibilitychange', update);
    cleanups.push(() => { tasks.clear(); onChange(false); });
    return {
      get active() { return active; },
      after(fn, ms) { if (disposed) return; const task = { fn, remaining: ms, id: undefined, started: 0 }; tasks.add(task); if (active) start(task); return task; },
      cancel(task) { if (task) { clearTimeout(task.id); tasks.delete(task); } },
    };
  }

  // One delegated listener also covers the language tabs rebuilt on API changes.
  function tabGroup(list, panel, prefix, select, orientation = 'horizontal') {
    list.setAttribute('aria-orientation', orientation);
    panel.id ||= `${prefix}-panel`;
    panel.setAttribute('role', 'tabpanel');
    panel.tabIndex = 0;
    const buttons = () => [...list.querySelectorAll(':scope > [role="tab"]')];
    listen(list, 'click', event => {
      const button = event.target.closest('[role="tab"]');
      const index = buttons().indexOf(button);
      if (index >= 0) { const focused = button === window.document.activeElement; select(index); if (focused) buttons()[index].focus(); }
    });
    listen(list, 'keydown', event => {
      const tabs = buttons(), index = tabs.indexOf(event.target);
      if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
      const previous = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
      const next = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
      const target = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : event.key === previous ? (index + tabs.length - 1) % tabs.length : event.key === next ? (index + 1) % tabs.length : -1;
      if (target < 0) return;
      event.preventDefault(); select(target); buttons()[target].focus();
    });
    return index => {
      buttons().forEach((button, i) => {
        button.id = `${prefix}-tab-${i}`;
        button.setAttribute('aria-controls', panel.id);
        button.setAttribute('aria-selected', String(i === index));
        button.tabIndex = i === index ? 0 : -1;
      });
      panel.setAttribute('aria-labelledby', `${prefix}-tab-${index}`);
    };
  }

(() => {
  const canvas = document.getElementById('footer-wordmark');
  if (!canvas) return;
  const host = canvas.parentElement;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const mask = document.createElement('canvas'), paint = mask.getContext('2d', { willReadFrequently:true });
  if (!paint) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let points = [], width = 0, height = 0, visible = false, frame = 0, last = 0;
  const pointer = { x: -1000, y: -1000 };
  function setup() {
    width = host.clientWidth; height = host.clientHeight;
    if (!width || !height) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width*dpr); canvas.height = Math.round(height*dpr);
    ctx.setTransform(dpr,0,0,dpr,0,0);
    mask.width = width; mask.height = height;
    const size = Math.min(width*.33,height*1.04);
    paint.font = `500 ${size}px Geist, Arial, sans-serif`;
    paint.textAlign = 'center'; paint.textBaseline = 'middle';
    paint.fillText('evumi',width/2,height*.49,width*.92);
    const pixels = paint.getImageData(0,0,width,height).data;
    const gap = width < 700 ? 4.7 : 7.2;
    points = [];
    for (let y=gap/2;y<height;y+=gap) for(let x=gap/2;x<width;x+=gap) {
      if(pixels[(Math.floor(y)*width+Math.floor(x))*4+3]>100) points.push({x,y,r:gap*.29,seed:(Math.sin(x*12.9898+y*78.233)*43758.5453)%1});
    }
    host.classList.add('is-ready'); draw(0);
  }
  function draw(time) {
    ctx.clearRect(0,0,width,height);
    const sweep = ((time*.000065)%1.5-.25)*width;
    for(const p of points) {
      const near = !reduced.matches && Math.hypot(p.x-pointer.x,p.y-pointer.y)<100;
      const glow = Math.abs(p.x-sweep)<width*.11;
      const filled = reduced.matches ? p.seed>.1 : Math.sin(p.x*.018+p.y*.029-time*.00065)+p.seed>.25;
      ctx.beginPath();ctx.arc(p.x,p.y,p.r,0,Math.PI*2);
      ctx.fillStyle = near?'#7099ff':glow?'#ffffff':'#d7d7d7';
      ctx.strokeStyle = near?'#7099ff':glow?'#c5c5c5':'#777777';ctx.lineWidth=.8;
      if(filled||near)ctx.fill();else ctx.stroke();
    }
  }
  function tick(time){frame=0;if(!visible||document.hidden||reduced.matches)return;if(time-last>40){draw(time);last=time;}frame=requestAnimationFrame(tick);}
  function resume(){cancelAnimationFrame(frame);frame=0;if(reduced.matches){draw(0);return;}if(visible&&!document.hidden)frame=requestAnimationFrame(tick);}
  new ResizeObserver(setup).observe(host);
  new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;resume();}).observe(host);
  listen(host,'pointermove',e=>{const rect=host.getBoundingClientRect();pointer.x=e.clientX-rect.left;pointer.y=e.clientY-rect.top;},{passive:true});
  listen(host,'pointerleave',()=>{pointer.x=pointer.y=-1000;});
  document.addEventListener('visibilitychange',resume);
  reduced.addEventListener('change',resume);
  // Font loading events are abortable; a pending fonts.ready promise is not.
  listen(document.fonts,'loadingdone',setup);
  setup();
})();


(() => {
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

/* ---------- nav ---------- */
const nav = document.getElementById("nav");
const navShell = nav.parentElement;
let lastScroll = scrollY;
const onScroll = () => {
  const y = scrollY, delta = y - lastScroll;
  nav.classList.toggle("scrolled", y > 40);
  // Ignore small jitter (trackpads, mobile toolbars); keep it visible inside the first screen or while focused.
  if (y < innerHeight || navShell.contains(window.document.activeElement)) navShell.classList.remove("is-hidden");
  else if (Math.abs(delta) > 6) navShell.classList.toggle("is-hidden", delta > 0);
  if (Math.abs(delta) > 6 || y < innerHeight) lastScroll = y;
};
listen(navShell, "focusin", () => navShell.classList.remove("is-hidden"));
cleanups.push(() => navShell.classList.remove("is-hidden"));
addEventListener("scroll", onScroll, { passive: true }); onScroll();

/* ---------- reveal: each module rises in as it enters the viewport ---------- */
// The hero keeps its own entrance; grid children stagger. Nested targets would compound opacity.
const revealCandidates = [...document.querySelectorAll('.reveal, section:not(.hero) .h2, section:not(.hero) .lede, .proof, .explorer, .grid2 > *, .grid3 > *, .pipe > *, .uc > *, .dgrid > *, .chips')];
const revealTargets = revealCandidates.filter(el => !el.closest('.hero') && !revealCandidates.some(other => other !== el && other.contains(el)));
revealTargets.forEach(el => {
  el.classList.add('reveal');
  const siblings = [...el.parentElement.children].filter(child => revealTargets.includes(child));
  el.style.setProperty('--reveal-i', String(Math.min(siblings.indexOf(el), 4)));
});
const reveal = el => el.classList.add('in');
if (reduce) revealTargets.forEach(reveal);
else {
  root.classList.add('motion-ready');
  cleanups.push(() => root.classList.remove('motion-ready'));
  const rio = new IntersectionObserver(entries => entries.forEach(entry => { if (entry.isIntersecting) { reveal(entry.target); rio.unobserve(entry.target); } }), { rootMargin: '0px 0px -8% 0px' });
  revealTargets.forEach(el => rio.observe(el));
  // Keyboard focus and deep links must never land on transparent content.
  listen(root, 'focusin', event => { const target = event.target.closest('.reveal'); if (target) reveal(target); });
}

/* Reserve the tallest state of typed or rotating content so the page never jumps. */
function reserve(el, variants, deep = false) {
  let width = 0;
  const measure = () => {
    if (disposed || !el.isConnected) return;
    width = el.getBoundingClientRect().width;
    const probe = el.cloneNode(deep);
    probe.removeAttribute('id'); probe.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    probe.classList.add('measure-probe'); probe.setAttribute('aria-hidden', 'true'); probe.inert = true;
    Object.assign(probe.style, { position: 'absolute', visibility: 'hidden', pointerEvents: 'none', left: '0', top: '0', width: `${width}px`, minHeight: '0', height: 'auto' });
    el.after(probe);
    let max = 0;
    for (const render of variants()) { render(probe); max = Math.max(max, probe.getBoundingClientRect().height); }
    probe.remove();
    // Measured layout sizes; reveal transforms only translate, so they don't skew this.
    el.style.minHeight = `${Math.ceil(max + 0.5)}px`;
  };
  new ResizeObserver(() => { if (el.getBoundingClientRect().width !== width) measure(); }).observe(el);
  window.document.fonts.ready.then(measure);
  measure();
}

/* ---------- dot-matrix engine ---------- */
const DIG = { "0":"111101101101111","1":"010110010010111","2":"111001111100111","3":"111001111001111","4":"101101111001001","5":"111100111001111","6":"111100111101111","7":"111001001001001","8":"111101111101111","9":"111101111001111","+":"000010111010000","%":"101001010100101","→":"000001111001000"};
const glyph = (str, gx, gy, x, y, s = 1) => { // is (x,y) inside text drawn at gx,gy with scale s
  const cx = Math.floor((x - gx) / s), cy = Math.floor((y - gy) / s);
  if (cy < 0 || cy > 4 || cx < 0) return 0;
  const i = Math.floor(cx / 4), col = cx % 4;
  if (i >= str.length || col === 3) return 0;
  const g = DIG[str[i]]; return g && g[cy * 3 + col] === "1" ? 1 : 0;
};
const hash = (x, y) => { const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return h - Math.floor(h); };
const ell = (x, y, cx, cy, rx, ry) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 < 1;

// Each scene: cell size (px), and f(x,y,t,c,r) -> -1 none, 0 hollow, 0..1 filled intensity.
const SCENES = {
  "band-l": { cell: 16, f: (x, y, t, c, r) => { const d = Math.abs(x - (y * 0.55 + Math.sin(y * 0.15 + t * 0.6) * 2.5 + c * 0.15)); const n = hash(x, y); if (d > 3.2) return n > 0.985 ? 0 : -1; const tw = Math.sin(t * 2 + n * 20) * 0.5 + 0.5; return n > 0.8 ? (tw > 0.6 ? 1 : 0.35) : 0; } },
  "band-r": { cell: 16, f: (x, y, t, c, r) => { const d = Math.abs((c - x) - (y * 0.5 + Math.cos(y * 0.13 + t * 0.5) * 2.5 + c * 0.2)); const n = hash(x + 9, y); if (d > 3.4) return n > 0.985 ? 0 : -1; const tw = Math.sin(t * 2.2 + n * 17) * 0.5 + 0.5; return n > 0.78 ? (tw > 0.55 ? 1 : 0.35) : 0; } },
  "frame": { cell: 15, ring: "rgba(255,255,255,.38)", fill: "#fff", f: (x, y, t, c, r) => { if (x > 0 && x < c - 1 && y > 0 && y < r - 1) return -1; const p = ((x + y) * 0.4 - t * 6) % c; return Math.abs(((p % c) + c) % c) < 1.2 ? 0.9 : 0; } },
  "live": { cell: 9, f: (x, y, t, c, r) => {
      const n = 120 + Math.floor(t / 2.2) % 9 * 3 + (Math.floor(t / 2.2) % 3);
      const s = String(n), sc = 3, w = s.length * 4 * sc - sc, gx = Math.floor((c - w) / 2), gy = Math.floor((r - 5 * sc) / 2) - 2;
      if (glyph(s, gx, gy, x, y, sc)) return 1;
      const d = Math.hypot(x - c / 2, (y - r / 2) * 1.4), ring = (t * 9) % (c * 0.7);
      if (Math.abs(d - ring) < 0.8) return 0.45 * (1 - ring / (c * 0.7));
      return (x + y) % 2 ? -1 : 0; } },
  "sources": { cell: 9, f: (x, y, t, c, r) => {
      const rows = [0.92, 0.84, 0.6, 0.55, 0.52], h = Math.floor(r / rows.length);
      const i = Math.floor(y / h), yy = y % h; if (i >= rows.length || yy < 1 || yy > h - 2) return -1;
      const startX = Math.floor(c * 0.3), grow = Math.min(1, ((t % 9) / 1.6) - i * 0.12);
      const len = Math.max(0, grow) * rows[i] * (c - startX - 1) * (1 + Math.sin(t * 1.5 + i) * 0.02);
      if (x < startX - 1) return -1; if (x - startX < len) return 1 - i * 0.12; return 0; } },
  "funnel": { cell: 9, f: (x, y, t, c, r) => {
      const ws = [1, 0.45, 0.34, 0.12], h = Math.floor(r / ws.length), i = Math.floor(y / h), yy = y % h;
      if (i >= ws.length || yy < 1 || yy > h - 2) return (x + y) % 3 ? -1 : 0;
      const sx = Math.floor(c * 0.3), avail = c - sx - 1, w = Math.max(2, ws[i] * avail), x0 = sx + (avail - w) / 2;
      if (x < sx - 1) return -1;
      const flow = (t * 1.3) % ws.length, drop = Math.floor(flow) === i && Math.abs(x - (sx + avail / 2)) < 1 + (1 - (flow % 1)) * 2;
      if (x >= x0 && x < x0 + w) return drop ? 0.4 : 1 - i * 0.13; return (x + y) % 3 ? -1 : 0; } },
  "map": { cell: 8, f: (x, y, t, c, r) => {
      const u = x / c, v = y / r;
      const land = ell(u, v, .2, .34, .13, .2) || ell(u, v, .27, .7, .06, .2) || ell(u, v, .49, .3, .06, .12) || ell(u, v, .52, .6, .07, .2) || ell(u, v, .7, .34, .17, .2) || ell(u, v, .84, .74, .06, .09);
      if (!land) return -1;
      const cities = [[.72, .35], [.79, .4], [.2, .3], [.49, .28], [.84, .74], [.27, .66]];
      for (let k = 0; k < cities.length; k++) { const [cx, cy] = cities[k]; const d = Math.hypot((u - cx) * c, (v - cy) * r); const pulse = (t * 1.6 + k * 0.7) % 3; if (d < 1.2) return 1; if (Math.abs(d - pulse * 1.6) < 0.6 && pulse < 2) return 0.55; }
      return 0; } },
  "stage": { cell: 15, f: (x, y, t, c, r) => { const n = hash(x, y); return Math.sin(t * 1.2 + n * 30) > 0.97 ? 0.5 : 0; } },
  "uc-price": { cell: 7, f: (x, y, t, c, r) => { const s = t % 6 < 3 ? "49" : "59"; const g = glyph(s, 4, 3, x, y, 2); if (g) return 1; if (y === r - 2 && x < (t % 3) / 3 * c) return 0.7; return (x * y) % 4 ? -1 : 0; } },
  "uc-content": { cell: 7, f: (x, y, t, c, r) => { const cols = 7, bw = Math.floor(c / cols); const i = Math.floor(x / bw); if (x % bw === bw - 1) return -1; const hgt = (0.25 + 0.65 * Math.abs(Math.sin(i * 1.7 + 0.6))) * (0.85 + 0.15 * Math.sin(t * 1.4 + i)) * r; return y > r - hgt ? (i === 4 ? 1 : 0.38) : 0; } },
  "uc-ai": { cell: 7, f: (x, y, t, c, r) => { const curve = r - 2 - (x / c) ** 1.6 * (r - 4) - Math.sin(x * 0.7 + t * 2) * 0.6; const head = (t * 6) % c; if (Math.abs(y - curve) < 0.9 && x <= head) return 1; if (y > curve && x <= head) return 0.18; return 0; } },
  "uc-alert": { cell: 7, f: (x, y, t, c, r) => { const cx = c / 2, top = 2; const bellW = y - top; const inBell = y >= top && y < r - 4 && Math.abs(x - cx) < 1 + bellW * 0.55; const sw = Math.sin(t * 6) * (t % 4 < 1 ? 1 : 0); if (inBell && Math.abs(x - cx - sw) < 1 + bellW * 0.55) return 1; if (y === r - 2 && Math.abs(x - cx) < 1.5) return 1; return 0; } },
  "ico-box": { cell: 4, f: (x, y, t, c, r) => { const p = Math.min(1, (t % 5) / 2); const edge = x === 3 || x === c - 4 || y === 3 || y === r - 4 || y === Math.floor(r / 2); const inside = x >= 3 && x <= c - 4 && y >= 3 && y <= r - 4; if (edge && inside) return (x + y) / (c + r) < p ? 1 : 0.15; return inside ? 0 : -1; } },
  "ico-cloud": { cell: 4, f: (x, y, t, c, r) => { const u = x / c, v = y / r; const cl = ell(u, v, .35, .52, .22, .2) || ell(u, v, .58, .42, .25, .25) || ell(u, v, .72, .58, .2, .17); if (!cl) return -1; const arrow = Math.abs(u - .55) < .05 && v > .38 && v < .7 || (Math.abs(v - (.5 + (t % 1.5) * .05)) < .04 && Math.abs(u - .55) < (.66 - v) * .9); return arrow ? 0.15 : 1; } },
  "ico-key": { cell: 4, f: (x, y, t, c, r) => { const u = x / c, v = y / r; const ring = Math.abs(Math.hypot(u - .32, v - .5) - .17) < .05; const shaft = v > .46 && v < .54 && u > .46 && u < .88; const teeth = (Math.abs(u - .74) < .03 || Math.abs(u - .84) < .03) && v > .5 && v < .66; const glow = Math.hypot(u - .32, v - .5) < .1 && Math.sin(t * 3) > 0; return ring || shaft || teeth ? 1 : glow ? 0.4 : -1; } },
  "doc-key": { cell: 10, f: (x, y, t, c, r) => { const s = "200"; const g = glyph(s, Math.floor((c - 11 * 2) / 2), 4, x, y, 2); if (g) return 1; return Math.sin(t * 2 + hash(x, y) * 12) > 0.9 ? 0.6 : 0; } },
  "doc-ai": { cell: 10, f: (x, y, t, c, r) => { const u = x - c / 2, v = y - r / 2; const a = Math.atan2(v, u) + t * 0.6, d = Math.hypot(u, v * 1.2); if (d < 2.2) return 1; if (Math.abs(d - 5) < 0.6 && Math.sin(a * 3) > 0.2) return 1; if (Math.abs(d - 8) < 0.6 && Math.sin(a * 5 - t) > 0.4) return 0.6; return 0; } },
  "doc-ship": { cell: 10, f: (x, y, t, c, r) => { const bob = Math.round(Math.sin(t * 1.5)); const hull = y === 9 + bob && x > 5 && x < c - 6 || y === 10 + bob && x > 7 && x < c - 8; const box = y > 4 + bob && y < 9 + bob && x > 9 && x < c - 10 && (x % 4 !== 1); const wave = y === r - 3 && Math.sin(x * 0.8 - t * 3) > 0.2; return hull || box ? 1 : wave ? 0.6 : 0; } },
  "cta": { cell: 16, f: (x, y, t, c, r) => { const n = hash(x, y); if (n < 0.45) return -1; if (c > 30 && x < c * 0.5 && y > r * 0.2 && y < r * 0.8) return -1; const tw = Math.sin(t * 1.4 + n * 40); return tw > 0.93 ? 1 : n > 0.9 ? 0.25 : 0; } },
  "cta-num": { cell: 5, f: (x, y, t, c, r) => { const s = String(178 + Math.floor(t / 1.8) % 6); const w = s.length * 4 * 2; if (glyph(s, Math.floor((c - w) / 2), 1, x, y, 2)) return 1; return x % 2 ? -1 : 0; } },
};

const canvases = [...document.querySelectorAll("canvas[data-dots]")].map((el) => ({ el, scene: SCENES[el.dataset.dots], on: false, size: null }));
let palette;
const readPalette = () => { palette = { on: css("--accent"), off: css("--dot-off") }; };
readPalette();
new MutationObserver(readPalette).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", readPalette);

const vio = new IntersectionObserver((es) => { es.forEach((e) => { const c = canvases.find((k) => k.el === e.target); if (c) c.on = e.isIntersecting; }); resumeCanvases(); });
canvases.forEach((c) => vio.observe(c.el));

function draw(c, t) {
  const { el, scene } = c; const dpr = Math.min(devicePixelRatio || 1, 2);
  const w = el.clientWidth, h = el.clientHeight; if (!w || !h) return;
  if (!c.size || c.size[0] !== w || c.size[1] !== h) { el.width = w * dpr; el.height = h * dpr; c.size = [w, h]; }
  const ctx = el.getContext("2d"); if (!ctx) return; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
  const cell = scene.cell, cols = Math.floor(w / cell), rows = Math.floor(h / cell);
  const ox = (w - cols * cell) / 2 + cell / 2, oy = (h - rows * cell) / 2 + cell / 2, rad = cell * 0.32;
  const onC = el.dataset.on || scene.fill || palette.on, offC = el.dataset.off || scene.ring || palette.off;
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const v = scene.f(x, y, t, cols, rows); if (v < 0) continue;
    const px = ox + x * cell, py = oy + y * cell;
    ctx.beginPath(); ctx.arc(px, py, rad, 0, Math.PI * 2);
    if (v === 0) { ctx.strokeStyle = offC; ctx.lineWidth = 1; ctx.stroke(); }
    else { ctx.globalAlpha = Math.max(0.15, v); ctx.fillStyle = onC; ctx.fill(); ctx.globalAlpha = 1; }
  }
}
let canvasFrame = 0, canvasTime = 0, lastCanvasTime = 0;
const canvasesActive = () => !document.hidden && canvases.some(c => c.on && c.scene);
function frame(now) {
  canvasFrame = 0;
  if (!canvasesActive()) return;
  if (lastCanvasTime) canvasTime += now - lastCanvasTime;
  lastCanvasTime = now;
  for (const c of canvases) if (c.on && c.scene) draw(c, canvasTime / 1000);
  canvasFrame = requestAnimationFrame(frame);
}
function resumeCanvases() {
  cancelAnimationFrame(canvasFrame); canvasFrame = 0; lastCanvasTime = 0;
  if (!canvasesActive()) return;
  if (reduce) { canvases.forEach(c => c.on && c.scene && draw(c, 3)); return; }
  canvasFrame = requestAnimationFrame(frame);
}
document.addEventListener('visibilitychange', resumeCanvases);
addEventListener('resize', resumeCanvases);

/* labels over the sources and funnel scenes */
const label = (host, items) => items.forEach(([txt, top, left]) => { const s = document.createElement("span"); s.className = "viz-label"; s.textContent = translate(txt); s.style.top = top; s.style.left = left; host.appendChild(s); cleanups.push(() => s.remove()); });
label(document.getElementById("viz-src"), [["直接访问", "11%", "4%"], ["Google", "30%", "4%"], ["ChatGPT", "49%", "4%"], ["X", "68%", "4%"], ["Baidu", "86%", "4%"]].map(([a, b, c]) => [a, `calc(${b} - 6px)`, c]));
label(document.getElementById("viz-funnel"), [["价格页 122", "12.5%", "4%"], ["注册 55", "37.5%", "4%"], ["创建项目 41", "62.5%", "4%"], ["购买 15", "87.5%", "4%"]].map(([a, b, c]) => [a, `calc(${b} - 8px)`, c]));

/* ---------- hero typing console ---------- */
const Q = localize([
  { q: "现在有多少人在站上？", a: ["1", "位当前访客", "实时"] },
  { q: "过去 24 小时，来自 ChatGPT 的访客", a: ["19", "位访客", "+12%"] },
  { q: "今天哪个页面最受欢迎", a: ["/pricing", "122 位访客 · 68.5%", "第 1"] },
  { q: "价格页 → 注册 的转化率", a: ["30.9%", "55 / 178 位访客", "-2 pp", true] },
  { q: "访客最多的城市", a: ["上海", "在 Asia/Shanghai 时区", "地图"] },
]);
const tabs = [...document.querySelectorAll(".tab")], qtext = document.getElementById("qtext"), qans = document.getElementById("qans");
const queryPanel = document.createElement('div');
qtext.parentElement.before(queryPanel); queryPanel.append(qtext.parentElement, qans);
cleanups.push(() => queryPanel.replaceWith(...queryPanel.childNodes));
const queryTabs = tabGroup(tabs[0].parentElement, queryPanel, 'report-query', i => showQuery(i, true));
const queryActivity = activity(document.getElementById('console'));
let qi = 0, typing, auto;
function showQuery(i, user) {
  qi = i; queryActivity.cancel(typing); queryTabs(i);
  qans.classList.remove("show"); qans.innerHTML = "";
  const full = Q[i].q; let n = reduce ? full.length : 0;
  const step = () => {
    qtext.innerHTML = ""; qtext.append(full.slice(0, n)); const c = document.createElement("span"); c.className = "caret"; qtext.append(c);
    if (n < full.length) { n++; typing = queryActivity.after(step, 55 + Math.random() * 60); }
    else if (reduce) answer(i);
    else typing = queryActivity.after(() => answer(i), 450);
  }; step();
  if (user) restartAuto();
}
function fillAnswer(target, [v, label, delta, neg]) {
  target.innerHTML = `<strong></strong><span></span><span class="delta${neg ? " neg" : ""}"></span>`;
  target.children[0].textContent = v; target.children[1].textContent = label; target.children[2].textContent = delta;
}
function answer(i) {
  fillAnswer(qans, Q[i].a);
  void qans.offsetWidth; qans.classList.add("show");
}
reserve(qans, () => Q.map(item => probe => fillAnswer(probe, item.a)));
function restartAuto() { queryActivity.cancel(auto); if (!reduce) auto = queryActivity.after(() => { if (!queryPanel.parentElement.contains(window.document.activeElement)) showQuery((qi + 1) % Q.length); restartAuto(); }, 6500); }
listen(document.getElementById('qrun'), 'click', () => { queryActivity.cancel(typing); qtext.textContent = Q[qi].q; answer(qi); });
showQuery(0); restartAuto();

/* ---------- marquee ---------- */
const SRC = [["直接访问", null], ["Google", "google.ico"], ["ChatGPT", "chatgpt.webp"], ["X", "x.svg"], ["Baidu", "browser-baidu.ico"], ["DuckDuckGo", "duckduckgo.ico"], ["Newsletter", null], ["Bing", "bing.png"], ["GitHub", "github.ico"], ["微信", "browser-wechat.svg"], ["Perplexity", "perplexity.png"], ["Instagram", "browser-instagram.svg"]];
const mt = document.getElementById('mtrack');
mt.replaceChildren();
for (let copy = 0; copy < 2; copy++) for (const [name, asset] of SRC) {
  const source = document.createElement('span'), icon = document.createElement('em');
  source.className = 'src';
  if (copy) source.setAttribute('aria-hidden', 'true');
  icon.setAttribute('aria-hidden', 'true');
  if (asset) {
    const image = document.createElement('img');
    image.src = `/icons/brands/${asset}`; image.alt = ''; image.width = image.height = 22; image.draggable = false;
    image.style.objectFit = 'contain'; icon.append(image);
    listen(image, 'error', () => { image.hidden = true; }, { once: true });
  } else {
    // These are traffic categories, so use symbols rather than a vendor logo.
    icon.style.color = 'var(--muted)';
    icon.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">${name === 'Newsletter' ? '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 6 9 7 9-7"/>' : '<path d="m9 5-6 6 6 6M3 11h12a6 6 0 0 1 6 6v2"/>'}</svg>`;
  }
  source.append(icon, translate(name)); mt.append(source);
}

/* ---------- terminal ---------- */
const T = localize([
  `<span class="c"># 发给你的编程助手</span>\n帮我接入 Evumi：在 <a href="/docs">evumi.bunship.site/docs</a> 创建 API 密钥，把追踪脚本加到 layout，然后查询今天的访客数。`,
  `<span class="k">{</span>\n  <span class="s">"mcpServers"</span>: {\n    <span class="s">"evumi"</span>: { <span class="s">"url"</span>: <span class="s">"https://evumi.bunship.site/api/mcp"</span> }\n  }\n<span class="k">}</span>\n<span class="c"># 首次使用会打开浏览器 OAuth，选择可读的站点</span>`,
  `<span class="k">curl</span> https://evumi.bunship.site/api/v1/stats/realtime/visitors \\\n  -H <span class="s">"Authorization: Bearer $EVUMI_KEY"</span> \\\n  -G -d site_id=example.com\n<span class="c"># → 3</span>`,
]);
const tbody = document.getElementById("tbody"), ttabs = [...document.querySelectorAll(".term-tab")];
const terminalTabs = tabGroup(ttabs[0].parentElement, tbody, 'report-terminal', typeTerm);
const terminalActivity = activity(tbody);
let tt;
function typeTerm(i) {
  terminalTabs(i);
  terminalActivity.cancel(tt);
  const tmp = document.createElement("div"); tmp.innerHTML = T[i];
  // type plain text, then swap in the highlighted markup
  const plain = tmp.textContent; let n = reduce ? plain.length : 0;
  const step = () => { if (n >= plain.length) { tbody.innerHTML = T[i]; return; } tbody.textContent = plain.slice(0, n); n += 2; tt = terminalActivity.after(step, 18); };
  step();
}
terminalTabs(0); tbody.innerHTML = T[0];
reserve(tbody, () => T.map(html => probe => { probe.innerHTML = html; }));
if (!reduce) tt = terminalActivity.after(() => typeTerm(0), 0);

/* ---------- pipeline trace ---------- */
const steps = [...document.querySelectorAll(".step")], tfoot = document.querySelector(".trace-foot");
const traceActivity = activity(document.getElementById('trace'), undefined, 0.4);
let traceTimer;
function playTrace() {
  traceActivity.cancel(traceTimer); steps.forEach((s) => s.classList.remove("on")); tfoot.classList.remove("on");
  let i = 0; const next = () => { if (i < steps.length) { steps[i++].classList.add("on"); traceTimer = traceActivity.after(next, 700); } else { tfoot.classList.add("on"); traceTimer = traceActivity.after(playTrace, 3200); } };
  traceTimer = traceActivity.after(next, 300);
}
steps.forEach((s) => s.classList.add("on")); tfoot.classList.add("on");
if (!reduce) traceTimer = traceActivity.after(playTrace, 0);

/* ---------- API explorer ---------- */
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const hl = source => {
  // Tokenize raw source once. Never run replacements over generated HTML.
  const tokens = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(\/\/[^\n]*|#[^\n]*)|\b(const|await|import|from|new|async|return|def|print|true|false)\b|\b(\d+(?:\.\d+)?)\b/g;
  let result = '', end = 0;
  for (const match of source.matchAll(tokens)) {
    result += esc(source.slice(end, match.index));
    const kind = match[1] ? 's' : match[2] ? 'c' : match[3] ? 'k' : 'n';
    // Close spans at line boundaries before renderCode wraps each line.
    result += match[0].split('\n').map(part => `<span class="tok-${kind}">${esc(part)}</span>`).join('\n');
    end = match.index + match[0].length;
  }
  return result + esc(source.slice(end));
};
const DOT_GLYPHS = {
 pulse: ['000000000','000010000','000110000','001010100','111010111','000011000','000010000','000000000','000000000'],
 chart: ['000000000','000001100','000001100','001101100','001101100','111101100','111101100','111111110','000000000'],
 goal: ['001111100','011000110','110000011','100111001','100101001','100111001','110000011','011000110','001111100'],
 ai: ['000010000','010010010','001010100','000111000','111111111','000111000','001010100','010010010','000010000'],
 ship: ['000010000','000111000','001111100','001010100','011111110','010111010','000111000','001010100','010000010']
};
const ICON = Object.fromEntries(Object.entries(DOT_GLYPHS).map(([key, rows]) => [key, '<svg viewBox="0 0 27 27" aria-hidden="true">' + rows.flatMap((row, y) => [...row].map((cell, x) => cell === '1' ? `<circle cx="${x*3+1.5}" cy="${y*3+1.5}" r=".95" fill="currentColor" style="--d:${(x + y) * 90}"/>` : '')).join('') + '</svg>']));
const API = localize([
  { t: "接入追踪脚本", d: "一行脚本记录页面浏览，自定义事件也用同一个函数。", i: "pulse", foot: "<script> · Tracker SDK", code: {
    HTML: `<script defer data-domain="example.com"\n  src="https://evumi.bunship.site/js/script.js"><\/script>\n\n<script>\n  window.plausible = window.plausible || function() {\n    (window.plausible.q = window.plausible.q || []).push(arguments);\n  };\n  // 记录一次转化目标\n  window.plausible("注册", { props: { plan: "pro" } });\n<\/script>`,
    React: `import { useEffect } from "react";\n\nexport function SignupDone() {\n  useEffect(() => {\n    window.plausible?.("注册", { props: { plan: "pro" } });\n  }, []);\n  return <p>欢迎加入</p>;\n}` } },
  { t: "查询统计数据", d: "按日期、维度和筛选条件查询，返回结构与 Plausible v2 一致。", i: "chart", foot: "POST /api/v2/query", code: {
    cURL: `curl https://evumi.bunship.site/api/v2/query \\\n  -H "Authorization: Bearer $EVUMI_KEY" \\\n  -d '{\n    "site_id": "example.com",\n    "metrics": ["visitors", "bounce_rate"],\n    "date_range": "7d",\n    "dimensions": ["visit:source"]\n  }'`,
    TypeScript: `const res = await fetch("https://evumi.bunship.site/api/v2/query", {\n  method: "POST",\n  headers: { Authorization: \`Bearer \${process.env.EVUMI_KEY}\` },\n  body: JSON.stringify({\n    site_id: "example.com",\n    metrics: ["visitors", "bounce_rate"],\n    date_range: "7d",\n    dimensions: ["visit:source"],\n  }),\n});\nconst { results } = await res.json();`,
    Python: `import os, requests\n\nres = requests.post(\n    "https://evumi.bunship.site/api/v2/query",\n    headers={"Authorization": f"Bearer {os.environ['EVUMI_KEY']}"},\n    json={\n        "site_id": "example.com",\n        "metrics": ["visitors", "bounce_rate"],\n        "date_range": "7d",\n    },\n)\nprint(res.json()["results"])` } },
  { t: "实时访客", d: "查看当前在站上的人数，适合放进大屏或机器人。", i: "pulse", foot: "GET /api/v1/stats/realtime/visitors", code: {
    cURL: `curl -G https://evumi.bunship.site/api/v1/stats/realtime/visitors \\\n  -H "Authorization: Bearer $EVUMI_KEY" \\\n  -d site_id=example.com\n\n# 3` } },
  { t: "管理站点与目标", d: "创建站点、幂等地创建目标，启用或隐藏属性。", i: "goal", foot: "Sites API", code: {
    cURL: `curl -X PUT https://evumi.bunship.site/api/v1/sites/goals \\\n  -H "Authorization: Bearer $EVUMI_KEY" \\\n  -d site_id=example.com \\\n  -d goal_type=event \\\n  -d event_name=注册\n\n# 已存在同名目标时直接返回，不会重复创建` } },
  { t: "连接 AI 客户端", d: "MCP 服务器加浏览器 OAuth，客户端只读你勾选的站点。", i: "ai", foot: "MCP · OAuth", code: {
    JSON: `{\n  "mcpServers": {\n    "evumi": {\n      "url": "https://evumi.bunship.site/api/mcp"\n    }\n  }\n}\n\n// 然后问："上周哪些来源带来的注册最多？"` } },
  { t: "部署自己的实例", d: "Docker 一键起，DuckDB 存分析数据，R2 存备份。", i: "ship", foot: "docker compose", code: {
    Shell: `git clone https://github.com/evumi/evumi && cd evumi\ncp .env.example .env   # 配置密钥、APP_URL 与可选 R2 / 邮件\ndocker compose --profile local-redis up -d\n\n# Evumi 已启动：http://localhost:8787` } },
]);
const apilist = document.getElementById("apilist"), langs = document.getElementById("langs"), pre = document.getElementById("codepre"), foot = document.getElementById("codefoot");
apilist.innerHTML = API.map((a, i) => `<button class="api-item" role="tab" aria-selected="false" data-i="${i}"><span class="api-ico">${ICON[a.i]}</span><div><b>${a.t}</b><span>${a.d}</span></div><svg class="ring" viewBox="0 0 18 18"><circle class="bg" cx="9" cy="9" r="7"/><circle class="fg" cx="9" cy="9" r="7"/></svg></button>`).join("");
const items = [...apilist.children];
let ai = 0, li = 0, apiTimer, ringAnim;
const DUR = 7000;
const explorer = apilist.parentElement;
const apiActivity = activity(explorer, active => { if (active) ringAnim?.play(); else ringAnim?.pause(); });
const apiTabs = tabGroup(apilist, langs.parentElement, 'report-api', selectApi, 'vertical');
const languageTabs = tabGroup(langs, pre, 'report-language', i => { li = i; renderCode(); });
cleanups.push(() => ringAnim?.cancel());
const codeLines = (code) => hl(code).split("\n").map((l, i) => `<span class="ln" style="animation-delay:${reduce ? 0 : i * 35}ms">${l || " "}</span>`).join("");
reserve(pre, () => API.flatMap(api => Object.values(api.code)).map(code => probe => { probe.innerHTML = codeLines(code); }));
// Only one description is open; reserve the list height of the longest one.
reserve(apilist, () => API.map((_, i) => probe => [...probe.children].forEach((item, k) => item.setAttribute('aria-selected', String(k === i)))), true);
function renderCode() {
  const entries = Object.entries(API[ai].code); li = Math.min(li, entries.length - 1);
  langs.innerHTML = entries.map(([k], i) => `<button class="lang" role="tab" aria-selected="${i === li}" data-l="${i}">${k}</button>`).join("");
  languageTabs(li);
  pre.innerHTML = codeLines(entries[li][1]);
  foot.textContent = API[ai].foot;
}
function scheduleApi() {
  apiTimer = apiActivity.after(() => {
    if (explorer.contains(window.document.activeElement)) { scheduleApi(); return; }
    selectApi((ai + 1) % API.length);
  }, DUR);
}
function selectApi(i) {
  ai = i; li = 0;
  apiTabs(i); renderCode();
  ringAnim?.cancel(); apiActivity.cancel(apiTimer);
  if (reduce) return;
  const fg = items[i].querySelector('.fg');
  ringAnim = fg.animate([{ strokeDashoffset: 44 }, { strokeDashoffset: 0 }], { duration: DUR, easing: 'linear', fill: 'forwards' });
  if (!apiActivity.active) ringAnim.pause();
  scheduleApi();
}
let copyRevision = 0, copyTimer;
listen(document.getElementById('copy'), 'click', async event => {
  const btn = event.currentTarget, text = Object.values(API[ai].code)[li], revision = ++copyRevision;
  clearTimeout(copyTimer);
  try {
    await navigator.clipboard.writeText(text);
    if (disposed || revision !== copyRevision) return;
    btn.textContent = translate('已复制');
  } catch {
    if (disposed || revision !== copyRevision) return;
    const range = document.createRange(); range.selectNodeContents(pre);
    const selection = window.getSelection();
    if (selection) { selection.removeAllRanges(); selection.addRange(range); btn.textContent = translate('已选中'); }
  }
  copyTimer = setTimeout(() => { btn.textContent = translate('复制'); }, 1600);
});
selectApi(0);
})();

  return () => {
    if (disposed) return;
    disposed = true; listeners.abort();
    cleanups.forEach(fn => fn()); cleanups.length = 0;
    timeouts.forEach(id => window.clearTimeout(id)); timeouts.clear();
    frames.forEach(id => window.cancelAnimationFrame(id)); frames.clear();
    root.getAnimations({ subtree: true }).forEach(animation => animation.cancel());
  };
}
