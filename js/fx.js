/**
 * MONEYPULATOR — HUD FX
 * Canvas particle field + scanlines + boot sequence. Pure anime.js where it helps.
 */
'use strict';
window.MP = window.MP || {};

MP.FX = (() => {
  let raf = null;

  // ---------- particle constellation (canvas, self-contained) ----------
  function particles(canvas) {
    const ctx = canvas.getContext('2d');
    let w, h, pts = [], mouse = { x: -999, y: -999 };
    const DPR = Math.min(window.devicePixelRatio || 1, 2);
    function resize() {
      w = canvas.clientWidth; h = canvas.clientHeight;
      canvas.width = w * DPR; canvas.height = h * DPR;
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      const n = Math.min(90, Math.floor(w * h / 16000));
      pts = Array.from({ length: n }, () => ({
        x: Math.random() * w, y: Math.random() * h,
        vx: (Math.random() - 0.5) * 0.22, vy: (Math.random() - 0.5) * 0.22,
        r: 0.6 + Math.random() * 1.3,
      }));
    }
    resize();
    window.addEventListener('resize', resize);
    canvas.addEventListener('mousemove', e => {
      const r = canvas.getBoundingClientRect();
      mouse.x = e.clientX - r.left; mouse.y = e.clientY - r.top;
    });
    canvas.addEventListener('mouseleave', () => { mouse.x = mouse.y = -999; });

    function frame() {
      ctx.clearRect(0, 0, w, h);
      for (const p of pts) {
        p.x += p.vx; p.y += p.vy;
        if (p.x < 0 || p.x > w) p.vx *= -1;
        if (p.y < 0 || p.y > h) p.vy *= -1;
      }
      // links
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const a = pts[i], b = pts[j];
          const dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
          if (d2 < 130 * 130) {
            const alpha = (1 - Math.sqrt(d2) / 130) * 0.22;
            ctx.strokeStyle = `rgba(0,229,255,${alpha})`;
            ctx.lineWidth = 0.6;
            ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
          }
        }
      }
      // dots + mouse halo
      for (const p of pts) {
        ctx.fillStyle = 'rgba(120,240,255,0.75)';
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 6.283); ctx.fill();
        const dx = p.x - mouse.x, dy = p.y - mouse.y, d = Math.hypot(dx, dy);
        if (d < 140) {
          const alpha = (1 - d / 140) * 0.5;
          ctx.strokeStyle = `rgba(0,255,200,${alpha})`;
          ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(mouse.x, mouse.y); ctx.stroke();
        }
      }
      raf = requestAnimationFrame(frame);
    }
    frame();
    return () => cancelAnimationFrame(raf);
  }

  // ---------- price ticker tape (CSS animated marquee) ----------
  function ticker(el, getQuotes) {
    const build = () => {
      const q = getQuotes();
      el.innerHTML = q.map(x =>
        `<span class="tk"><b>${x.sym}</b> ${x.px.toFixed(2)} <i class="${x.chg >= 0 ? 'up' : 'down'}">${x.chg >= 0 ? '▲' : '▼'} ${Math.abs(x.chg * 100).toFixed(2)}%</i></span>`
      ).join('');
    };
    build();
    return { refresh: build };
  }

  // ---------- boot sequence ----------
  function boot(lines, el, done) {
    const seq = [];
    lines.forEach((ln, i) => {
      seq.push({
        targets: el,
        duration: 1,
        complete: () => {
          const d = document.createElement('div');
          d.className = 'boot-line';
          d.innerHTML = `<span class="ok">[ OK ]</span> ${ln}`;
          el.appendChild(d);
          el.scrollTop = el.scrollHeight;
        },
        delay: i * 90,
      });
    });
    anime(seq);
    if (done) setTimeout(done, lines.length * 90 + 260);
  }

  // ---------- number ticker ----------
  function tickNumber(el, to, { prefix = '', suffix = '', dur = 600 } = {}) {
    const obj = { v: parseFloat(el.dataset.v || 0) };
    anime({
      targets: obj, v: to, duration: dur, round: 1,
      easing: 'easeOutCubic',
      update: () => {
        el.textContent = prefix + obj.v.toLocaleString('en-US', { maximumFractionDigits: 2 }) + suffix;
        el.dataset.v = to;
      },
    });
  }

  return { particles, ticker, boot, tickNumber };
})();
