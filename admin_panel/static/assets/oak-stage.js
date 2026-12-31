/* ==========================================================================
   Open Agent Kit — 大肥鱼 Live2D v9 原画高精舞台与全局动效引擎 (oak-stage.js)
   100% 保留用户原版可爱蓝鲸女仆立绘（全身 + Q 版），零重绘、零破洞：
     1. 24×34 GPU WebGL 高密度连续三角网格（零接缝）：
        - 头部 2.5D Yaw/Pitch/Roll + 远端脸颊透视压缩 + 前额刘海视差
        - 高斯柔体双鲸耳鳍独立扑棱（耳根无缝融合，绝不露洞）
        - 多谐波行波飘逸长发（带相位滞后与惯性余震）
        - 裙摆微风起伏 + 舞步外张裙浪 + 呼吸胸腔起伏
     2. 原画独立拆层关节：
        - 独立鲸尾图层（弧线甩动 + 尾尖滞后）
        - 独立右手与蕾丝袖口图层（招手 / 指挥节拍）
        - 独立呆毛图层（欠阻尼弹簧晃动）
        - 16 格斜角对齐表情图集 + 独立虹膜 + 滞后双星光高光 + 自然双眨眼
     3. 全屏交互海洋光斑/气泡/波纹画布 + 卡片鼠标光晕追踪 + 终端质感 + 心情状态指示
     4. 11 套 2.3s–3.0s 多阶段动作编排 + 悬停反馈 + 闲置自主表演 + WebGL 蓝调点阵模式
   零外部依赖 · 严格 CSP 安全 · 尊重 prefers-reduced-motion
   ========================================================================== */
