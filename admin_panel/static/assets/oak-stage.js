/* ==========================================================================
   Open Agent Kit — 大肥鱼 Live2D 分层原画互动引擎 v8 (oak-stage.js)
   100% 保留用户提供的原版可爱蓝鲸女仆立绘（全身 + Q版）：
     1. 真实原画分层关节驱动：
        - 独立鲸尾图层（裙摆后方绕根部自由摆动，不拉扯腿部）
        - 独立右手与蕾丝袖口图层（绕手腕招手、比舞、随节拍摇动）
        - 独立呆毛图层（弹簧物理甩动回弹）
        - 16 格斜角对齐表情图集（星星眼 / 爱心眼 / 吐舌 / 蚊香眼 / 困困眼 / Wink /
          欢笑 / 害羞 / 鼓嘴 / 气鼓鼓 / 惊讶 / 眨眼）
        - 独立眼白 + 独立虹膜 + 滞后星光高光（全局鼠标视线追踪 + 自然双眨眼）
     2. GPU WebGL 18×26 连续三角网格柔体变形（零接缝）：
        - 头部 2.5D 转角/俯仰 + 鲸耳鳍独立抖动 + 长发分相波浪 + 裙摆提起晃动 + 呼吸起伏
        - WebGL 不可用时无缝降级 Canvas2D
     3. 11 套 2.2s–3.0s 多阶段连贯小动作编排 + 悬停反馈 + 闲置自主表演 + 丰富粒子特效
     4. 冰蓝主题配色 + 可选 WebGL 蓝调胶囊点阵模式（含 Canvas2D 降级）
   零外部依赖 · 严格 CSP 安全 · 尊重 prefers-reduced-motion
   ========================================================================== */