(() => {
  'use strict';

  const { PI, sin, cos, min, max, abs, hypot } = Math;
  const MODE_KEY = 'oak-stage-mode-v11';
  const SPAM_WINDOW = 1650;
  const SPAM_COUNT = 4;

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const ease = (x) => {
    const t = clamp(x, 0, 1);
    return t * t * (3 - 2 * t);
  };
  const gauss2 = (u, v, cu, cv, su, sv) => {
    const du = (u - cu) / su;
    const dv = (v - cv) / sv;
    return Math.exp(-(du * du + dv * dv));
  };

  const CHAR_SPECS = {
    full: {
      id: 'full',
      bodySrc: '/assets/dafeiyu-full-body-v11.png?v=11',
      partsSrc: '/assets/dafeiyu-full-parts-v11.png?v=11',
      faceSrc: '/assets/dafeiyu-full-face-v6.png?v=11',
      w: 593,
      h: 1063,
      faceX: 218,
      faceY: 108,
      faceW: 138,
      faceH: 96,
      eyes: [
        { cx: 37.0, cy: 38.5, rx: 14.6, ry: 12.3, maxX: 6.6, maxY: 4.5, glintX: -3.2, glintY: -3.4, glintR: 2.6, tilt: -11.0 },
        { cx: 94.5, cy: 26.0, rx: 15.1, ry: 12.7, maxX: 6.6, maxY: 4.5, glintX: -3.2, glintY: -3.4, glintR: 2.7, tilt: -11.0 }
      ],
      parts: {
        ahoge: { sx: 4, sy: 4, sw: 81, sh: 67, dx: 185, dy: 6, px: 248, py: 44 }
      },
      rig: {
        neckY: 0.215,
        headBotY: 0.228,
        earLU: 0.30, earLV: 0.165, earLSu: 0.085, earLSv: 0.045,
        earRU: 0.69, earRV: 0.130, earRSu: 0.095, earRSv: 0.045,
        hairY0: 0.13,
        hairY1: 0.58,
        skirtY0: 0.44,
        skirtY1: 0.88,
        handPivot: { px: 0.728, py: 0.285 },
        tailPivot: { px: 0.768, py: 0.665, dirX: 0.08, dirY: -0.14 },
        tailMesh: true,
        chibiTail: false,
        anchorY: 0.968
      },
      eyeNormY: 0.135
    },
    chibi: {
      id: 'chibi',
      bodySrc: '/assets/dafeiyu-chibi-body-v8.png?v=11',
      partsSrc: '/assets/dafeiyu-chibi-parts-v8.png?v=11',
      faceSrc: '/assets/dafeiyu-chibi-face-v6.png?v=11',
      w: 633,
      h: 658,
      faceX: 144,
      faceY: 248,
      faceW: 280,
      faceH: 150,
      eyes: [
        { cx: 67.0,  cy: 72.0, rx: 34.1, ry: 28.6, maxX: 11.8, maxY: 7.6, glintX: -11.5, glintY: -10.5, glintR: 7.0, tilt: -3.5 },
        { cx: 191.0, cy: 66.5, rx: 34.1, ry: 28.6, maxX: 11.8, maxY: 7.6, glintX: -11.5, glintY: -10.5, glintR: 7.0, tilt: -3.5 }
      ],
      parts: {
        ahoge: { sx: 4, sy: 4, sw: 132, sh: 64, dx: 131, dy: 6, px: 242, py: 52 }
      },
      rig: {
        neckY: 0.60,
        headBotY: 0.615,
        earLU: 0.10, earLV: 0.47, earLSu: 0.095, earLSv: 0.08,
        earRU: 0.82, earRV: 0.42, earRSu: 0.105, earRSv: 0.08,
        hairY0: 0.42,
        hairY1: 0.88,
        skirtY0: 0.70,
        skirtY1: 0.94,
        tailMesh: true,
        chibiTail: true,
        tailX0: 0.67,
        tailY0: 0.64,
        tailY1: 0.95,
        anchorY: 0.97
      },
      eyeNormY: 0.48
    }
  };

  const EXPR_CELL = {
    neutral:   [0, 0], blink:     [1, 0], happy:     [2, 0], laugh:     [3, 0],
    wink:      [0, 1], shy:       [1, 1], pout:      [2, 1], wide:      [3, 1],
    grumpy:    [0, 2], sclera:    [1, 2], irises:    [2, 2], tehepero:  [3, 2],
    starry:    [0, 3], heart_eye: [1, 3], dizzy:     [2, 3], sleepy:    [3, 3]
  };

  const FULL_CELL_EXPRS = new Set([
    'happy', 'laugh', 'shy', 'grumpy', 'wink',
    'tehepero', 'starry', 'heart_eye', 'dizzy', 'sleepy'
  ]);

  const CLIPS = {
    wave:   { label: '招手', mood: '热情招手', dur: 2.50, emote: 'spark',   msg: '嗨，等你好久啦！今天也要稳稳调度哦～' },
    pat:    { label: '摸头', mood: '乖巧蹭蹭', dur: 2.75, emote: 'heart',   msg: '呼呼…轻轻摸头好舒服呀，再蹭一下嘛～' },
    dance:  { label: '跳舞', mood: '轻快舞步', dur: 2.95, emote: 'note',    msg: '提裙转个圈！一、二，跟着节拍摇起来～' },
    tease:  { label: '吐舌', mood: '俏皮 Wink', dur: 2.45, emote: 'spark',  msg: '略略略～Wink 加小吐舌，被我萌到了吗？' },
    star:   { label: '星星', mood: '满眼星光', dur: 2.55, emote: 'star',    msg: '哇啊！亮晶晶的星星眼模式开启！' },
    love:   { label: '贴贴', mood: '心动贴贴', dur: 2.70, emote: 'heart',   msg: '心动值满格！给你一颗小心心～' },
    sleepy: { label: '犯困', mood: '小憩打盹', dur: 3.10, emote: 'zzz',     msg: '呼哈…就眯一小会儿，马上继续值班…' },
    cheek:  { label: '鼓腮', mood: '鼓腮抗议', dur: 2.35, emote: 'puff',    msg: '唔…不准捏脸啦，要鼓成河豚咯！' },
    ahoge:  { label: '呆毛', mood: '雷达弹跳', dur: 2.40, emote: 'exclaim', msg: '呀！呆毛雷达被你戳歪转圈圈啦！' },
    dizzy:  { label: '晕乎', mood: '蚊香转圈', dur: 2.75, emote: 'orbit',   msg: '呜哇哇…转得头好晕变成蚊香眼啦 @_@' },
    cross:  { label: '抗议', mood: '429 限流', dur: 2.55, emote: 'anger',   msg: '再戳就要触发 429 限流啦，暂停一下！' }
  };

  const ZONE_ACTIONS = {
    ahoge:  ['ahoge', 'dizzy'],
    ribbon: ['tease', 'star'],
    pat:    ['pat', 'love'],
    cheek:  ['cheek', 'tease'],
    hand:   ['wave', 'star', 'tease'],
    tail:   ['dance', 'wave'],
    body:   ['wave', 'dance', 'love', 'star', 'tease', 'sleepy']
  };

  const ALIASES = {
    ear: 'ribbon', fin: 'ribbon', curl: 'ahoge', head: 'pat',
    face: 'cheek', skirt: 'dance', pose: 'tease', splash: 'dance',
    spam: 'cross', stretch: 'wave', look: 'star'
  };

  const ACTION_BUTTONS = ['wave', 'pat', 'dance', 'tease', 'star', 'sleepy'];
  const HOVER_MOOD = {
    ahoge: '呆毛轻颤', ribbon: '耳鳍扑棱', pat: '期待摸头',
    cheek: '脸颊微热', hand: '轻摆小手', tail: '尾巴摇晃'
  };

  const motionMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  const pointer = { x: 0, y: 0, inside: false, time: -100, vx: 0, vy: 0 };
  const assets = {
    full:  { body: null, parts: null, face: null, ready: false, loading: false, cbs: [] },
    chibi: { body: null, parts: null, face: null, ready: false, loading: false, cbs: [] }
  };
  const actors = [];
  let ambient = null;
  let mode = 'art';
  try { if (window.localStorage.getItem(MODE_KEY) === 'pixel') mode = 'pixel'; } catch {}
  let rafId = 0;
  let prevTs = 0;
  let clock = 0;

  function add(parent, tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (typeof text === 'string') el.textContent = text;
    if (tag === 'button') el.type = 'button';
    parent.append(el);
    return el;
  }

  function loadCharAssets(charKey, cb) {
    const entry = assets[charKey];
    const spec = CHAR_SPECS[charKey];
    if (!entry || !spec) return;
    if (entry.ready) { if (cb) cb(entry); return; }
    if (cb) entry.cbs.push(cb);
    if (entry.loading) return;
    entry.loading = true;
    let left = 3;
    const finish = () => {
      left -= 1;
      if (left <= 0) {
        entry.ready = Boolean(entry.body);
        const list = entry.cbs.splice(0);
        for (const fn of list) fn(entry);
        wake();
      }
    };
    const loadOne = (src, field) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => { entry[field] = img; finish(); };
      img.onerror = () => { finish(); };
      img.src = src;
    };
    loadOne(spec.bodySrc, 'body');
    loadOne(spec.partsSrc, 'parts');
    loadOne(spec.faceSrc, 'face');
  }

  /* --------------------------------------------------------------------------
     1. 全屏动态海洋光斑 + 气泡星屑 + 鼠标波纹画布（冰蓝/海蓝协调配色）
     -------------------------------------------------------------------------- */
  function createAmbientBackdrop() {
    const canvas = add(document.body, 'canvas', 'oak-ambient-canvas');
    canvas.setAttribute('aria-hidden', 'true');
    if (document.body.firstChild) document.body.insertBefore(canvas, document.body.firstChild);
    const ctx = canvas.getContext('2d');
    let w = 1, h = 1, dpr = 1;
    const ripples = [];
    const motes = Array.from({ length: 34 }, (_, i) => ({
      x: Math.random(),
      y: Math.random(),
      r: i % 5 === 0 ? 4 + Math.random() * 5.5 : 1.4 + Math.random() * 2.8,
      vy: 0.009 + Math.random() * 0.018,
      swayAmp: 0.006 + Math.random() * 0.016,
      swaySpd: 0.45 + Math.random() * 0.9,
      phase: Math.random() * PI * 2,
      kind: i % 5 === 0 ? 'bubble' : (i % 3 === 0 ? 'star' : 'dot'),
      alpha: 0.18 + Math.random() * 0.34,
      ox: 0, oy: 0
    }));

    function resize() {
      const nw = max(1, window.innerWidth || 1280);
      const nh = max(1, window.innerHeight || 720);
      const nd = min(window.devicePixelRatio || 1, 2);
      if (w === nw && h === nh && dpr === nd) return;
      w = nw; h = nh; dpr = nd;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    function pushRipple(x, y, accent = false) {
      ripples.push({ x, y, age: 0, maxAge: 1.15, accent });
      if (ripples.length > 6) ripples.shift();
    }

    function render(dt, t, still) {
      if (!ctx) return;
      resize();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

    // Soft drifting underwater caustic light ribbons + dual aurora sweep
      const drift = still ? 0 : t;
      const g1x = w * (0.78 + sin(drift * 0.22) * 0.08);
      const g1y = h * (0.24 + cos(drift * 0.18) * 0.06);
      const grad1 = ctx.createRadialGradient(g1x, g1y, 12, g1x, g1y, max(w, h) * 0.44);
      grad1.addColorStop(0, 'rgba(116, 174, 255, 0.24)');
      grad1.addColorStop(0.55, 'rgba(176, 214, 255, 0.09)');
      grad1.addColorStop(1, 'rgba(240, 246, 255, 0)');
      ctx.fillStyle = grad1;
      ctx.fillRect(0, 0, w, h);

      const g2x = w * (0.20 + cos(drift * 0.17) * 0.07);
      const g2y = h * (0.72 + sin(drift * 0.21) * 0.05);
      const grad2 = ctx.createRadialGradient(g2x, g2y, 10, g2x, g2y, max(w, h) * 0.36);
      grad2.addColorStop(0, 'rgba(140, 200, 255, 0.16)');
      grad2.addColorStop(1, 'rgba(240, 246, 255, 0)');
      ctx.fillStyle = grad2;
      ctx.fillRect(0, 0, w, h);

      // Gentle layered translucent ocean ribbon waves along the bottom edge
      for (let layer = 0; layer < 2; layer++) {
        ctx.beginPath();
        const baseY = h * (layer === 0 ? 0.90 : 0.935);
        ctx.moveTo(0, h);
        for (let x = 0; x <= w; x += 28) {
          const y = baseY
            + sin(x * 0.0065 + drift * (0.68 + layer * 0.25) + layer * 1.9) * (layer === 0 ? 18 : 13)
            + cos(x * 0.013 - drift * 0.52) * 6;
          ctx.lineTo(x, y);
        }
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fillStyle = layer === 0 ? 'rgba(92, 146, 240, 0.055)' : 'rgba(62, 112, 224, 0.045)';
        ctx.fill();
      }

      // Subtle flowing top harmonic dot-matrix wave bars
      const cols = Math.min(54, Math.max(20, Math.floor(w / 26)));
      const gap = w / cols;
      for (let i = 0; i < cols; i++) {
        const bx = (i + 0.5) * gap;
        const pDist = pointer.inside ? abs(bx - pointer.x) / 190 : 9;
        const pBoost = pDist < 1 ? (1 - pDist) * 0.52 : 0;
        const wave = 0.5 + 0.5 * sin(i * 0.34 - drift * 1.25 + sin(i * 0.13 + drift * 0.55) * 1.4);
        const bh = 6 + wave * 20 + pBoost * 24;
        ctx.fillStyle = `rgba(68, 118, 224, ${(0.06 + wave * 0.10 + pBoost * 0.18).toFixed(3)})`;
        ctx.beginPath();
        ctx.roundRect(bx - 1.8, 4, 3.6, bh, 2);
        ctx.fill();
      }

      // Subtle geometric constellation lines connecting nearby star motes
      if (!still) {
        ctx.lineWidth = 0.8;
        for (let i = 0; i < motes.length; i++) {
          const a = motes[i];
          const ax = (a.x + sin(drift * a.swaySpd + a.phase) * a.swayAmp) * w + a.ox;
          const ay = a.y * h + a.oy;
          for (let j = i + 1; j < motes.length; j++) {
            const b = motes[j];
            const bx = (b.x + sin(drift * b.swaySpd + b.phase) * b.swayAmp) * w + b.ox;
            const by = b.y * h + b.oy;
            const d = hypot(ax - bx, ay - by);
            if (d < 135) {
              ctx.strokeStyle = `rgba(82, 128, 232, ${((1 - d / 135) * 0.085).toFixed(3)})`;
              ctx.beginPath();
              ctx.moveTo(ax, ay);
              ctx.lineTo(bx, by);
              ctx.stroke();
            }
          }
        }
      }

      // Drifting bubbles & tiny starlight motes with subtle pointer repulsion
      for (const m of motes) {
        if (!still) {
          m.y -= m.vy * dt;
          if (m.y < -0.05) { m.y = 1.05; m.x = Math.random(); }
        }
        const bx = (m.x + sin(drift * m.swaySpd + m.phase) * m.swayAmp) * w;
        const by = m.y * h;
        let tx = 0, ty = 0;
        if (pointer.inside && !still) {
          const dx = bx - pointer.x;
          const dy = by - pointer.y;
          const dist = hypot(dx, dy);
          if (dist < 140 && dist > 1) {
            const force = (1 - dist / 140) * 26;
            tx = (dx / dist) * force;
            ty = (dy / dist) * force;
          }
        }
        m.ox = lerp(m.ox, tx, min(1, dt * 5));
        m.oy = lerp(m.oy, ty, min(1, dt * 5));
        const px = bx + m.ox;
        const py = by + m.oy;

        if (m.kind === 'bubble') {
          ctx.beginPath();
          ctx.arc(px, py, m.r, 0, PI * 2);
          ctx.fillStyle = `rgba(255, 255, 255, ${(m.alpha * 0.72).toFixed(3)})`;
          ctx.fill();
          ctx.lineWidth = 1.1;
          ctx.strokeStyle = `rgba(104, 152, 240, ${(m.alpha * 0.85).toFixed(3)})`;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(px - m.r * 0.34, py - m.r * 0.34, m.r * 0.25, 0, PI * 2);
          ctx.fillStyle = 'rgba(255,255,255,0.92)';
          ctx.fill();
        } else if (m.kind === 'star') {
          const tw = still ? 1 : (0.55 + 0.45 * sin(drift * 2.6 + m.phase));
          const sr = m.r * (0.85 + 0.3 * tw);
          ctx.save();
          ctx.translate(px, py);
          ctx.fillStyle = `rgba(88, 134, 232, ${(m.alpha * tw * 0.9).toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(0, -sr * 1.4); ctx.quadraticCurveTo(0, 0, sr * 1.4, 0);
          ctx.quadraticCurveTo(0, 0, 0, sr * 1.4); ctx.quadraticCurveTo(0, 0, -sr * 1.4, 0);
          ctx.quadraticCurveTo(0, 0, 0, -sr * 1.4);
          ctx.fill();
          ctx.restore();
        } else {
          ctx.beginPath();
          ctx.arc(px, py, m.r, 0, PI * 2);
          ctx.fillStyle = `rgba(112, 162, 246, ${(m.alpha * 0.65).toFixed(3)})`;
          ctx.fill();
        }
      }

      // Click water ripples
      for (let i = ripples.length - 1; i >= 0; i--) {
        const rp = ripples[i];
        rp.age += dt;
        if (rp.age >= rp.maxAge) { ripples.splice(i, 1); continue; }
        const u = rp.age / rp.maxAge;
        const rad = 16 + ease(u) * (rp.accent ? 155 : 110);
        const alpha = (1 - u) * (1 - u) * 0.45;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rad, 0, PI * 2);
        ctx.lineWidth = 2.0 * (1 - u * 0.6);
        ctx.strokeStyle = rp.accent
          ? `rgba(244, 114, 150, ${alpha.toFixed(3)})`
          : `rgba(71, 118, 218, ${alpha.toFixed(3)})`;
        ctx.stroke();
      }
    }

    resize();
    return { resize, pushRipple, render, hasRipples: () => ripples.length > 0 };
  }

  /* --------------------------------------------------------------------------
     2. Live2D v9 多阶段物理编排器（真实前摇-主弧-回弹-收势曲线 + 惯性余震）
     -------------------------------------------------------------------------- */
  function createChoreography() {
    const keys = [
      'angleX', 'angleY', 'bodyAngleX', 'eyeX', 'eyeY', 'catchX', 'catchY',
      'breath', 'ahoge', 'hairSway', 'earL', 'earR', 'tail', 'skirt',
      'hand', 'hopY', 'squashX', 'squashY', 'shakeX', 'blink', 'tilt3D'
    ];
    const p = {}, v = {};
    for (const k of keys) { p[k] = 0; v[k] = 0; }
    p.squashX = p.squashY = 1;
    p.breath = 0.5;
    p.expr = 'neutral';
    p.exprAlpha = 0;
    p.emote = 'none';
    p.particles = [];

    let zone = '';
    let age = 99;
    let duration = 2.5;
    let idle = 0;
    let blinkAge = -1;
    let blinkWait = 1.6 + Math.random() * 2.4;
    let doubleBlink = false;
    let twitchAge = 9;
    let twitchWait = 2.0 + Math.random() * 3.0;
    let autoShowWait = 5.4 + Math.random() * 3.8;
    let emitAccum = 0;
    let side = 1;

    function spring(k, target, w, z, dt) {
      const y = p[k] - target;
      const vel = v[k];
      const d = w * Math.sqrt(max(0.01, 1 - z * z));
      const decay = Math.exp(-z * w * dt);
      const c = cos(d * dt);
      const s = sin(d * dt);
      p[k] = target + decay * (y * c + ((vel + z * w * y) * s) / d);
      v[k] = decay * (vel * c - (z * w * vel + w * w * y) * s / d);
    }

    function spawnBurst(kind, count, spread) {
      for (let i = 0; i < count; i++) {
        const ang = -PI * 0.5 + (Math.random() - 0.5) * (spread || 2.1);
        const spd = 0.45 + Math.random() * 0.90;
        p.particles.push({
          kind,
          x: (Math.random() - 0.5) * 1.15,
          y: -0.15 + (Math.random() - 0.5) * 0.5,
          vx: cos(ang) * spd * 0.85,
          vy: sin(ang) * spd - 0.35,
          life: 0,
          maxLife: 1.0 + Math.random() * 0.8,
          scale: 0.68 + Math.random() * 0.62,
          rot: (Math.random() - 0.5) * 0.7,
          spin: (Math.random() - 0.5) * 2.4
        });
      }
      if (p.particles.length > 28) p.particles.splice(0, p.particles.length - 28);
    }

    function trigger(name, dir = 1) {
      const mapped = ALIASES[name] || name;
      zone = CLIPS[mapped] ? mapped : 'wave';
      side = dir < 0 ? -1 : 1;
      age = 0;
      emitAccum = 0;
      duration = CLIPS[zone].dur;
      const em = CLIPS[zone].emote;
      if (em === 'heart') spawnBurst('heart', 6, 2.3);
      else if (em === 'star') spawnBurst('star', 7, 2.7);
      else if (em === 'note') spawnBurst('note', 5, 2.4);
      else if (em === 'spark') spawnBurst('spark', 6, 2.5);
      else if (em === 'zzz') spawnBurst('zzz', 3, 0.8);
      else if (em === 'orbit') spawnBurst('orbit', 4, 3.0);
      else if (em === 'anger') spawnBurst('anger', 3, 1.6);
      else if (em === 'exclaim') spawnBurst('exclaim', 2, 1.0);
      else if (em === 'puff') spawnBurst('puff', 4, 2.2);
    }

    function forceExpr(exprName, dur) {
      zone = 'forced';
      age = 0;
      duration = dur || 2.5;
      p.expr = EXPR_CELL[exprName] ? exprName : 'neutral';
      p.emote = 'none';
      p.exprAlpha = 1;
    }

    function step(dt, t, ptrGX, ptrGY, ptrActive, hoverZone, reduced) {
      dt = clamp(dt, 0, 0.05);
      age += dt;
      idle = ptrActive ? 0 : idle + dt;

      for (let i = p.particles.length - 1; i >= 0; i--) {
        const pt = p.particles[i];
        pt.life += dt;
        if (pt.life >= pt.maxLife) { p.particles.splice(i, 1); continue; }
        pt.x += pt.vx * dt;
        pt.y += pt.vy * dt;
        if (pt.kind === 'heart' || pt.kind === 'note' || pt.kind === 'zzz') {
          pt.x += sin(pt.life * 6 + i) * 0.16 * dt;
          pt.vy -= 0.06 * dt;
        } else if (pt.kind === 'orbit') {
          pt.x = cos(pt.life * 4.8 + i * 1.57) * 0.90;
          pt.y = sin(pt.life * 4.8 + i * 1.57) * 0.24 - 0.56;
        } else {
          pt.vy += 0.34 * dt;
        }
        pt.rot += pt.spin * dt;
      }

      const q = {};
      for (const k of keys) q[k] = 0;
      let u = age / duration;
      let active = u < 1;
      const motion = reduced ? 0.12 : 1;

      if (!active && !reduced && idle > 3.2) {
        autoShowWait -= dt;
        if (autoShowWait <= 0) {
          autoShowWait = 6.2 + Math.random() * 4.6;
          const picks = ['wave', 'tease', 'star', 'dance', 'sleepy', 'love'];
          trigger(picks[Math.floor(Math.random() * picks.length)], Math.random() < 0.5 ? -1 : 1);
          u = 0;
          active = true;
        }
      }

      let gx = ptrActive ? clamp(ptrGX, -1, 1) : 0;
      let gy = ptrActive ? clamp(ptrGY, -1, 1) : 0;
      if (!ptrActive && !reduced) {
        gx = idle > 1.8 ? 0.62 * sin(t * 0.68) + 0.18 * sin(t * 1.37) : 0;
        gy = idle > 1.8 ? 0.34 * sin(t * 0.53 + 1.0) : 0;
      }

      q.eyeX = gx;
      q.eyeY = gy;
      q.angleX = gx * 0.92;
      q.angleY = gy * 0.68;
      q.bodyAngleX = gx * 0.36;
      q.tilt3D = gx;
      q.breath = 0.5 + 0.28 * sin(t * 2.15);

      // Rich hover reactivity
      if (!active && !reduced && hoverZone) {
        if (hoverZone === 'ribbon') {
          q.earL += 0.72 + 0.55 * sin(t * 14);
          q.earR += 0.72 - 0.55 * sin(t * 14);
          q.ahoge += 0.45 * sin(t * 10);
        } else if (hoverZone === 'hand') {
          q.hand += 0.85 * sin(t * 11);
          q.tail += 0.45 * sin(t * 8);
        } else if (hoverZone === 'tail') {
          q.tail += 1.05 * sin(t * 10.5);
        } else if (hoverZone === 'ahoge') {
          q.ahoge += 0.95 * sin(t * 13);
        } else if (hoverZone === 'pat') {
          q.earL -= 0.55; q.earR -= 0.55;
          q.angleY += 0.26 * sin(t * 4.5);
        }
      }

      const phase = (s, a, r, e) => ease((u - s) / (a - s)) * (1 - ease((u - r) / (e - r)));
      let expr = 'neutral';
      let emote = 'none';

      if (active && zone !== 'forced') {
        const a = phase(0, 0.08, 0.18, 0.32);
        const b = phase(0.14, 0.26, 0.72, 0.88);
        const c = phase(0.70, 0.80, 0.91, 1);
        const sway = sin(age * 8.4);
        emitAccum += dt;

        if (zone === 'wave') {
          q.hand = 1.15 * (a + b) * sin(age * 17.5);
          q.angleX += 0.52 * (a + b * 0.4);
          q.bodyAngleX -= 0.26 * a;
          q.hopY = -0.058 * a;
          q.tail += 1.0 * (a + b) * sin(age * 16.5);
          q.earL += 0.75 * b * sin(age * 11);
          q.earR += 0.75 * b * sin(age * 11);
          expr = u < 0.32 ? 'happy' : u < 0.78 ? 'wink' : 'happy';
          emote = 'spark';
          if (emitAccum > 0.42 && !reduced) { emitAccum = 0; spawnBurst('spark', 1, 2.1); }
        } else if (zone === 'pat') {
          q.hopY = 0.036 * (a + b);
          q.angleY += 0.56 * (a + b);
          q.angleX += 0.64 * b * sin(age * 7.6);
          q.bodyAngleX += 0.32 * b * sin(age * 7.6);
          q.earL -= 0.92 * b * (0.55 + 0.45 * sin(age * 9.5));
          q.earR -= 0.92 * b * (0.55 - 0.45 * sin(age * 9.5));
          q.tail += 0.85 * b * sin(age * 15);
          q.hand += 0.38 * b * sin(age * 6.5);
          expr = u < 0.22 ? 'happy' : u < 0.68 ? 'shy' : 'heart_eye';
          emote = 'heart';
          if (emitAccum > 0.36 && !reduced) { emitAccum = 0; spawnBurst('heart', 1, 1.9); }
        } else if (zone === 'dance') {
          const beat = sin(age * 9.4);
          q.hopY = 0.044 * a - 0.072 * b * abs(beat) - 0.085 * c;
          q.bodyAngleX += 0.84 * b * beat;
          q.angleX -= 0.68 * b * beat;
          q.angleY += 0.36 * a - 0.28 * b * cos(age * 9.4);
          q.skirt += 1.2 * b * (0.65 + 0.45 * abs(beat));
          q.hairSway += -1.05 * b * beat;
          q.tail += 1.18 * (b + c) * sin(age * 20);
          q.hand += 1.1 * b * beat;
          q.earL += 0.85 * b * beat;
          q.earR -= 0.85 * b * beat;
          expr = u < 0.24 ? 'happy' : u < 0.70 ? 'laugh' : 'starry';
          emote = 'note';
          if (emitAccum > 0.34 && !reduced) { emitAccum = 0; spawnBurst('note', 1, 1.6); }
        } else if (zone === 'tease') {
          q.angleX += 0.88 * side * (a - 0.60 * b);
          q.angleY -= 0.26 * b;
          q.hopY = -0.092 * phase(0.28, 0.38, 0.48, 0.64) - 0.05 * phase(0.66, 0.74, 0.80, 0.92);
          q.earL += 1.05 * b * sin(age * 22);
          q.earR -= 1.05 * b * sin(age * 22);
          q.tail += 1.0 * (b + c) * sin(age * 26);
          q.hand += 0.95 * b * sin(age * 15);
          q.ahoge += 1.0 * b * sin(age * 18);
          expr = u < 0.28 ? 'wink' : u < 0.82 ? 'tehepero' : 'happy';
          emote = 'spark';
          if (emitAccum > 0.38 && !reduced) { emitAccum = 0; spawnBurst('spark', 1, 2.0); }
        } else if (zone === 'star') {
          q.hopY = -0.105 * phase(0.05, 0.16, 0.26, 0.42) - 0.06 * phase(0.45, 0.56, 0.66, 0.80);
          q.squashY += 0.13 * a;
          q.squashX -= 0.09 * a;
          q.angleY -= 0.40 * b;
          q.angleX += 0.42 * b * sin(age * 7.2);
          q.skirt += 1.05 * b;
          q.tail += 1.10 * b * sin(age * 24);
          q.hand += 0.92 * (a + b) * sin(age * 13);
          q.earL += 0.95 * b;
          q.earR += 0.95 * b;
          expr = u < 0.72 ? 'starry' : 'laugh';
          emote = 'star';
          if (emitAccum > 0.30 && !reduced) { emitAccum = 0; spawnBurst('star', 1, 2.6); }
        } else if (zone === 'love') {
          q.hopY = 0.026 * a - 0.050 * b * abs(sin(age * 5.2));
          q.angleX += 0.58 * (a + b * sin(age * 4.5));
          q.angleY += 0.34 * b;
          q.bodyAngleX += 0.42 * b * sin(age * 4.5);
          q.earL -= 0.72 * b * (0.5 + 0.5 * sin(age * 9));
          q.earR -= 0.72 * b * (0.5 - 0.5 * sin(age * 9));
          q.tail += 1.0 * b * sin(age * 16);
          q.hand += 0.62 * b * sin(age * 8);
          expr = u < 0.68 ? 'heart_eye' : 'shy';
          emote = 'heart';
          if (emitAccum > 0.32 && !reduced) { emitAccum = 0; spawnBurst('heart', 1, 1.8); }
        } else if (zone === 'sleepy') {
          const nod = sin(clamp(u / 0.72, 0, 1) * PI * 2);
          q.angleY += 0.95 * max(0, nod) * (1 - c);
          q.angleX += 0.38 * sway * 0.5 * (1 - c);
          q.earL -= 0.88 * (1 - c);
          q.earR -= 0.88 * (1 - c);
          q.breath = 0.5 + 0.48 * sin(age * 2.4);
          q.hand -= 0.42 * (1 - c);
          q.hopY = -0.075 * phase(0.76, 0.83, 0.89, 0.98);
          expr = u < 0.76 ? 'sleepy' : 'wide';
          emote = u < 0.76 ? 'zzz' : 'exclaim';
          if (emitAccum > 0.56 && u < 0.70 && !reduced) { emitAccum = 0; spawnBurst('zzz', 1, 0.5); }
        } else if (zone === 'cheek') {
          q.angleX -= 0.86 * side * a + 0.38 * b * sin(age * 11);
          q.bodyAngleX -= 0.40 * side * a;
          q.squashX += 0.14 * b;
          q.squashY -= 0.10 * b;
          q.earL -= 0.82 * (b + c);
          q.earR -= 0.62 * (b + c);
          expr = u < 0.16 ? 'wide' : u < 0.68 ? 'pout' : 'grumpy';
          emote = u < 0.16 ? 'exclaim' : 'puff';
        } else if (zone === 'ahoge') {
          q.hopY = -0.105 * a + 0.026 * b * sin(age * 22);
          q.ahoge = 1.3 * a - 1.2 * b * cos(age * 28);
          q.shakeX = 0.022 * b * sin(age * 58);
          q.angleY -= 0.50 * a;
          q.earL += 0.90 * a;
          q.earR += 0.90 * a;
          expr = u < 0.38 ? 'wide' : u < 0.76 ? 'dizzy' : 'happy';
          emote = u < 0.38 ? 'exclaim' : 'spark';
        } else if (zone === 'dizzy') {
          q.angleX += 1.0 * b * sin(age * 11.5);
          q.bodyAngleX += 0.78 * b * sin(age * 11.5 - 0.8);
          q.hairSway += -1.05 * b * sin(age * 11.5 - 1.2);
          q.hopY = 0.03 * b * abs(sin(age * 6));
          q.tail += 0.90 * b * sin(age * 12);
          expr = u < 0.84 ? 'dizzy' : 'blink';
          emote = 'orbit';
        } else {
          q.hopY = -0.11 * a + 0.025 * c;
          q.squashX += 0.15 * b;
          q.squashY -= 0.12 * b;
          q.shakeX = 0.025 * b * sin(age * 68);
          q.angleX += 0.68 * b * sin(age * 32);
          q.angleY += 0.34 * c;
          q.earL -= 0.90 * b;
          q.earR -= 0.90 * b;
          q.tail += 1.10 * b * sin(age * 36);
          expr = u < 0.14 ? 'wide' : u < 0.82 ? 'grumpy' : 'pout';
          emote = u < 0.14 ? 'exclaim' : 'anger';
          if (emitAccum > 0.36 && !reduced) { emitAccum = 0; spawnBurst('anger', 1, 1.4); }
        }
      } else if (active && zone === 'forced') {
        expr = p.expr;
        emote = p.emote;
        q.tail += 0.65 * sin(t * 14);
        q.hand += 0.50 * sin(t * 9);
      }

      twitchWait -= dt;
      twitchAge += dt;
      if (idle > 1.8 && twitchWait <= 0) {
        twitchAge = 0;
        twitchWait = 2.0 + Math.random() * 3.2;
      }
      const tw = twitchAge < 0.55 ? 0.72 * sin(twitchAge * 30) * Math.exp(-twitchAge * 6.0) : 0;
      q.earL += tw + 0.24 * q.angleX;
      q.earR += -tw * 0.40 - 0.24 * q.angleX;
      q.ahoge += 0.42 * q.angleX + 0.24 * sin(t * 2.3);
      q.hairSway += -0.46 * q.angleX + 0.30 * sin(t * 2.1);
      q.tail += 0.42 * sin(t * 2.1);
      q.hand += 0.22 * sin(t * 1.9);
      q.skirt += 0.22 * q.bodyAngleX + 0.14 * sin(t * 1.8);
      q.squashX -= q.hopY * 0.68;
      q.squashY += q.hopY * 0.68;

      for (const k of keys) {
        if (k === 'blink') continue;
        let w = 14, z = 0.58;
        if (k === 'catchX' || k === 'catchY') { q[k] = p[k === 'catchX' ? 'eyeX' : 'eyeY']; w = 6.2; z = 0.86; }
        else if (k === 'eyeX' || k === 'eyeY') { w = 18; z = 0.88; }
        else if (k === 'bodyAngleX' || k === 'tilt3D') { w = 3.0; z = 0.88; }
        else if (k === 'angleX' || k === 'angleY') { w = 6.4; z = 0.86; }
        else if (k === 'hairSway') { w = 8.5; z = 0.48; }
        else if (k === 'hand' || k === 'tail') { w = 10.5; z = 0.62; }
        else if (k === 'ahoge') { w = 16; z = 0.46; }
        if (k !== 'eyeX' && k !== 'eyeY' && k !== 'catchX' && k !== 'catchY') q[k] *= motion;
        if (k === 'squashX' || k === 'squashY') q[k] += 1;
        spring(k, q[k], w, z, dt);
        p[k] = clamp(
          p[k],
          k === 'hopY' ? -0.10 : (k === 'squashX' || k === 'squashY') ? 0.88 : -1.05,
          k === 'hopY' ? 0.04 : (k === 'squashX' || k === 'squashY') ? 1.12 : 1.05
        );
      }

      if (blinkAge >= 0) {
        blinkAge += dt;
        if (blinkAge >= 0.15) {
          blinkAge = -1;
          blinkWait = doubleBlink ? 0.11 : 2.1 + Math.random() * 3.2;
          doubleBlink = false;
        }
      } else {
        blinkWait -= dt;
        if (blinkWait <= 0) {
          blinkAge = 0;
          doubleBlink = Math.random() < 0.25;
        }
      }
      p.blink = reduced ? 0 : (blinkAge < 0 ? 0 : sin(PI * clamp(blinkAge / 0.15, 0, 1)));
      if (zone !== 'forced') { p.expr = expr; p.emote = emote; }
      else if (!active) { p.expr = 'neutral'; p.emote = 'none'; }
      p.exprAlpha = active ? (zone === 'forced' ? 1 : phase(0, 0.07, 0.88, 1)) : 0;
      return active ? zone : '';
    }

    return { trigger, forceExpr, step, getParams: () => p };
  }

  /* --------------------------------------------------------------------------
     3. 24×34 GPU WebGL 连续三角网格柔体变形器（无缝高斯耳鳍 + 飘逸行波发丝）
     -------------------------------------------------------------------------- */
  const MESH_VERT = `attribute vec2 aPos; attribute vec2 aUv; varying vec2 vUv;
void main(){ vUv = aUv; gl_Position = vec4(aPos * 2.0 - 1.0, 0.0, 1.0); gl_Position.y = -gl_Position.y; }`;
  const MESH_FRAG = `precision mediump float; varying vec2 vUv; uniform sampler2D uTex;
void main(){ gl_FragColor = texture2D(uTex, vUv); }`;

  function createMeshWarper(cols, rows, w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    let gl = null;
    try {
      gl = canvas.getContext('webgl', {
        alpha: true, antialias: true, depth: false, stencil: false,
        premultipliedAlpha: true, preserveDrawingBuffer: true
      });
    } catch { gl = null; }

    const vc = (cols + 1) * (rows + 1);
    const posData = new Float32Array(vc * 2);
    const uvData = new Float32Array(vc * 2);
    const idxData = new Uint16Array(cols * rows * 6);
    let ptr = 0, iPtr = 0;
    for (let r = 0; r <= rows; r++) {
      for (let c = 0; c <= cols; c++) {
        uvData[ptr] = posData[ptr] = c / cols;
        uvData[ptr + 1] = posData[ptr + 1] = r / rows;
        ptr += 2;
      }
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i0 = r * (cols + 1) + c, i1 = i0 + 1, i2 = i0 + cols + 1, i3 = i2 + 1;
        idxData[iPtr++] = i0; idxData[iPtr++] = i1; idxData[iPtr++] = i2;
        idxData[iPtr++] = i1; idxData[iPtr++] = i3; idxData[iPtr++] = i2;
      }
    }

    function deform(p, rz, t) {
      let k = 0;
      for (let row = 0; row <= rows; row++) {
        const v = row / rows;
        for (let col = 0; col <= cols; col++) {
          const u = col / cols;
          let dx = 0, dy = 0;

          // Smooth 2.5D head turn with subtle perspective narrowing & tilt
          const headW = 1 - smoothstep(rz.headBotY * 0.85, rz.headBotY + 0.14, v);
          const headDx = p.angleX * 0.036 * headW * (0.42 + 0.58 * (1 - v / max(rz.headBotY, 0.01)));
          const yawSq = 1 - abs(p.angleX) * 0.052 * headW;
          dx += (u - 0.5) * (yawSq - 1) + headDx;
          const headTilt = p.angleX * 0.056 * headW;
          dy += p.angleY * 0.022 * headW + (u - 0.5) * headTilt * 0.56;
          dx += (rz.neckY - min(v, rz.neckY)) * headTilt * 0.92;

          // Smooth lagging torso sway anchored at feet
          const bodyW = 1 - smoothstep(0.55, rz.anchorY, v);
          dx += p.bodyAngleX * 0.028 * bodyW;

          // Seamless Gaussian whale-fin ear perk & flutter (ZERO holes!)
          const wEL = gauss2(u, v, rz.earLU, rz.earLV, rz.earLSu, rz.earLSv);
          const wER = gauss2(u, v, rz.earRU, rz.earRV, rz.earRSu, rz.earRSv);
          dy -= p.earL * 0.028 * wEL;
          dx -= p.earL * 0.012 * wEL;
          dy -= p.earR * 0.028 * wER;
          dx += p.earR * 0.012 * wER;

          // Multi-harmonic traveling-wave blue long hair physics
          const hairV = smoothstep(rz.hairY0, rz.hairY0 + 0.08, v) * (1 - smoothstep(rz.hairY1 - 0.08, rz.hairY1 + 0.05, v));
          const hairEdge = smoothstep(0.13, 0.34, abs(u - 0.5));
          if (hairV * hairEdge > 0.008) {
            const wave = sin(t * 2.15 - v * 7.2) * 0.010 + sin(t * 3.4 - v * 11.5) * 0.004;
            dx += (p.hairSway * 0.030 + wave) * hairV * hairEdge;
            dy += cos(t * 2.0 - v * 5.6) * 0.005 * hairV * hairEdge;
          }

          // Seamless gentle right-hand & wrist pivot wave in mesh (ZERO broken cuff seam!)
          if (rz.handPivot) {
            const hp = rz.handPivot;
            const armW = smoothstep(0.685, 0.735, u) * smoothstep(0.325, 0.255, v) * smoothstep(0.185, 0.215, v);
            if (armW > 0.004) {
              const rx = u - hp.px;
              const ry = (v - hp.py) * (1063 / 593);
              const ang = -p.hand * 0.135 * armW;
              const ca = cos(ang), sa = sin(ang);
              dx += (rx * (ca - 1) - ry * sa);
              dy += (rx * sa + ry * (ca - 1)) * (593 / 1063);
            }
          }

          // Flowing dress/skirt curtsy flare & gentle ocean breeze
          const skirtV = smoothstep(rz.skirtY0, rz.skirtY0 + 0.09, v) * (1 - smoothstep(rz.skirtY1 - 0.05, rz.skirtY1 + 0.04, v));
          if (skirtV > 0.008) {
            dx += (u - 0.5) * p.skirt * 0.052 * skirtV + p.skirt * 0.012 * sin(t * 2.8) * skirtV;
            dy -= abs(p.skirt) * 0.010 * skirtV * (0.4 + hairEdge * 0.6);
          }

          // Seamless natural whale-tail pendulum rotation (anchored cleanly inside skirt hip!)
          if (rz.tailMesh && rz.chibiTail) {
            const tailV = smoothstep(rz.tailY0, rz.tailY0 + 0.06, v) * (1 - smoothstep(rz.tailY1 - 0.04, rz.tailY1 + 0.04, v));
            const tailU = smoothstep(rz.tailX0 - 0.03, rz.tailX0 + 0.09, u);
            if (tailV * tailU > 0.005) {
              const tw = tailV * tailU;
              dy += p.tail * 0.044 * tw;
              dx += p.tail * 0.020 * tw;
            }
          } else if (rz.tailMesh && rz.tailPivot) {
            const tp = rz.tailPivot;
            // Strictly isolate tail region: avoid apron ruffle on left & bottom skirt hem!
            const tailU = smoothstep(0.745, 0.805, u);
            const tailV = smoothstep(0.43, 0.48, v) * (1 - smoothstep(0.70, 0.755, v));
            // Do NOT bend the lower skirt border right beside x=440..470 at y=670..760
            const skirtGuard = 1 - (1 - smoothstep(0.765, 0.825, u)) * smoothstep(0.615, 0.675, v);
            const tw = tailU * tailV * skirtGuard;
            if (tw > 0.004) {
              // True smooth rigid-soft rotation around hip pivot (no diagonal tearing!)
              const rx = u - tp.px;
              const ry = (v - tp.py) * (1063 / 593);
              const tipPhase = sin(t * 2.4 - (0.72 - v) * 4.5) * 0.024;
              const ang = (p.tail * 0.088 + tipPhase) * tw;
              const ca = cos(ang), sa = sin(ang);
              dx += (rx * (ca - 1) - ry * sa);
              dy += (rx * sa + ry * (ca - 1)) * (593 / 1063);
            }
          }

          // Subtle chest breathing lift
          const chestV = 1 - smoothstep(0.05, 0.72, v);
          dy -= (p.breath - 0.5) * 0.020 * chestV;

          const fx = (u + dx - 0.5) * p.squashX + 0.5 + p.shakeX;
          const fy = (v + dy - rz.anchorY) * p.squashY + rz.anchorY + p.hopY;
          posData[k] = 0.06 + fx * 0.88;
          posData[k + 1] = 0.06 + fy * 0.88;
          k += 2;
        }
      }
    }

    if (gl) {
      const prog = gl.createProgram();
      const vs = gl.createShader(gl.VERTEX_SHADER);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(vs, MESH_VERT); gl.compileShader(vs);
      gl.shaderSource(fs, MESH_FRAG); gl.compileShader(fs);
      gl.attachShader(prog, vs); gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.useProgram(prog);
        const aPos = gl.getAttribLocation(prog, 'aPos');
        const aUv = gl.getAttribLocation(prog, 'aUv');
        const posBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, posData, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

        const uvBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
        gl.bufferData(gl.ARRAY_BUFFER, uvData, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(aUv);
        gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 0, 0);

        const idxBuf = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idxData, gl.STATIC_DRAW);

        const tex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.uniform1i(gl.getUniformLocation(prog, 'uTex'), 0);
        gl.clearColor(0, 0, 0, 0);
        gl.viewport(0, 0, w, h);

        return {
          kind: 'webgl-mesh',
          canvas,
          draw(srcCanvas, p, rz, t) {
            if (gl.isContextLost()) return;
            deform(p, rz, t);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, srcCanvas);
            gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, posData);
            gl.drawElements(gl.TRIANGLES, idxData.length, gl.UNSIGNED_SHORT, 0);
            gl.finish();
          }
        };
      }
    }

    const ctx = canvas.getContext('2d');
    return {
      kind: '2d-fallback',
      canvas,
      draw(srcCanvas, p, rz) {
        if (!ctx) return;
        ctx.clearRect(0, 0, w, h);
        ctx.save();
        ctx.translate(w * (0.5 + p.shakeX + p.bodyAngleX * 0.025), h * rz.anchorY + h * p.hopY);
        ctx.rotate(p.angleX * 0.055);
        ctx.scale(p.squashX, p.squashY);
        ctx.translate(-w * 0.5, -h * rz.anchorY);
        ctx.drawImage(srcCanvas, w * 0.06, h * 0.06, w * 0.88, h * 0.88);
        ctx.restore();
      }
    };
  }

  function createDotSampler(host, onReset) {
    const out = add(host, 'canvas', 'tide-dots');
    out.setAttribute('aria-hidden', 'true');
    const gl = out.getContext('webgl', { depth: false, antialias: false, preserveDrawingBuffer: true });
    if (gl) {
      out.addEventListener('webglcontextlost', (e) => { e.preventDefault(); wake(); });
      out.addEventListener('webglcontextrestored', () => { out.remove(); onReset(); wake(); });
      const prog = gl.createProgram();
      const addShader = (type, src) => {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        gl.attachShader(prog, sh);
        gl.deleteShader(sh);
      };
      addShader(gl.VERTEX_SHADER, 'attribute vec2 xy; void main(){ gl_Position = vec4(xy, 0., 1.); }');
      addShader(gl.FRAGMENT_SHADER, `precision highp float;
uniform sampler2D src; uniform vec2 size, pitch;
void main(){
  vec2 p = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
  vec2 cell = (floor(p / pitch) + 0.5) * pitch;
  vec2 off = abs(p - cell) / pitch;
  float d = length(vec2(off.x, max(0.0, off.y - 0.14) * 1.32));
  vec4 c = texture2D(src, cell / size);
  vec3 rgb = floor(clamp((c.rgb - 0.5) * 1.15 + 0.48, 0.0, 1.0) * 20.0 + 0.5) / 20.0;
  float a = c.a * (1.0 - smoothstep(0.26, 0.56, d));
  gl_FragColor = vec4(rgb * a, a);
}`);
      gl.bindAttribLocation(prog, 0, 'xy');
      gl.linkProgram(prog);
      if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.useProgram(prog);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        const uSize = gl.getUniformLocation(prog, 'size');
        const uPitch = gl.getUniformLocation(prog, 'pitch');
        return (src, dpr) => {
          if (gl.isContextLost()) return false;
          const { width: w, height: h } = src;
          if (out.width !== w || out.height !== h) { out.width = w; out.height = h; gl.viewport(0, 0, w, h); }
          gl.uniform2f(uSize, w, h);
          gl.uniform2f(uPitch, Math.round(2.4 * dpr), Math.round(3.4 * dpr));
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.finish();
          return true;
        };
      }
    }
    out.remove();
    const tmp = document.createElement('canvas');
    const tctx = tmp.getContext('2d');
    return (src, dpr) => {
      const target = src.getContext('2d');
      tmp.width = max(1, Math.ceil(src.width / (dpr * 2.4)));
      tmp.height = max(1, Math.ceil(src.height / (dpr * 3.0)));
      tctx.clearRect(0, 0, tmp.width, tmp.height);
      tctx.drawImage(src, 0, 0, tmp.width, tmp.height);
      target.save(); target.resetTransform(); target.clearRect(0, 0, src.width, src.height);
      target.imageSmoothingEnabled = false;
      target.drawImage(tmp, 0, 0, src.width, src.height);
      target.restore();
      return false;
    };
  }

  /* --------------------------------------------------------------------------
     4. 分层原画 Live2D 合成器
     -------------------------------------------------------------------------- */
  function createRig(charKey) {
    const spec = CHAR_SPECS[charKey];
    const comp = document.createElement('canvas');
    comp.width = spec.w; comp.height = spec.h;
    const cctx = comp.getContext('2d');
    const warper = createMeshWarper(24, 34, Math.round(spec.w * 1.14), Math.round(spec.h * 1.14));
    const choreo = createChoreography();

    function drawPart(partsImg, meta, rotRad, tx = 0, ty = 0) {
      if (!partsImg || !meta) return;
      cctx.save();
      cctx.translate(meta.px + tx, meta.py + ty);
      cctx.rotate(rotRad);
      cctx.drawImage(
        partsImg,
        meta.sx, meta.sy, meta.sw, meta.sh,
        meta.dx - meta.px, meta.dy - meta.py, meta.sw, meta.sh
      );
      cctx.restore();
    }

    function drawParticle(ctx, kind, x, y, sc, rot, alpha) {
      if (alpha <= 0.04) return;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(x, y);
      ctx.rotate(rot || 0);
      ctx.scale(sc, sc);
      if (kind === 'heart') {
        ctx.fillStyle = '#f46a82';
        ctx.beginPath();
        ctx.moveTo(0, 7); ctx.bezierCurveTo(-13, -4, -13, -17, 0, -9); ctx.bezierCurveTo(13, -17, 13, -4, 0, 7);
        ctx.fill();
        ctx.fillStyle = '#ffadc0';
        ctx.beginPath(); ctx.arc(-4.5, -8, 2.5, 0, PI * 2); ctx.fill();
      } else if (kind === 'star' || kind === 'orbit') {
        ctx.fillStyle = kind === 'orbit' ? '#f7c948' : '#ffb830';
        ctx.beginPath();
        for (let i = 0; i < 8; i++) {
          const r = i % 2 === 0 ? 12 : 4.2;
          const a = (PI * i) / 4;
          if (i === 0) ctx.moveTo(cos(a) * r, sin(a) * r);
          else ctx.lineTo(cos(a) * r, sin(a) * r);
        }
        ctx.closePath(); ctx.fill();
      } else if (kind === 'spark') {
        ctx.fillStyle = '#4776da';
        ctx.beginPath();
        for (let i = 0; i < 8; i++) {
          const r = i % 2 === 0 ? 11 : 3.2;
          const a = (PI * i) / 4;
          if (i === 0) ctx.moveTo(cos(a) * r, sin(a) * r);
          else ctx.lineTo(cos(a) * r, sin(a) * r);
        }
        ctx.closePath(); ctx.fill();
      } else if (kind === 'note') {
        ctx.fillStyle = '#385bc0';
        ctx.beginPath(); ctx.ellipse(-3, 7, 5.5, 4.2, -0.35, 0, PI * 2); ctx.fill();
        ctx.fillRect(1.2, -11, 2.8, 17.5);
        ctx.beginPath(); ctx.moveTo(3, -11); ctx.quadraticCurveTo(13, -7, 10, 1); ctx.quadraticCurveTo(8, -4, 3, -5); ctx.fill();
      } else if (kind === 'zzz') {
        ctx.font = 'bold 20px sans-serif';
        ctx.fillStyle = '#5c78c8';
        ctx.textAlign = 'center';
        ctx.fillText('Z', 0, 6);
      } else if (kind === 'puff') {
        ctx.fillStyle = 'rgba(255,255,255,0.92)';
        ctx.strokeStyle = 'rgba(98,140,222,0.55)';
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(-4, 0, 6.5, 0, PI * 2); ctx.arc(4, 1, 5.5, 0, PI * 2); ctx.fill(); ctx.stroke();
      } else if (kind === 'anger') {
        ctx.strokeStyle = '#e05a47'; ctx.lineWidth = 4.2; ctx.lineCap = 'round';
        const r = 10;
        ctx.beginPath();
        ctx.moveTo(-r, -r * 0.35); ctx.quadraticCurveTo(-r * 0.2, -r * 0.2, -r * 0.35, -r);
        ctx.moveTo(r, -r * 0.35); ctx.quadraticCurveTo(r * 0.2, -r * 0.2, r * 0.35, -r);
        ctx.moveTo(-r, r * 0.35); ctx.quadraticCurveTo(-r * 0.2, r * 0.2, -r * 0.35, r);
        ctx.moveTo(r, r * 0.35); ctx.quadraticCurveTo(r * 0.2, r * 0.2, r * 0.35, r);
        ctx.stroke();
      } else if (kind === 'exclaim') {
        ctx.fillStyle = '#385bc0';
        ctx.fillRect(-3.2, -19, 6.4, 13.5);
        ctx.beginPath(); ctx.arc(0, 2.5, 3.6, 0, PI * 2); ctx.fill();
      }
      ctx.restore();
    }

    function drawAtlasCell(faceImg, cellName, fx, fy, fw, fh) {
      const pos = EXPR_CELL[cellName] || EXPR_CELL.neutral;
      cctx.drawImage(faceImg, pos[0] * fw, pos[1] * fh, fw, fh, fx, fy, fw, fh);
    }

    function render(t) {
      const a = assets[charKey];
      if (!a || !a.body || !cctx) return false;
      const p = choreo.getParams();
      const { w: W, h: H, faceX: fx, faceY: fy, faceW: fw, faceH: fh } = spec;
      cctx.clearRect(0, 0, W, H);

      if (spec.parts.tail && a.parts) drawPart(a.parts, spec.parts.tail, p.tail * 0.32);
      cctx.drawImage(a.body, 0, 0, W, H);

      if (a.face) {
        if (FULL_CELL_EXPRS.has(p.expr)) {
          drawAtlasCell(a.face, p.expr, fx, fy, fw, fh);
        } else if (p.blink > 0.72) {
          drawAtlasCell(a.face, 'blink', fx, fy, fw, fh);
        } else {
          drawAtlasCell(a.face, 'sclera', fx, fy, fw, fh);
          const iPos = EXPR_CELL.irises;
          const isx = iPos[0] * fw, isy = iPos[1] * fh;
          for (const em of spec.eyes) {
            const gx = p.eyeX * em.maxX;
            const gy = p.eyeY * em.maxY;
            const cx = fx + em.cx, cy = fy + em.cy;
            const rad = (em.tilt || 0) * PI / 180;
            cctx.save();
            cctx.translate(cx, cy); cctx.rotate(rad);
            cctx.beginPath(); cctx.ellipse(0, 0, em.rx, em.ry, 0, 0, PI * 2); cctx.clip();
            cctx.rotate(-rad); cctx.translate(-cx, -cy);
            cctx.drawImage(
              a.face,
              isx + em.cx - em.rx - 4, isy + em.cy - em.ry - 4, (em.rx + 4) * 2, (em.ry + 4) * 2,
              cx - em.rx - 4 + gx, cy - em.ry - 4 + gy, (em.rx + 4) * 2, (em.ry + 4) * 2
            );
            const glX = cx + em.glintX + p.catchX * (em.maxX * 0.65);
            const glY = cy + em.glintY + p.catchY * (em.maxY * 0.65);
            cctx.fillStyle = 'rgba(255,255,255,0.96)';
            cctx.beginPath(); cctx.arc(glX, glY, em.glintR, 0, PI * 2); cctx.fill();
            cctx.fillStyle = 'rgba(220,248,255,0.90)';
            cctx.beginPath(); cctx.arc(cx - em.glintX * 0.9 + gx * 0.8, cy - em.glintY * 0.9 + gy * 0.8, em.glintR * 0.44, 0, PI * 2); cctx.fill();
            cctx.restore();
          }
          if (p.expr === 'pout') {
            const pp = EXPR_CELL.pout;
            cctx.drawImage(a.face, pp[0] * fw, pp[1] * fh, fw, fh * 0.25, fx, fy, fw, fh * 0.25);
            cctx.drawImage(a.face, pp[0] * fw, pp[1] * fh + fh * 0.60, fw, fh * 0.40, fx, fy + fh * 0.60, fw, fh * 0.40);
          } else if (p.expr === 'wide') {
            const wp = EXPR_CELL.wide;
            cctx.drawImage(a.face, wp[0] * fw, wp[1] * fh + fh * 0.60, fw, fh * 0.40, fx, fy + fh * 0.60, fw, fh * 0.40);
          }
          if (p.blink > 0.08) {
            cctx.save(); cctx.globalAlpha = clamp(p.blink * 1.15, 0, 1);
            drawAtlasCell(a.face, 'blink', fx, fy, fw, fh);
            cctx.restore();
          }
        }
      }

      if (spec.parts.hand && a.parts) drawPart(a.parts, spec.parts.hand, -p.hand * 0.42, p.hand * 4.2, -abs(p.hand) * 5.8);
      if (spec.parts.ahoge && a.parts) drawPart(a.parts, spec.parts.ahoge, p.ahoge * 0.36, p.ahoge * 2.8, -abs(p.ahoge) * 2.2);

      const bx = fx + fw * 0.5, by = fy + (charKey === 'full' ? -6 : -26);
      const baseSc = charKey === 'full' ? 1.05 : 1.55;
      const spreadX = charKey === 'full' ? 112 : 190;
      const spreadY = charKey === 'full' ? 76 : 120;
      for (const pt of p.particles) {
        const u = pt.life / pt.maxLife;
        const alpha = u < 0.16 ? u / 0.16 : 1 - (u - 0.16) / 0.84;
        drawParticle(cctx, pt.kind, bx + pt.x * spreadX, by + pt.y * spreadY, pt.scale * baseSc, pt.rot, clamp(alpha, 0, 1));
      }
      if (p.emote && p.emote !== 'none' && p.emote !== 'orbit' && p.exprAlpha > 0.08) {
        drawParticle(
          cctx, p.emote,
          fx + fw + (charKey === 'full' ? 20 : 32),
          fy + (charKey === 'full' ? -4 : -20) + sin(t * 7.2) * 5,
          baseSc * 1.08, sin(t * 5) * 0.18, clamp(p.exprAlpha * 1.25, 0, 1)
        );
      }

      warper.draw(comp, p, spec.rig, t);
      return true;
    }

    return { spec, canvas: warper.canvas, meshKind: warper.kind, choreo, render };
  }

  /* --------------------------------------------------------------------------
     5. 卡片鼠标光晕追踪 + 终端增强 + 顶部阅读进度条 + 磁吸 CTA + 滚动渐显
     -------------------------------------------------------------------------- */
  function wireCardSpotlights() {
    const cards = document.querySelectorAll('.card, .panel, .arch-node, .metric, #runtime-board, .board, .sub-card');
    for (const el of cards) {
      el.classList.add('oak-glow-card');
      el.addEventListener('pointermove', (e) => {
        if (motionMQ.matches || e.pointerType === 'touch') return;
        const r = el.getBoundingClientRect();
        el.style.setProperty('--mx', `${(e.clientX - r.left).toFixed(0)}px`);
        el.style.setProperty('--my', `${(e.clientY - r.top).toFixed(0)}px`);
      }, { passive: true });
    }
    const runtime = document.getElementById('runtime-board');
    if (runtime) runtime.classList.add('oak-term-pro');

    // Top luminous scroll progress beam
    if (!document.querySelector('.oak-scroll-bar')) {
      const bar = add(document.body, 'div', 'oak-scroll-bar');
      bar.setAttribute('aria-hidden', 'true');
      const syncScroll = () => {
        const doc = document.documentElement;
        const maxS = max(1, doc.scrollHeight - window.innerHeight);
        bar.style.transform = `scaleX(${clamp((window.scrollY || 0) / maxS, 0, 1).toFixed(4)})`;
      };
      window.addEventListener('scroll', syncScroll, { passive: true });
      window.addEventListener('resize', syncScroll, { passive: true });
      syncScroll();
    }

    // Subtle magnetic pull on primary hero CTAs
    if (!motionMQ.matches) {
      for (const btn of document.querySelectorAll('#hero .cta, #login button')) {
        btn.addEventListener('pointermove', (e) => {
          if (e.pointerType === 'touch') return;
          const r = btn.getBoundingClientRect();
          const ox = clamp(((e.clientX - r.left) / max(1, r.width) - 0.5) * 9, -5, 5);
          const oy = clamp(((e.clientY - r.top) / max(1, r.height) - 0.5) * 7, -4, 4);
          btn.style.transform = `translate(${ox.toFixed(1)}px, ${(oy - 2).toFixed(1)}px)`;
        }, { passive: true });
        btn.addEventListener('pointerleave', () => { btn.style.transform = ''; });
      }

      // Staggered scroll-reveal entrance for lower sections/cards
      const reveals = Array.from(document.querySelectorAll('main > section, .card, .sub-card, .board'))
        .filter((el) => !el.closest('#hero') && !el.closest('#login-panel'));
      if (reveals.length && 'IntersectionObserver' in window) {
        const revIo = new IntersectionObserver((entries) => {
          for (const en of entries) {
            if (en.isIntersecting) {
              en.target.classList.add('oak-revealed');
              revIo.unobserve(en.target);
            }
          }
        }, { threshold: 0.06, rootMargin: '0px 0px -30px 0px' });
        for (const el of reveals) {
          const r = el.getBoundingClientRect();
          if (r.top < window.innerHeight * 0.96) el.classList.add('oak-revealed');
          else { el.classList.add('oak-reveal'); revIo.observe(el); }
        }
      }

      // Live glowing cursor trail dot (desktop only)
      if (!document.querySelector('.oak-cursor-glow')) {
        const orb = add(document.body, 'div', 'oak-cursor-glow');
        orb.setAttribute('aria-hidden', 'true');
        let ox = -300, oy = -300;
        const tickOrb = () => {
          if (pointer.inside) {
            ox = lerp(ox, pointer.x, 0.16);
            oy = lerp(oy, pointer.y, 0.16);
            orb.style.transform = `translate3d(${(ox - 110).toFixed(1)}px, ${(oy - 110).toFixed(1)}px, 0)`;
            orb.style.opacity = '1';
          } else {
            orb.style.opacity = '0';
          }
          requestAnimationFrame(tickOrb);
        };
        requestAnimationFrame(tickOrb);
      }
    }
  }

  function mountActor(host, type) {
    if (!host) return null;
    const isHero = type === 'hero';
    const isDock = type === 'dock';
    const charKey = isHero ? 'full' : 'chibi';
    const rig = createRig(charKey);

    const surface = host.querySelector('.tide-surface') || add(host, 'button', 'tide-surface');
    surface.setAttribute('aria-label', isDock ? '大肥鱼快捷菜单' : '与大肥鱼互动，点击呆毛、耳鳍、头顶、脸颊、手部或尾巴');
    const canvas = surface.querySelector('canvas') || add(surface, 'canvas', '');
    canvas.className = isDock ? 'oak-dock-canvas' : 'oak-mascot-canvas';
    const vctx = canvas.getContext('2d');

    const caption = add(host, 'span', 'tide-caption');
    caption.setAttribute('role', 'status');

    let moodPill = null;
    let moodText = null;
    const buttons = [];
    let chip = null;

    if (isHero) {
      moodPill = add(host, 'div', 'oak-mood-pill');
      moodPill.setAttribute('aria-hidden', 'true');
      add(moodPill, 'span', 'oak-mood-dot');
      moodText = add(moodPill, 'span', 'oak-mood-text', '待机呼吸中');

      const controls = add(host, 'div', 'tide-controls');
      const bar = add(controls, 'div', 'tide-actions');
      bar.setAttribute('role', 'group');
      bar.setAttribute('aria-label', '大肥鱼的小动作');
      for (const key of ACTION_BUTTONS) {
        const btn = add(bar, 'button', 'tide-act', CLIPS[key].label);
        btn.dataset.action = key;
        btn.onclick = (e) => {
          const br = btn.getBoundingClientRect();
          ambient?.pushRipple(br.left + br.width * 0.5, br.top + br.height * 0.5, key === 'pat' || key === 'love');
          play(key, 1, false);
        };
        buttons.push(btn);
      }
      chip = add(controls, 'button', 'tide-mode');
      chip.setAttribute('aria-label', '点阵模式');
      chip.onclick = () => setMode(mode === 'art' ? 'pixel' : 'art');
    }

    const actor = { type, charKey, host, surface, canvas, rig, visible: false, active: '', face: 'neutral' };
    const clicks = [], zoneCycle = {};
    let hoverZone = '', lastHoverAt = 0, hideCaptionAt = 0, sampler = null;
    let w = 0, h = 0, dpr = 1;
    let drawRect = { lx: 0, ly: 0, dw: 1, dh: 1 };

    function speak(text) {
      if (isDock) return;
      caption.textContent = text || '';
      hideCaptionAt = clock + 2.9;
      wake();
    }

    function play(name, dir = 1, silent = false, forcedDur = 0) {
      if (forcedDur > 0 && EXPR_CELL[name]) {
        rig.choreo.forceExpr(name, forcedDur);
        actor.active = name;
        wake();
        return;
      }
      const mapped = ALIASES[name] || name;
      const key = CLIPS[mapped] ? mapped : 'wave';
      rig.choreo.trigger(key, dir);
      actor.active = key;
      if (!silent) speak(CLIPS[key].msg);
      wake();
    }

    function hitZone(e) {
      const r = surface.getBoundingClientRect();
      const nx = clamp((e.clientX - r.left - drawRect.lx) / max(drawRect.dw, 1), 0, 1);
      const ny = clamp((e.clientY - r.top - drawRect.ly) / max(drawRect.dh, 1), 0, 1);
      const side = nx < 0.5 ? -1 : 1;
      if (charKey === 'full') {
        if (ny < 0.085 && nx > 0.28 && nx < 0.58) return { zone: 'ahoge', side };
        if (ny > 0.08 && ny < 0.20 && (nx < 0.32 || nx > 0.64)) return { zone: 'ribbon', side };
        if (ny < 0.145) return { zone: 'pat', side };
        if (ny < 0.22 && nx > 0.30 && nx < 0.68) return { zone: 'cheek', side };
        if (ny > 0.20 && ny < 0.36 && nx > 0.66) return { zone: 'hand', side };
        if (ny > 0.45 && ny < 0.76 && nx > 0.72) return { zone: 'tail', side };
        return { zone: 'body', side };
      }
      if (ny < 0.13 && nx > 0.20 && nx < 0.55) return { zone: 'ahoge', side };
      if (ny > 0.32 && ny < 0.56 && (nx < 0.24 || nx > 0.76)) return { zone: 'ribbon', side };
      if (ny < 0.36) return { zone: 'pat', side };
      if (ny < 0.60 && nx > 0.22 && nx < 0.78) return { zone: 'cheek', side };
      if (ny > 0.62 && nx > 0.68) return { zone: 'tail', side };
      return { zone: 'body', side };
    }

    if (!isDock) {
      surface.addEventListener('pointermove', (e) => {
        const hit = hitZone(e);
        if (hit.zone !== hoverZone) { hoverZone = hit.zone; lastHoverAt = clock; }
        if (hit.zone === 'pat' && abs(e.movementX) > 1 && clock - lastHoverAt > 0.35 && !actor.active) {
          play('pat', hit.side, true);
        }
      });
      surface.addEventListener('pointerleave', () => { hoverZone = ''; });
      surface.addEventListener('click', (e) => {
        const hit = e.detail ? hitZone(e) : { zone: 'body', side: 1 };
        if (e.detail && !motionMQ.matches) {
          ambient?.pushRipple(e.clientX, e.clientY, hit.zone === 'pat' || hit.zone === 'cheek');
          const ring = add(surface, 'span', 'tide-ring');
          const r = surface.getBoundingClientRect();
          ring.style.left = `${e.clientX - r.left}px`;
          ring.style.top = `${e.clientY - r.top}px`;
          ring.onanimationend = ring.onanimationcancel = () => ring.remove();
        }
        const now = performance.now();
        clicks.push(now);
        while (clicks.length && clicks[0] < now - SPAM_WINDOW) clicks.shift();
        if (clicks.length >= SPAM_COUNT) { clicks.length = 0; play('cross', hit.side, false); return; }
        const list = ZONE_ACTIONS[hit.zone] || ZONE_ACTIONS.body;
        const idx = zoneCycle[hit.zone] || 0;
        zoneCycle[hit.zone] = idx + 1;
        play(list[idx % list.length], hit.side, false);
      });
    }

    function sync() {
      if (!chip) return;
      chip.textContent = mode === 'pixel' ? '原画' : '点阵';
      chip.setAttribute('aria-pressed', String(mode === 'pixel'));
    }

    function update(dt) {
      const rect = surface.getBoundingClientRect();
      actor.visible = Boolean(
        rect.width > 12 && rect.height > 12 && rect.bottom > 0 && rect.top < window.innerHeight &&
        (!isDock || window.getComputedStyle(host).visibility === 'visible')
      );
      if (!actor.visible) return;

      const ratio = min(max(window.devicePixelRatio || 1, 1.5), 2);
      if (w !== rect.width || h !== rect.height || dpr !== ratio) {
        w = rect.width; h = rect.height; dpr = ratio;
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }

      const aspect = rig.canvas.width / rig.canvas.height;
      const pad = isDock ? 1 : 4;
      let dw = max(1, w - pad * 2);
      let dh = dw / aspect;
      if (dh > h - pad * 2) { dh = max(1, h - pad * 2); dw = dh * aspect; }
      const lx = (w - dw) * 0.5;
      const ly = (h - dh) * 0.5;
      drawRect = { lx, ly, dw, dh };

      const still = motionMQ.matches;
      const watching = pointer.inside && (clock - pointer.time < 3.8 || Boolean(hoverZone));
      const eyeWorldX = rect.left + lx + dw * 0.5;
      const eyeWorldY = rect.top + ly + dh * rig.spec.eyeNormY;
      const gx = watching ? Math.tanh((pointer.x - eyeWorldX) / max(60, dw * 0.56)) : 0;
      const gy = watching ? Math.tanh((pointer.y - eyeWorldY) / max(60, dh * 0.32)) : 0;

      actor.active = rig.choreo.step(dt, clock, gx, gy, watching, hoverZone, still);
      const p = rig.choreo.getParams();
      actor.face = p.expr;

      if (caption.textContent && clock > hideCaptionAt) caption.textContent = '';
      if (moodText) {
        const nextMood = actor.active && CLIPS[actor.active]
          ? CLIPS[actor.active].mood
          : (hoverZone && HOVER_MOOD[hoverZone])
            ? HOVER_MOOD[hoverZone]
            : (watching ? '眼神跟随中' : '待机呼吸中');
        if (moodText.textContent !== nextMood) moodText.textContent = nextMood;
        moodPill.dataset.active = actor.active ? 'true' : 'false';
      }
      for (const btn of buttons) btn.classList.toggle('playing', btn.dataset.action === actor.active);

      // Subtle 3D halo parallax around hero/login stage
      if (!isDock && !still) {
        surface.style.setProperty('--px', `${(p.tilt3D * 10).toFixed(1)}px`);
        surface.style.setProperty('--py', `${(p.eyeY * 6).toFixed(1)}px`);
        surface.style.setProperty('--ry', `${(p.tilt3D * 4.5).toFixed(2)}deg`);
        surface.style.setProperty('--rx', `${(-p.eyeY * 2.8).toFixed(2)}deg`);
      }

      const drew = rig.render(clock);
      if (vctx) {
        vctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        vctx.clearRect(0, 0, w, h);
        if (drew) vctx.drawImage(rig.canvas, lx, ly, dw, dh);
      }

      let dots = false;
      if (isHero && mode === 'pixel' && drew) {
        sampler ||= createDotSampler(surface, () => { sampler = null; });
        dots = sampler(canvas, dpr);
      }
      surface.classList.toggle('matrix', dots);
    }

    actor.update = update;
    actor.sync = sync;
    actor.play = play;
    actor.speak = speak;
    actors.push(actor);
    sync();
    loadCharAssets(charKey);
    return actor;
  }

  function mountDockMenu(host) {
    if (!host) return;
    const dock = mountActor(host, 'dock');
    const menu = add(document.body, 'nav', 'tide-menu');
    menu.setAttribute('aria-label', '快捷导航');
    menu.hidden = true;
    dock.surface.setAttribute('aria-expanded', 'false');
    const close = () => { menu.hidden = true; dock.surface.setAttribute('aria-expanded', 'false'); };
    for (const [title, url] of [['控制台', '/'], ['多端接入', '/channels'], ['记忆观测台', '/memory-studio']]) {
      if (window.location.pathname.replace(/\/$/, '') === url.replace(/\/$/, '')) continue;
      add(menu, 'a', '', title).href = url;
    }
    add(menu, 'button', '', '回到顶部 ↑').onclick = () => {
      close();
      window.scrollTo({ top: 0, behavior: motionMQ.matches ? 'instant' : 'smooth' });
    };
    dock.surface.onclick = () => {
      if (!menu.hidden) return close();
      dock.play('wave', 1, true);
      menu.hidden = false;
      const r = host.getBoundingClientRect();
      menu.style.right = `${max(12, window.innerWidth - r.right)}px`;
      menu.style.bottom = `${max(12, window.innerHeight - r.top + 10)}px`;
      dock.surface.setAttribute('aria-expanded', 'true');
      menu.firstElementChild?.focus({ preventScroll: true });
    };
    document.addEventListener('click', (e) => { if (!host.contains(e.target) && !menu.contains(e.target)) close(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { close(); dock.surface.focus(); } });
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, { passive: true });
  }

  function setMode(next) {
    mode = next === 'pixel' ? 'pixel' : 'art';
    try { window.localStorage.setItem(MODE_KEY, mode); } catch {}
    for (const a of actors) a.sync();
    wake();
  }

  function wake() {
    if (!rafId && !document.hidden) rafId = window.requestAnimationFrame(frame);
  }

  function frame(now) {
    rafId = 0;
    if (document.hidden) return;
    if (prevTs && now - prevTs < 14) { wake(); return; }
    const dt = prevTs ? min(0.05, (now - prevTs) / 1000) : 0.016;
    prevTs = now;
    clock += dt;

    ambient?.render(dt, clock, motionMQ.matches);
    for (const a of actors) a.update(dt);
    const keepGoing = !motionMQ.matches || ambient?.hasRipples() || actors.some((a) => a.visible && (a.active || a.host.querySelector('.tide-caption:not(:empty)')));
    if (keepGoing) wake();
  }

  function currentActor() {
    return actors.find((a) => a.visible && a.type !== 'dock') || actors.find((a) => a.visible);
  }

  function onPointer(e) {
    pointer.vx = e.clientX - pointer.x;
    pointer.vy = e.clientY - pointer.y;
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    pointer.inside = true;
    pointer.time = clock;
    wake();
  }

  function mount() {
    if (actors.length) return;
    document.body.classList.add('tide-on');
    ambient = createAmbientBackdrop();
    wireCardSpotlights();

    const hero = document.querySelector('.hero-stage');
    if (hero) {
      mountActor(hero, 'hero');
      mountActor(document.querySelector('.login-stage'), 'login');
      mountDockMenu(document.querySelector('#dock-tile'));
    } else {
      mountDockMenu(add(document.body, 'aside', 'oak-float-dock'));
    }
    const io = new IntersectionObserver(wake);
    const ro = new ResizeObserver(wake);
    for (const a of actors) { io.observe(a.surface); ro.observe(a.surface); }
    window.addEventListener('pointermove', onPointer, { passive: true, capture: true });
    window.addEventListener('mousemove', onPointer, { passive: true, capture: true });
    window.addEventListener('pointerdown', (e) => {
      if (e.target === document.body || e.target === document.documentElement || (e.target.id === 'hero')) {
        ambient?.pushRipple(e.clientX, e.clientY, false);
        wake();
      }
    }, { passive: true });
    document.addEventListener('pointerleave', () => { pointer.inside = false; wake(); });
    window.addEventListener('blur', () => { pointer.inside = false; wake(); });
    window.addEventListener('scroll', wake, { passive: true });
    window.addEventListener('resize', () => { ambient?.resize(); wake(); }, { passive: true });
    document.addEventListener('visibilitychange', () => { prevTs = 0; wake(); });
    motionMQ.addEventListener('change', wake);
    wake();
  }

  window.OAKStage = {
    mount, setMode, getMode: () => mode,
    speak: (text) => currentActor()?.speak(text),
    triggerZone: (zone, spam) => currentActor()?.play(spam ? 'cross' : zone, 1, false),
    setExpression: (name, duration) => currentActor()?.play(name, 1, false, duration || 2.5),
    setGaze: (gx, gy) => {
      const a = currentActor();
      if (!a) return;
      const r = a.surface.getBoundingClientRect();
      pointer.x = r.left + r.width * (0.5 + 0.46 * gx);
      pointer.y = r.top + r.height * (0.25 + 0.40 * gy);
      pointer.inside = true; pointer.time = clock;
      wake();
    },
    getDebugState: () => ({
      mode,
      fullReady: assets.full.ready,
      chibiReady: assets.chibi.ready,
      stages: actors.map((a) => {
        const gp = a.rig.choreo.getParams();
        return {
          key: a.type, mesh: a.rig.meshKind, visible: a.visible,
          action: a.active, expr: a.face,
          eyeX: Number(gp.eyeX.toFixed(2)), eyeY: Number(gp.eyeY.toFixed(2)),
          hand: Number(gp.hand.toFixed(2)), tail: Number(gp.tail.toFixed(2)),
          earL: Number(gp.earL.toFixed(2))
        };
      })
    })
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