(() => {
  'use strict';

  const { PI, sin, cos, min, max, abs } = Math;
  const MODE_KEY = 'oak-stage-mode-v8';
  const SPAM_WINDOW = 1650;
  const SPAM_COUNT = 4;

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const ease = (x) => {
    const t = clamp(x, 0, 1);
    return t * t * (3 - 2 * t);
  };

  const CHAR_SPECS = {
    full: {
      id: 'full',
      bodySrc: '/assets/dafeiyu-full-body-v8.png?v=8',
      partsSrc: '/assets/dafeiyu-full-parts-v8.png?v=8',
      faceSrc: '/assets/dafeiyu-full-face-v6.png?v=8',
      w: 593,
      h: 1063,
      faceX: 218,
      faceY: 108,
      faceW: 138,
      faceH: 96,
      eyes: [
        { cx: 37.0, cy: 38.5, rx: 14.6, ry: 12.3, maxX: 6.4, maxY: 4.4, glintX: -3.2, glintY: -3.4, glintR: 2.5, tilt: -11.0 },
        { cx: 94.5, cy: 26.0, rx: 15.1, ry: 12.7, maxX: 6.4, maxY: 4.4, glintX: -3.2, glintY: -3.4, glintR: 2.6, tilt: -11.0 }
      ],
      parts: {
        tail:  { sx: 4,   sy: 4, sw: 162, sh: 308, dx: 430, dy: 477, px: 458, py: 692 },
        hand:  { sx: 170, sy: 4, sw: 129, sh: 106, dx: 418, dy: 222, px: 440, py: 302 },
        ahoge: { sx: 303, sy: 4, sw: 81,  sh: 67,  dx: 185, dy: 6,   px: 248, py: 44  }
      },
      rig: {
        neckY: 0.215,
        headBotY: 0.225,
        earY0: 0.095,
        earY1: 0.205,
        earSideX: 0.30,
        hairY0: 0.14,
        hairY1: 0.56,
        skirtY0: 0.42,
        skirtY1: 0.87,
        tailMesh: false,
        anchorY: 0.965
      },
      eyeNormY: 0.135
    },
    chibi: {
      id: 'chibi',
      bodySrc: '/assets/dafeiyu-chibi-body-v8.png?v=8',
      partsSrc: '/assets/dafeiyu-chibi-parts-v8.png?v=8',
      faceSrc: '/assets/dafeiyu-chibi-face-v6.png?v=8',
      w: 633,
      h: 658,
      faceX: 144,
      faceY: 248,
      faceW: 280,
      faceH: 150,
      eyes: [
        { cx: 67.0,  cy: 72.0, rx: 34.1, ry: 28.6, maxX: 11.4, maxY: 7.4, glintX: -11.5, glintY: -10.5, glintR: 6.8, tilt: -3.5 },
        { cx: 191.0, cy: 66.5, rx: 34.1, ry: 28.6, maxX: 11.4, maxY: 7.4, glintX: -11.5, glintY: -10.5, glintR: 6.8, tilt: -3.5 }
      ],
      parts: {
        ahoge: { sx: 4, sy: 4, sw: 132, sh: 64, dx: 131, dy: 6, px: 242, py: 52 }
      },
      rig: {
        neckY: 0.60,
        headBotY: 0.61,
        earY0: 0.34,
        earY1: 0.56,
        earSideX: 0.24,
        hairY0: 0.44,
        hairY1: 0.88,
        skirtY0: 0.72,
        skirtY1: 0.94,
        tailMesh: true,
        tailX0: 0.67,
        tailY0: 0.64,
        tailY1: 0.95,
        anchorY: 0.97
      },
      eyeNormY: 0.48
    }
  };

  const EXPR_CELL = {
    neutral:   [0, 0],
    blink:     [1, 0],
    happy:     [2, 0],
    laugh:     [3, 0],
    wink:      [0, 1],
    shy:       [1, 1],
    pout:      [2, 1],
    wide:      [3, 1],
    grumpy:    [0, 2],
    sclera:    [1, 2],
    irises:    [2, 2],
    tehepero:  [3, 2],
    starry:    [0, 3],
    heart_eye: [1, 3],
    dizzy:     [2, 3],
    sleepy:    [3, 3]
  };

  const FULL_CELL_EXPRS = new Set([
    'happy', 'laugh', 'shy', 'grumpy', 'wink',
    'tehepero', 'starry', 'heart_eye', 'dizzy', 'sleepy'
  ]);

  const CLIPS = {
    wave:   { label: '招手', dur: 2.35, emote: 'spark',   msg: '嗨，等你好久啦！今天也要稳稳调度哦～' },
    pat:    { label: '摸头', dur: 2.65, emote: 'heart',   msg: '呼呼…轻轻摸头好舒服呀，再蹭一下嘛～' },
    dance:  { label: '跳舞', dur: 2.85, emote: 'note',    msg: '提裙转个圈！一、二，跟着节拍摇起来～' },
    tease:  { label: '吐舌', dur: 2.35, emote: 'spark',   msg: '略略略～Wink 加小吐舌，被我萌到了吗？' },
    star:   { label: '星星', dur: 2.45, emote: 'star',    msg: '哇啊！亮晶晶的星星眼模式开启！' },
    love:   { label: '贴贴', dur: 2.60, emote: 'heart',   msg: '心动值满格！给你一颗小心心～' },
    sleepy: { label: '犯困', dur: 3.00, emote: 'zzz',     msg: '呼哈…就眯一小会儿，马上继续值班…' },
    cheek:  { label: '鼓腮', dur: 2.25, emote: 'puff',    msg: '唔…不准捏脸啦，要鼓成河豚咯！' },
    ahoge:  { label: '呆毛', dur: 2.30, emote: 'exclaim', msg: '呀！呆毛雷达被你戳歪转圈圈啦！' },
    dizzy:  { label: '晕乎', dur: 2.65, emote: 'orbit',   msg: '呜哇哇…转得头好晕变成蚊香眼啦 @_@' },
    cross:  { label: '抗议', dur: 2.45, emote: 'anger',   msg: '再戳就要触发 429 限流啦，暂停一下！' }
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
    ear: 'ribbon',
    fin: 'ribbon',
    curl: 'ahoge',
    head: 'pat',
    face: 'cheek',
    skirt: 'dance',
    pose: 'tease',
    splash: 'dance',
    spam: 'cross',
    stretch: 'wave',
    look: 'star'
  };

  const ACTION_BUTTONS = ['wave', 'pat', 'dance', 'tease', 'star', 'sleepy'];

  const motionMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  const pointer = { x: 0, y: 0, inside: false, time: -100 };
  const assets = {
    full:  { body: null, parts: null, face: null, ready: false, loading: false, cbs: [] },
    chibi: { body: null, parts: null, face: null, ready: false, loading: false, cbs: [] }
  };
  const actors = [];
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

  function createChoreography() {
    const keys = [
      'angleX', 'angleY', 'bodyAngleX', 'eyeX', 'eyeY', 'catchX', 'catchY',
      'breath', 'ahoge', 'hairSway', 'earL', 'earR', 'tail', 'skirt',
      'hand', 'hopY', 'squashX', 'squashY', 'shakeX', 'blink'
    ];
    const p = {};
    const v = {};
    for (const k of keys) { p[k] = 0; v[k] = 0; }
    p.squashX = p.squashY = 1;
    p.breath = 0.5;
    p.expr = 'neutral';
    p.exprAlpha = 0;
    p.emote = 'none';
    p.particles = [];

    let zone = '';
    let age = 99;
    let duration = 2.4;
    let idle = 0;
    let blinkAge = -1;
    let blinkWait = 1.6 + Math.random() * 2.4;
    let doubleBlink = false;
    let twitchAge = 9;
    let twitchWait = 2.4 + Math.random() * 3.5;
    let autoShowWait = 6.0 + Math.random() * 4.0;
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
        const ang = -PI * 0.5 + (Math.random() - 0.5) * (spread || 2.0);
        const spd = 0.45 + Math.random() * 0.85;
        p.particles.push({
          kind,
          x: (Math.random() - 0.5) * 1.15,
          y: -0.15 + (Math.random() - 0.5) * 0.5,
          vx: cos(ang) * spd * 0.85,
          vy: sin(ang) * spd - 0.35,
          life: 0,
          maxLife: 0.95 + Math.random() * 0.75,
          scale: 0.65 + Math.random() * 0.6,
          rot: (Math.random() - 0.5) * 0.7,
          spin: (Math.random() - 0.5) * 2.4
        });
      }
      if (p.particles.length > 26) p.particles.splice(0, p.particles.length - 26);
    }

    function trigger(name, dir = 1) {
      const mapped = ALIASES[name] || name;
      zone = CLIPS[mapped] ? mapped : 'wave';
      side = dir < 0 ? -1 : 1;
      age = 0;
      emitAccum = 0;
      duration = CLIPS[zone].dur;
      const em = CLIPS[zone].emote;
      if (em === 'heart') spawnBurst('heart', 5, 2.2);
      else if (em === 'star') spawnBurst('star', 6, 2.6);
      else if (em === 'note') spawnBurst('note', 5, 2.4);
      else if (em === 'spark') spawnBurst('spark', 5, 2.4);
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
          pt.x = cos(pt.life * 4.6 + i * 1.57) * 0.88;
          pt.y = sin(pt.life * 4.6 + i * 1.57) * 0.24 - 0.55;
        } else {
          pt.vy += 0.35 * dt;
        }
        pt.rot += pt.spin * dt;
      }

      const q = {};
      for (const k of keys) q[k] = 0;
      let u = age / duration;
      let active = u < 1;
      const motion = reduced ? 0.15 : 1;

      if (!active && !reduced && idle > 3.5) {
        autoShowWait -= dt;
        if (autoShowWait <= 0) {
          autoShowWait = 7.0 + Math.random() * 5.0;
          const picks = ['wave', 'tease', 'star', 'dance', 'sleepy', 'love'];
          trigger(picks[Math.floor(Math.random() * picks.length)], Math.random() < 0.5 ? -1 : 1);
          u = 0;
          active = true;
        }
      }

      let gx = ptrActive ? clamp(ptrGX, -1, 1) : 0;
      let gy = ptrActive ? clamp(ptrGY, -1, 1) : 0;
      if (!ptrActive && !reduced) {
        gx = idle > 1.8 ? 0.58 * sin(t * 0.68) + 0.18 * sin(t * 1.37) : 0;
        gy = idle > 1.8 ? 0.30 * sin(t * 0.53 + 1.0) : 0;
      }

      q.eyeX = gx;
      q.eyeY = gy;
      q.angleX = gx * 0.78;
      q.angleY = gy * 0.56;
      q.bodyAngleX = gx * 0.28;
      q.breath = 0.5 + 0.24 * sin(t * 2.25);

      if (!active && !reduced && hoverZone) {
        if (hoverZone === 'ribbon') {
          q.earL += 0.45 + 0.35 * sin(t * 13);
          q.earR += 0.45 - 0.35 * sin(t * 13);
        } else if (hoverZone === 'hand') {
          q.hand += 0.65 * sin(t * 10);
        } else if (hoverZone === 'tail') {
          q.tail += 0.85 * sin(t * 9);
        } else if (hoverZone === 'ahoge') {
          q.ahoge += 0.65 * sin(t * 12);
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
          q.hand = 0.95 * (a + b) * sin(age * 16.5);
          q.angleX += 0.42 * (a + b * 0.4);
          q.bodyAngleX -= 0.22 * a;
          q.hopY = -0.055 * a;
          q.tail += 0.90 * (a + b) * sin(age * 16);
          q.earL += 0.55 * b;
          q.earR += 0.55 * b;
          expr = u < 0.35 ? 'happy' : u < 0.76 ? 'wink' : 'happy';
          emote = 'spark';
          if (emitAccum > 0.45 && !reduced) { emitAccum = 0; spawnBurst('spark', 1, 2.0); }
        } else if (zone === 'pat') {
          q.hopY = 0.032 * (a + b);
          q.angleY += 0.48 * (a + b);
          q.angleX += 0.56 * b * sin(age * 7.8);
          q.bodyAngleX += 0.28 * b * sin(age * 7.8);
          q.earL -= 0.78 * b * (0.55 + 0.45 * sin(age * 9.5));
          q.earR -= 0.78 * b * (0.55 - 0.45 * sin(age * 9.5));
          q.tail += 0.78 * b * sin(age * 15);
          q.hand += 0.32 * b * sin(age * 6);
          expr = u < 0.22 ? 'happy' : u < 0.70 ? 'shy' : 'heart_eye';
          emote = 'heart';
          if (emitAccum > 0.38 && !reduced) { emitAccum = 0; spawnBurst('heart', 1, 1.8); }
        } else if (zone === 'dance') {
          const beat = sin(age * 9.6);
          q.hopY = 0.042 * a - 0.070 * b * abs(beat) - 0.085 * c;
          q.bodyAngleX += 0.74 * b * beat;
          q.angleX -= 0.58 * b * beat;
          q.angleY += 0.34 * a - 0.26 * b * cos(age * 9.6);
          q.skirt += 1.05 * b * (0.65 + 0.45 * abs(beat));
          q.hairSway += -0.92 * b * beat;
          q.tail += 1.10 * (b + c) * sin(age * 20);
          q.hand += 0.95 * b * beat;
          q.earL += 0.72 * b * beat;
          q.earR -= 0.72 * b * beat;
          expr = u < 0.25 ? 'happy' : u < 0.70 ? 'laugh' : 'starry';
          emote = 'note';
          if (emitAccum > 0.36 && !reduced) { emitAccum = 0; spawnBurst('note', 1, 1.5); }
        } else if (zone === 'tease') {
          q.angleX += 0.80 * side * (a - 0.55 * b);
          q.angleY -= 0.24 * b;
          q.hopY = -0.095 * phase(0.28, 0.38, 0.48, 0.64) - 0.05 * phase(0.66, 0.74, 0.80, 0.92);
          q.earL += 1.0 * b * sin(age * 24);
          q.earR -= 1.0 * b * sin(age * 24);
          q.tail += 0.95 * (b + c) * sin(age * 28);
          q.hand += 0.85 * b * sin(age * 14);
          q.ahoge += 0.90 * b * sin(age * 18);
          expr = u < 0.30 ? 'wink' : u < 0.82 ? 'tehepero' : 'happy';
          emote = 'spark';
          if (emitAccum > 0.40 && !reduced) { emitAccum = 0; spawnBurst('spark', 1, 2.0); }
        } else if (zone === 'star') {
          q.hopY = -0.11 * phase(0.05, 0.16, 0.26, 0.42) - 0.06 * phase(0.45, 0.56, 0.66, 0.80);
          q.squashY += 0.14 * a;
          q.squashX -= 0.10 * a;
          q.angleY -= 0.36 * b;
          q.angleX += 0.36 * b * sin(age * 7);
          q.skirt += 0.95 * b;
          q.tail += 1.05 * b * sin(age * 26);
          q.hand += 0.80 * (a + b) * sin(age * 12);
          q.earL += 0.85 * b;
          q.earR += 0.85 * b;
          expr = u < 0.72 ? 'starry' : 'laugh';
          emote = 'star';
          if (emitAccum > 0.32 && !reduced) { emitAccum = 0; spawnBurst('star', 1, 2.6); }
        } else if (zone === 'love') {
          q.hopY = 0.024 * a - 0.048 * b * abs(sin(age * 5.2));
          q.angleX += 0.52 * (a + b * sin(age * 4.5));
          q.angleY += 0.32 * b;
          q.bodyAngleX += 0.38 * b * sin(age * 4.5);
          q.earL -= 0.62 * b * (0.5 + 0.5 * sin(age * 9));
          q.earR -= 0.62 * b * (0.5 - 0.5 * sin(age * 9));
          q.tail += 0.92 * b * sin(age * 16);
          q.hand += 0.55 * b * sin(age * 8);
          expr = u < 0.68 ? 'heart_eye' : 'shy';
          emote = 'heart';
          if (emitAccum > 0.34 && !reduced) { emitAccum = 0; spawnBurst('heart', 1, 1.8); }
        } else if (zone === 'sleepy') {
          const nod = sin(clamp(u / 0.72, 0, 1) * PI * 2);
          q.angleY += 0.88 * max(0, nod) * (1 - c);
          q.angleX += 0.34 * sway * 0.5 * (1 - c);
          q.earL -= 0.82 * (1 - c);
          q.earR -= 0.82 * (1 - c);
          q.breath = 0.5 + 0.44 * sin(age * 2.4);
          q.hand -= 0.35 * (1 - c);
          q.hopY = -0.075 * phase(0.76, 0.83, 0.89, 0.98);
          expr = u < 0.76 ? 'sleepy' : 'wide';
          emote = u < 0.76 ? 'zzz' : 'exclaim';
          if (emitAccum > 0.60 && u < 0.70 && !reduced) { emitAccum = 0; spawnBurst('zzz', 1, 0.5); }
        } else if (zone === 'cheek') {
          q.angleX -= 0.82 * side * a + 0.36 * b * sin(age * 11);
          q.bodyAngleX -= 0.36 * side * a;
          q.squashX += 0.14 * b;
          q.squashY -= 0.10 * b;
          q.earL -= 0.75 * (b + c);
          q.earR -= 0.55 * (b + c);
          expr = u < 0.16 ? 'wide' : u < 0.68 ? 'pout' : 'grumpy';
          emote = u < 0.16 ? 'exclaim' : 'puff';
        } else if (zone === 'ahoge') {
          q.hopY = -0.11 * a + 0.026 * b * sin(age * 22);
          q.ahoge = 1.25 * a - 1.15 * b * cos(age * 28);
          q.shakeX = 0.022 * b * sin(age * 58);
          q.angleY -= 0.48 * a;
          q.earL += 0.85 * a;
          q.earR += 0.85 * a;
          expr = u < 0.38 ? 'wide' : u < 0.76 ? 'dizzy' : 'happy';
          emote = u < 0.38 ? 'exclaim' : 'spark';
        } else if (zone === 'dizzy') {
          q.angleX += 0.95 * b * sin(age * 11.5);
          q.bodyAngleX += 0.72 * b * sin(age * 11.5 - 0.8);
          q.hairSway += -1.0 * b * sin(age * 11.5 - 1.2);
          q.hopY = 0.03 * b * abs(sin(age * 6));
          q.tail += 0.85 * b * sin(age * 12);
          expr = u < 0.84 ? 'dizzy' : 'blink';
          emote = 'orbit';
        } else {
          q.hopY = -0.115 * a + 0.025 * c;
          q.squashX += 0.15 * b;
          q.squashY -= 0.12 * b;
          q.shakeX = 0.025 * b * sin(age * 68);
          q.angleX += 0.65 * b * sin(age * 32);
          q.angleY += 0.34 * c;
          q.earL -= 0.86 * b;
          q.earR -= 0.86 * b;
          q.tail += 1.05 * b * sin(age * 36);
          expr = u < 0.14 ? 'wide' : u < 0.82 ? 'grumpy' : 'pout';
          emote = u < 0.14 ? 'exclaim' : 'anger';
          if (emitAccum > 0.38 && !reduced) { emitAccum = 0; spawnBurst('anger', 1, 1.4); }
        }
      } else if (active && zone === 'forced') {
        expr = p.expr;
        emote = p.emote;
        q.tail += 0.60 * sin(t * 14);
        q.hand += 0.45 * sin(t * 9);
      }

      twitchWait -= dt;
      twitchAge += dt;
      if (idle > 1.8 && twitchWait <= 0) {
        twitchAge = 0;
        twitchWait = 2.4 + Math.random() * 3.8;
      }
      const tw = twitchAge < 0.5 ? 0.55 * sin(twitchAge * 32) * Math.exp(-twitchAge * 6.5) : 0;
      q.earL += tw + 0.24 * q.angleX;
      q.earR += -tw * 0.45 - 0.24 * q.angleX;
      q.ahoge += 0.42 * q.angleX + 0.22 * sin(t * 2.2);
      q.hairSway += -0.48 * q.angleX + 0.28 * sin(t * 2.2);
      q.tail += 0.46 * sin(t * 2.6);
      q.hand += 0.12 * sin(t * 1.9);
      q.skirt += 0.22 * q.bodyAngleX + 0.12 * sin(t * 1.85);
      q.squashX -= q.hopY * 0.85;
      q.squashY += q.hopY * 0.85;

      for (const k of keys) {
        if (k === 'blink') continue;
        let w = 17, z = 0.52;
        if (k === 'catchX' || k === 'catchY') { q[k] = p[k === 'catchX' ? 'eyeX' : 'eyeY']; w = 6.5; z = 0.86; }
        else if (k === 'eyeX' || k === 'eyeY') { w = 17; z = 0.90; }
        else if (k === 'bodyAngleX') { w = 2.9; z = 0.88; }
        else if (k === 'angleX' || k === 'angleY') { w = 6.4; z = 0.88; }
        else if (k === 'hand' || k === 'tail' || k === 'ahoge') { w = 19; z = 0.46; }
        if (k !== 'eyeX' && k !== 'eyeY' && k !== 'catchX' && k !== 'catchY') q[k] *= motion;
        if (k === 'squashX' || k === 'squashY') q[k] += 1;
        spring(k, q[k], w, z, dt);
        p[k] = clamp(
          p[k],
          k === 'hopY' ? -0.125 : (k === 'squashX' || k === 'squashY') ? 0.84 : -1.25,
          k === 'hopY' ? 0.05 : (k === 'squashX' || k === 'squashY') ? 1.16 : 1.25
        );
      }

      if (blinkAge >= 0) {
        blinkAge += dt;
        if (blinkAge >= 0.15) {
          blinkAge = -1;
          blinkWait = doubleBlink ? 0.11 : 2.2 + Math.random() * 3.4;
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
      if (zone !== 'forced') {
        p.expr = expr;
        p.emote = emote;
      } else if (!active) {
        p.expr = 'neutral';
        p.emote = 'none';
      }
      p.exprAlpha = active ? (zone === 'forced' ? 1 : phase(0, 0.07, 0.88, 1)) : 0;
      return active ? zone : '';
    }

    return { trigger, forceExpr, step, getParams: () => p };
  }

  const MESH_VERT = `attribute vec2 aPos; attribute vec2 aUv; varying vec2 vUv;
void main(){ vUv = aUv; gl_Position = vec4(aPos * 2.0 - 1.0, 0.0, 1.0); gl_Position.y = -gl_Position.y; }`;
  const MESH_FRAG = `precision mediump float; varying vec2 vUv; uniform sampler2D uTex;
void main(){ gl_FragColor = texture2D(uTex, vUv); }`;

  function createMeshWarper(cols, rows, w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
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

          const headW = 1 - smoothstep(rz.headBotY * 0.88, rz.headBotY + 0.14, v);
          const headDx = p.angleX * 0.032 * headW * (0.45 + 0.55 * (1 - v / max(rz.headBotY, 0.01)));
          const yawSq = 1 - abs(p.angleX) * 0.044 * headW;
          dx += (u - 0.5) * (yawSq - 1) + headDx;
          const headTilt = p.angleX * 0.048 * headW;
          dy += p.angleY * 0.019 * headW + (u - 0.5) * headTilt * 0.55;
          dx += (rz.neckY - min(v, rz.neckY)) * headTilt * 0.9;

          const bodyW = 1 - smoothstep(0.55, rz.anchorY, v);
          dx += p.bodyAngleX * 0.024 * bodyW;

          const earV = smoothstep(rz.earY0 - 0.03, rz.earY0 + 0.03, v) * (1 - smoothstep(rz.earY1 - 0.02, rz.earY1 + 0.04, v));
          if (earV > 0.01) {
            if (u < rz.earSideX) {
              const ewL = earV * (1 - u / rz.earSideX);
              dy += p.earL * 0.032 * ewL;
              dx -= abs(p.earL) * 0.010 * ewL;
            } else if (u > 1 - rz.earSideX) {
              const ewR = earV * ((u - (1 - rz.earSideX)) / rz.earSideX);
              dy += p.earR * 0.032 * ewR;
              dx += abs(p.earR) * 0.010 * ewR;
            }
          }

          const hairV = smoothstep(rz.hairY0, rz.hairY0 + 0.08, v) * (1 - smoothstep(rz.hairY1 - 0.08, rz.hairY1 + 0.04, v));
          const hairEdge = smoothstep(0.14, 0.36, abs(u - 0.5));
          if (hairV * hairEdge > 0.01) {
            dx += (p.hairSway * 0.024 + sin(t * 2.1 - v * 6.5) * 0.008) * hairV * hairEdge;
            dy += cos(t * 1.9 - v * 5.0) * 0.004 * hairV * hairEdge;
          }

          const skirtV = smoothstep(rz.skirtY0, rz.skirtY0 + 0.09, v) * (1 - smoothstep(rz.skirtY1 - 0.05, rz.skirtY1 + 0.04, v));
          if (skirtV > 0.01) {
            dx += (u - 0.5) * p.skirt * 0.068 * skirtV + p.skirt * 0.016 * sin(t * 3.0) * skirtV;
            dy -= abs(p.skirt) * 0.014 * skirtV * (0.4 + hairEdge * 0.6);
          }

          if (rz.tailMesh) {
            const tailV = smoothstep(rz.tailY0, rz.tailY0 + 0.06, v) * (1 - smoothstep(rz.tailY1 - 0.04, rz.tailY1 + 0.04, v));
            const tailU = smoothstep(rz.tailX0 - 0.03, rz.tailX0 + 0.09, u);
            if (tailV * tailU > 0.005) {
              const tw = tailV * tailU;
              dy += p.tail * 0.058 * tw;
              dx += p.tail * 0.026 * tw;
            }
          }

          const chestV = 1 - smoothstep(0.05, 0.72, v);
          dy -= (p.breath - 0.5) * 0.018 * chestV;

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
      tmp.width = Math.max(1, Math.ceil(src.width / (dpr * 2.4)));
      tmp.height = Math.max(1, Math.ceil(src.height / (dpr * 3.0)));
      tctx.clearRect(0, 0, tmp.width, tmp.height);
      tctx.drawImage(src, 0, 0, tmp.width, tmp.height);
      target.save();
      target.resetTransform();
      target.clearRect(0, 0, src.width, src.height);
      target.imageSmoothingEnabled = false;
      target.drawImage(tmp, 0, 0, src.width, src.height);
      target.restore();
      return false;
    };
  }

  function createRig(charKey) {
    const spec = CHAR_SPECS[charKey];
    const comp = document.createElement('canvas');
    comp.width = spec.w;
    comp.height = spec.h;
    const cctx = comp.getContext('2d');
    const warper = createMeshWarper(18, 26, Math.round(spec.w * 1.14), Math.round(spec.h * 1.14));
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
        ctx.moveTo(0, 7);
        ctx.bezierCurveTo(-13, -4, -13, -17, 0, -9);
        ctx.bezierCurveTo(13, -17, 13, -4, 0, 7);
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
        ctx.strokeStyle = '#e05a47';
        ctx.lineWidth = 4.2;
        ctx.lineCap = 'round';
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

      if (spec.parts.tail && a.parts) {
        drawPart(a.parts, spec.parts.tail, p.tail * 0.28);
      }

      cctx.drawImage(a.body, 0, 0, W, H);

      if (a.face) {
        if (FULL_CELL_EXPRS.has(p.expr)) {
          drawAtlasCell(a.face, p.expr, fx, fy, fw, fh);
        } else if (p.blink > 0.72) {
          drawAtlasCell(a.face, 'blink', fx, fy, fw, fh);
        } else {
          drawAtlasCell(a.face, 'sclera', fx, fy, fw, fh);
          const iPos = EXPR_CELL.irises;
          const isx = iPos[0] * fw;
          const isy = iPos[1] * fh;
          for (const em of spec.eyes) {
            const gx = p.eyeX * em.maxX;
            const gy = p.eyeY * em.maxY;
            const cx = fx + em.cx;
            const cy = fy + em.cy;
            const rad = (em.tilt || 0) * PI / 180;
            cctx.save();
            cctx.translate(cx, cy);
            cctx.rotate(rad);
            cctx.beginPath();
            cctx.ellipse(0, 0, em.rx, em.ry, 0, 0, PI * 2);
            cctx.clip();
            cctx.rotate(-rad);
            cctx.translate(-cx, -cy);
            cctx.drawImage(
              a.face,
              isx + em.cx - em.rx - 4, isy + em.cy - em.ry - 4,
              (em.rx + 4) * 2, (em.ry + 4) * 2,
              cx - em.rx - 4 + gx, cy - em.ry - 4 + gy,
              (em.rx + 4) * 2, (em.ry + 4) * 2
            );
            const glX = cx + em.glintX + p.catchX * (em.maxX * 0.65);
            const glY = cy + em.glintY + p.catchY * (em.maxY * 0.65);
            cctx.fillStyle = 'rgba(255,255,255,0.95)';
            cctx.beginPath(); cctx.arc(glX, glY, em.glintR, 0, PI * 2); cctx.fill();
            cctx.fillStyle = 'rgba(220,248,255,0.88)';
            cctx.beginPath();
            cctx.arc(cx - em.glintX * 0.9 + gx * 0.8, cy - em.glintY * 0.9 + gy * 0.8, em.glintR * 0.42, 0, PI * 2);
            cctx.fill();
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
            cctx.save();
            cctx.globalAlpha = clamp(p.blink * 1.15, 0, 1);
            drawAtlasCell(a.face, 'blink', fx, fy, fw, fh);
            cctx.restore();
          }
        }
      }

      if (spec.parts.hand && a.parts) {
        drawPart(a.parts, spec.parts.hand, -p.hand * 0.38, p.hand * 3.5, -abs(p.hand) * 5.0);
      }

      if (spec.parts.ahoge && a.parts) {
        drawPart(a.parts, spec.parts.ahoge, p.ahoge * 0.32, p.ahoge * 2.5, -abs(p.ahoge) * 2.0);
      }

      const bx = fx + fw * 0.5;
      const by = fy + (charKey === 'full' ? -6 : -26);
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
          baseSc * 1.05, sin(t * 5) * 0.18, clamp(p.exprAlpha * 1.25, 0, 1)
        );
      }

      warper.draw(comp, p, spec.rig, t);
      return true;
    }

    return { spec, canvas: warper.canvas, meshKind: warper.kind, choreo, render };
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

    const buttons = [];
    let chip = null;
    if (isHero) {
      const controls = add(host, 'div', 'tide-controls');
      const bar = add(controls, 'div', 'tide-actions');
      bar.setAttribute('role', 'group');
      bar.setAttribute('aria-label', '大肥鱼的小动作');
      for (const key of ACTION_BUTTONS) {
        const btn = add(bar, 'button', 'tide-act', CLIPS[key].label);
        btn.dataset.action = key;
        btn.onclick = () => play(key, 1, false);
        buttons.push(btn);
      }
      chip = add(controls, 'button', 'tide-mode');
      chip.setAttribute('aria-label', '点阵模式');
      chip.onclick = () => setMode(mode === 'art' ? 'pixel' : 'art');
    }

    const actor = {
      type, charKey, host, surface, canvas, rig,
      visible: false, active: '', face: 'neutral'
    };

    const clicks = [];
    const zoneCycle = {};
    let hoverZone = '';
    let lastHoverAt = 0;
    let hideCaptionAt = 0;
    let sampler = null;
    let w = 0, h = 0, dpr = 1;
    let drawRect = { lx: 0, ly: 0, dw: 1, dh: 1 };

    function speak(text) {
      if (isDock) return;
      caption.textContent = text || '';
      hideCaptionAt = clock + 2.8;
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
          const ring = add(surface, 'span', 'tide-ring');
          const r = surface.getBoundingClientRect();
          ring.style.left = `${e.clientX - r.left}px`;
          ring.style.top = `${e.clientY - r.top}px`;
          ring.onanimationend = ring.onanimationcancel = () => ring.remove();
        }
        const now = performance.now();
        clicks.push(now);
        while (clicks.length && clicks[0] < now - SPAM_WINDOW) clicks.shift();
        if (clicks.length >= SPAM_COUNT) {
          clicks.length = 0;
          play('cross', hit.side, false);
          return;
        }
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
      const gx = watching ? Math.tanh((pointer.x - eyeWorldX) / max(60, dw * 0.58)) : 0;
      const gy = watching ? Math.tanh((pointer.y - eyeWorldY) / max(60, dh * 0.34)) : 0;

      actor.active = rig.choreo.step(dt, clock, gx, gy, watching, hoverZone, still);
      actor.face = rig.choreo.getParams().expr;
      if (caption.textContent && clock > hideCaptionAt) caption.textContent = '';
      for (const btn of buttons) btn.classList.toggle('playing', btn.dataset.action === actor.active);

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
    for (const a of actors) a.update(dt);
    const keepGoing = actors.some((a) => a.visible && (!motionMQ.matches || a.active || a.host.querySelector('.tide-caption:not(:empty)')));
    if (keepGoing) wake();
  }

  function currentActor() {
    return actors.find((a) => a.visible && a.type !== 'dock') || actors.find((a) => a.visible);
  }

  function onPointer(e) {
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    pointer.inside = true;
    pointer.time = clock;
    wake();
  }

  function mount() {
    if (actors.length) return;
    document.body.classList.add('tide-on');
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
    document.addEventListener('pointerleave', () => { pointer.inside = false; wake(); });
    window.addEventListener('blur', () => { pointer.inside = false; wake(); });
    window.addEventListener('scroll', wake, { passive: true });
    document.addEventListener('visibilitychange', () => { prevTs = 0; wake(); });
    motionMQ.addEventListener('change', wake);
    wake();
  }

  window.OAKStage = {
    mount,
    setMode,
    getMode: () => mode,
    speak: (text) => currentActor()?.speak(text),
    triggerZone: (zone, spam) => currentActor()?.play(spam ? 'cross' : zone, 1, false),
    setExpression: (name, duration) => currentActor()?.play(name, 1, false, duration || 2.5),
    setGaze: (gx, gy) => {
      const a = currentActor();
      if (!a) return;
      const r = a.surface.getBoundingClientRect();
      pointer.x = r.left + r.width * (0.5 + 0.45 * gx);
      pointer.y = r.top + r.height * (0.25 + 0.40 * gy);
      pointer.inside = true;
      pointer.time = clock;
      wake();
    },
    getDebugState: () => ({
      mode,
      fullReady: assets.full.ready,
      chibiReady: assets.chibi.ready,
      stages: actors.map((a) => {
        const gp = a.rig.choreo.getParams();
        return {
          key: a.type,
          mesh: a.rig.meshKind,
          visible: a.visible,
          action: a.active,
          expr: a.face,
          eyeX: Number(gp.eyeX.toFixed(2)),
          eyeY: Number(gp.eyeY.toFixed(2)),
          hand: Number(gp.hand.toFixed(2)),
          tail: Number(gp.tail.toFixed(2))
        };
      })
    })
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
