/* ==========================================================================
   Open Agent Kit — 大肥鱼 Live2D 柔体网格互动舞台引擎 v5 (oak-stage.js)
   架构：
     1. 可爱女仆全身立绘 + 可爱女仆 Q 版立绘（12 格斜角对齐表情/眼白/独立虹膜图集）
     2. createChoreographyController()（GPT-6.1-Sol 编排曲线）
        - 1.55s–1.8s 多阶段灵动点击编排（呆毛惊跳 / 摸头蹭蹭 / 耳鳍蝴蝶结双抖 Wink /
          捏脸鼓嘴歪头 / 裙摆屈膝舞步 / 连点 4 次气鼓鼓发抖叹气）
        - 15 rad/s 眼神跟随 + 6 rad/s 滞后星光高光 + 6 rad/s 头部转角 + 2.8 rad/s 躯干滞后
        - 闲置漫游视线 + 偶发耳鳍微抖 + 25% 双眨眼
     3. createMeshWarper(cols, rows) — GPU WebGL 连续三角网格柔体变形（零接缝！）
        - 头部 2.5D 转角/俯仰 + 呆毛甩动 + 鲸耳鳍独立抖动 + 长发分相波浪 +
          鲸尾独立大幅摆动 + 裙摆提起晃动 + 呼吸起伏 + 落地挤压回弹
        - WebGL 不可用时无缝降级 Canvas2D
     4. 全屏 VibeAI 同款 WebGL 青绿胶囊点阵背景 + 暖珊瑚点击波纹 + 一键切换「原画 / 点阵」
   零外部依赖 · 严格 CSP 安全 · 尊重 prefers-reduced-motion
   ========================================================================== */
(function () {
  'use strict';

  var MODE_KEY = 'oak-stage-mode-v5';
  var SPAM_WINDOW = 1650;
  var SPAM_COUNT = 4;
  var MAX_RIPPLES = 3;

  var CHAR_SPECS = {
    full: {
      id: 'full',
      baseSrc: '/assets/dafeiyu-full-v5.png?v=5',
      faceSrc: '/assets/dafeiyu-full-face-v5.png?v=5',
      w: 593,
      h: 1063,
      faceX: 218,
      faceY: 108,
      faceW: 138,
      faceH: 96,
      atlasCols: 4,
      atlasRows: 3,
      eyes: [
        { cx: 37.0, cy: 38.5, rx: 14.6, ry: 12.3, maxX: 6.2, maxY: 4.2, glintX: -3.2, glintY: -3.4, glintR: 2.5, tilt: -11.0 },
        { cx: 94.5, cy: 26.0, rx: 15.1, ry: 12.7, maxX: 6.2, maxY: 4.2, glintX: -3.2, glintY: -3.4, glintR: 2.6, tilt: -11.0 }
      ],
      rig: {
        neckY: 0.215,
        headTopY: 0.02,
        headBotY: 0.225,
        ahogeY: 0.085,
        earY0: 0.095,
        earY1: 0.205,
        earSideX: 0.30,
        hairY0: 0.14,
        hairY1: 0.56,
        skirtY0: 0.42,
        skirtY1: 0.87,
        tailX0: 0.72,
        tailY0: 0.45,
        tailY1: 0.74,
        anchorY: 0.965,
        padRatio: 0.015,
        bottomReserve: 34
      },
      eyeNormY: 0.135,
      zones: [
        { name: 'ahoge', x0: 0.28, y0: 0.00, x1: 0.56, y1: 0.075, lines: ['呀！呆毛雷达被你戳歪啦！', '再弹一下呆毛就要转圈圈咯～', '收到信号：呆毛灵敏度 100%！'] },
        { name: 'ribbon', x0: 0.12, y0: 0.09, x1: 0.86, y1: 0.20, edgeOnly: 0.24, lines: ['鲸鱼耳鳍和蝴蝶结都在抖动哦～', 'Wink～今天也要元气满满！', '发现耳朵小机关，奖励你一个飞眼！'] },
        { name: 'pat', x0: 0.26, y0: 0.055, x1: 0.72, y1: 0.145, lines: ['呼呼…轻轻摸头好舒服呀～', '再蹭一会儿人家就要脸红啦！', '摸摸头，灵感和并发都会变顺畅哦。'] },
        { name: 'cheek', x0: 0.33, y0: 0.145, x1: 0.66, y1: 0.21, lines: ['唔…不准捏脸啦，要鼓成河豚了！', '鼓嘴抗议中…哼！', '脸颊是软乎乎的，调度可很硬核呢。'] },
        { name: 'body', x0: 0.0, y0: 0.0, x1: 1.0, y1: 1.0, lines: ['欢迎回来！大肥鱼今天也在稳稳值班哦～', '提裙转个圈！QQ、贴吧、飞书通道全在线。', '围裙上的小鲸鱼说：记忆切片都整理好啦！', '移动鼠标试试，我的眼神会一直跟着你哦。', '点底部切换「原画 / 点阵」，体验两种形态！'] }
      ]
    },
    chibi: {
      id: 'chibi',
      baseSrc: '/assets/dafeiyu-chibi-v5.png?v=5',
      faceSrc: '/assets/dafeiyu-chibi-face-v5.png?v=5',
      w: 633,
      h: 658,
      faceX: 144,
      faceY: 248,
      faceW: 280,
      faceH: 150,
      atlasCols: 4,
      atlasRows: 3,
      eyes: [
        { cx: 67.0, cy: 72.0, rx: 34.1, ry: 28.6, maxX: 11.0, maxY: 7.2, glintX: -11.5, glintY: -10.5, glintR: 6.8, tilt: -3.5 },
        { cx: 191.0, cy: 66.5, rx: 34.1, ry: 28.6, maxX: 11.0, maxY: 7.2, glintX: -11.5, glintY: -10.5, glintR: 6.8, tilt: -3.5 }
      ],
      rig: {
        neckY: 0.60,
        headTopY: 0.05,
        headBotY: 0.61,
        ahogeY: 0.14,
        earY0: 0.34,
        earY1: 0.56,
        earSideX: 0.24,
        hairY0: 0.44,
        hairY1: 0.88,
        skirtY0: 0.72,
        skirtY1: 0.94,
        tailX0: 0.67,
        tailY0: 0.64,
        tailY1: 0.95,
        anchorY: 0.97,
        padRatio: 0.025,
        bottomReserve: 8
      },
      eyeNormY: 0.48,
      zones: [
        { name: 'ahoge', x0: 0.20, y0: 0.00, x1: 0.56, y1: 0.15, lines: ['呀！Q 版呆毛弹起来啦！', '小小雷达正在接收登录信号～'] },
        { name: 'ribbon', x0: 0.00, y0: 0.32, x1: 1.00, y1: 0.56, edgeOnly: 0.22, lines: ['小鲸耳鳍扑棱扑棱～', 'Wink～输入令牌马上起航！'] },
        { name: 'pat', x0: 0.16, y0: 0.12, x1: 0.84, y1: 0.38, lines: ['呼呼，Q 版头顶摸起来最软啦～', '蹭蹭你，准备好多端调度咯！'] },
        { name: 'cheek', x0: 0.22, y0: 0.42, x1: 0.78, y1: 0.60, lines: ['唔…圆圆脸颊不准随便捏！', '鼓嘴抗议（但还是会陪你值班的）。'] },
        { name: 'body', x0: 0.0, y0: 0.0, x1: 1.0, y1: 1.0, lines: ['你好呀，我是 Q 版女仆大肥鱼！', '动动鼠标，我的眼睛和耳鳍会跟着你动哦～', '小裙子转个圈，欢迎进入控制台！'] }
      ]
    }
  };

  var EXPR_CELL = {
    neutral:  [0, 0],
    blink:    [1, 0],
    happy:    [2, 0],
    laugh:    [3, 0],
    wink:     [0, 1],
    shy:      [1, 1],
    pout:     [2, 1],
    wide:     [3, 1],
    grumpy:   [0, 2],
    sclera:   [1, 2],
    irises:   [2, 2],
    skin_lid: [3, 2]
  };

  var SPAM_LINES = [
    '再戳就要触发 429 Too Many Boops 限流啦！',
    '呀呀！呆毛和耳鳍都要被你摇晕咯！',
    '不准连点人家！真的要鼓嘴生气啦！',
    '警告：肥鱼可爱值过载，正在叹气冷却中…'
  ];

  var DOCK_LINES = [
    'Q 版小肥鱼就在右下角陪着你～',
    '要传送去多端枢纽还是记忆观测台呢？',
    '快捷菜单展开啦，挑一个目的地吧！'
  ];

  var DEMO_LOGS = [
    { ts: '10:24:01', tag: 'SYS', msg: '正在初始化模拟多端总线（演示会话）...' },
    { ts: '10:24:02', tag: 'QQ', msg: '收到私聊消息「今天实验指标怎么看？」-> 已路由至 orchestrator' },
    { ts: '10:24:03', tag: 'MEM', msg: '检索记忆切片 #042 · 命中 3 条相关实验笔记' },
    { ts: '10:24:04', tag: 'TIEBA', msg: '贴吧线索同步完成：新增 1 条待审回复草稿' },
    { ts: '10:24:05', tag: 'FEISHU', msg: '飞书卡片推送回执已签收（延迟 118ms · 模拟数据）' },
    { ts: '10:24:06', tag: 'QQ', msg: '回复已投递：已生成结构化摘要并归档至时间线' },
    { ts: '10:24:07', tag: 'SYNC', msg: '三端游标一致，本轮演示流结束。' }
  ];

  var state = {
    mounted: false,
    mode: readMode(),
    reduced: false,
    hidden: false,
    pointerX: -9999,
    pointerY: -9999,
    pointerTargetX: -9999,
    pointerTargetY: -9999,
    pointerAmt: 0,
    pointerInside: false,
    pointerMovedAt: -99,
    ripples: [],
    assets: {
      full: { base: null, face: null, ready: false, loading: false, cbs: [] },
      chibi: { base: null, face: null, ready: false, loading: false, cbs: [] }
    },
    stages: [],
    docks: [],
    renderer: null,
    rafId: 0,
    lastTs: 0,
    time: 0,
    spamCursor: 0,
    dockCursor: 0,
    lineCursor: 0
  };

  function readMode() {
    try {
      var saved = window.localStorage.getItem(MODE_KEY);
      return saved === 'pixel' ? 'pixel' : 'art';
    } catch (err) {
      return 'art';
    }
  }

  function writeMode(mode) {
    try {
      window.localStorage.setItem(MODE_KEY, mode);
    } catch (err) {}
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (typeof text === 'string') node.textContent = text;
    return node;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function smoothstep(e0, e1, x) {
    var t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function updateMotionFlags() {
    state.hidden = Boolean(document.hidden);
    if (window.matchMedia) {
      state.reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
  }

  function loadCharAssets(charKey, cb) {
    var entry = state.assets[charKey];
    var spec = CHAR_SPECS[charKey];
    if (!entry || !spec) return;
    if (entry.ready) { if (cb) cb(entry); return; }
    if (cb) entry.cbs.push(cb);
    if (entry.loading) return;
    entry.loading = true;
    var left = 2;
    function doneOne() {
      left -= 1;
      if (left <= 0) {
        entry.ready = Boolean(entry.base);
        var list = entry.cbs.slice();
        entry.cbs.length = 0;
        for (var i = 0; i < list.length; i++) list[i](entry);
      }
    }
    var imgB = new Image();
    imgB.crossOrigin = 'anonymous';
    imgB.onload = function () { entry.base = imgB; doneOne(); };
    imgB.onerror = function () { doneOne(); };
    imgB.src = spec.baseSrc;
    var imgF = new Image();
    imgF.crossOrigin = 'anonymous';
    imgF.onload = function () { entry.face = imgF; doneOne(); };
    imgF.onerror = function () { doneOne(); };
    imgF.src = spec.faceSrc;
  }

  function showBubbleEl(bubble, text, isSpam, timerRef, duration) {
    if (!bubble) return;
    bubble.textContent = text;
    bubble.hidden = false;
    bubble.classList.remove('oak-bubble-pop', 'oak-bubble-spam');
    void bubble.offsetWidth;
    bubble.classList.add('oak-bubble-pop');
    if (isSpam) bubble.classList.add('oak-bubble-spam');
    if (timerRef.id) window.clearTimeout(timerRef.id);
    timerRef.id = window.setTimeout(function () {
      bubble.hidden = true;
      bubble.classList.remove('oak-bubble-pop', 'oak-bubble-spam');
    }, duration || 3400);
  }

  function pushRipple(cssX, cssY) {
    var dpr = state.renderer ? state.renderer.dpr : Math.min(window.devicePixelRatio || 1, 2);
    state.ripples.unshift({ x: cssX * dpr, y: cssY * dpr, age: 0 });
    if (state.ripples.length > MAX_RIPPLES) state.ripples.length = MAX_RIPPLES;
  }

  /* --------------------------------------------------------------------------
     1. Live2D 多阶段编排控制器（由 GPT-6.1-Sol 设计优化，真弹簧阻尼系统）
     -------------------------------------------------------------------------- */
  function createChoreographyController() {
    var names = ('angleX angleY bodyAngleX eyeX eyeY catchX catchY breath ahoge ' +
      'hairSway earL earR tail skirt hopY squashX squashY shakeX blink').split(' ');
    var p = {}, v = {}, age = 9, duration = 1.6, zone = '', clock = 0, idle = 0;
    var blinkAge = -1, blinkWait = 1.5 + Math.random() * 2.5, doubleBlink = false;
    var twitchAge = 9, twitchWait = 2.4 + Math.random() * 3.5, i;
    for (i = 0; i < names.length; i++) { p[names[i]] = 0; v[names[i]] = 0; }
    p.squashX = p.squashY = 1;
    p.breath = 0.5;
    p.expr = 'neutral';
    p.exprAlpha = 0;
    p.emote = 'none';

    function smooth(x) { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); }

    function spring(k, target, w, z, dt) {
      var y = p[k] - target;
      var vel = v[k];
      var d = w * Math.sqrt(Math.max(0.01, 1 - z * z));
      var decay = Math.exp(-z * w * dt);
      var c = Math.cos(d * dt);
      var s = Math.sin(d * dt);
      p[k] = target + decay * (y * c + ((vel + z * w * y) * s) / d);
      v[k] = decay * (vel * c - (z * w * vel + w * w * y) * s / d);
    }

    function trigger(next, isSpam) {
      zone = isSpam || next === 'spam' ? 'spam' : next;
      if (zone === 'ear') zone = 'ribbon';
      if (zone === 'skirt') zone = 'body';
      if (['ahoge', 'pat', 'ribbon', 'cheek', 'body', 'spam'].indexOf(zone) < 0) zone = 'body';
      age = 0;
      duration = zone === 'spam' ? 1.85 : zone === 'pat' ? 1.75 : 1.6;
    }

    function forceExpr(exprName, dur, emoteName) {
      zone = 'forced';
      age = 0;
      duration = dur || 2.5;
      p.expr = exprName || 'neutral';
      p.emote = emoteName || 'none';
      p.exprAlpha = 1;
    }

    function step(dt, t, ptrGX, ptrGY, ptrActive, reducedMotion) {
      dt = typeof dt === 'number' && isFinite(dt) ? clamp(dt, 0, 0.05) : 0;
      clock += dt;
      t = typeof t === 'number' && isFinite(t) ? t : clock;
      age += dt;
      idle = ptrActive ? 0 : idle + dt;

      var q = {}, u = age / duration, active = u < 1, motion = reducedMotion ? 0.15 : 1;
      var x = typeof ptrGX === 'number' && isFinite(ptrGX) ? clamp(ptrGX, -1, 1) : 0;
      var y = typeof ptrGY === 'number' && isFinite(ptrGY) ? clamp(ptrGY, -1, 1) : 0;
      var a, b, c, sway, expr = 'neutral', emote = 'none', k, w, z;

      function phase(start, attack, release, end) {
        return smooth((u - start) / (attack - start)) * (1 - smooth((u - release) / (end - release)));
      }

      for (i = 0; i < names.length; i++) q[names[i]] = 0;

      if (!ptrActive) {
        x = idle > 2.0 ? 0.56 * Math.sin(t * 0.67) + 0.18 * Math.sin(t * 1.31) : 0;
        y = idle > 2.0 ? 0.32 * Math.sin(t * 0.53 + 1) : 0;
      }

      q.eyeX = x;
      q.eyeY = y;
      q.angleX = x * 0.72;
      q.angleY = y * 0.56;
      q.bodyAngleX = x * 0.28;
      q.breath = 0.5 + 0.22 * Math.sin(t * 2.25);

      if (active && zone !== 'forced') {
        a = phase(0, 0.07, 0.17, 0.32);
        b = phase(0.16, 0.28, 0.64, 0.80);
        c = phase(0.62, 0.73, 0.88, 1);
        sway = Math.sin(age * 13);

        if (zone === 'ahoge') {
          q.hopY = -0.105 * a + 0.025 * b * Math.sin(age * 19);
          q.ahoge = 1.05 * a - 0.90 * b * Math.cos(age * 24);
          q.shakeX = 0.018 * b * Math.sin(age * 57);
          q.angleY -= 0.45 * a;
          q.earL += 0.6 * a;
          q.earR += 0.6 * a;
          expr = u < 0.48 ? 'wide' : 'happy';
          emote = u < 0.48 ? 'exclaim' : 'spark';
        } else if (zone === 'pat') {
          q.hopY = 0.026 * (a + b);
          q.angleY += 0.38 * (a + b);
          q.angleX += 0.46 * b * Math.sin(age * 9.5);
          q.bodyAngleX += 0.22 * a + 0.26 * b * Math.sin(age * 9.5);
          q.earL -= 0.65 * b * (0.6 + 0.4 * Math.sin(age * 11));
          q.earR -= 0.65 * b * (0.6 - 0.4 * Math.sin(age * 11));
          q.tail += 0.55 * b * Math.sin(age * 18);
          expr = u < 0.24 ? 'happy' : 'shy';
          emote = 'heart';
        } else if (zone === 'ribbon') {
          q.angleX += 0.68 * (a - 0.6 * c);
          q.hopY = -0.092 * phase(0.32, 0.44, 0.54, 0.72);
          q.earL += 0.92 * b * Math.sin(4 * Math.PI * clamp((u - 0.16) / 0.47, 0, 1));
          q.earR -= q.earL;
          q.tail += 0.92 * (b + c) * Math.sin(age * 32);
          q.skirt += 0.45 * b * Math.sin(age * 14);
          expr = u < 0.26 ? 'happy' : 'wink';
          emote = 'spark';
        } else if (zone === 'cheek') {
          q.angleX -= 0.72 * a + 0.28 * b;
          q.bodyAngleX -= 0.32 * a;
          q.squashX += 0.13 * b;
          q.squashY -= 0.09 * b;
          q.angleX += 0.24 * b * Math.sin(age * 11);
          q.earL -= 0.55 * (b + c);
          q.earR -= 0.35 * (b + c);
          expr = u < 0.18 ? 'wide' : 'pout';
          emote = u < 0.18 ? 'exclaim' : 'none';
        } else if (zone === 'body') {
          q.hopY = 0.036 * a - 0.032 * b * Math.abs(sway);
          q.angleY += 0.42 * a;
          q.bodyAngleX += 0.56 * b * sway;
          q.angleX -= 0.38 * b * sway;
          q.skirt += 0.90 * b * (0.7 + 0.3 * sway);
          q.tail += 0.95 * b * Math.sin(age * 33);
          expr = u < 0.28 ? 'happy' : 'laugh';
          emote = 'note';
        } else {
          q.hopY = -0.115 * a + 0.025 * c;
          q.squashX += 0.16 * b;
          q.squashY -= 0.12 * b;
          q.shakeX = 0.024 * b * Math.sin(age * 68);
          q.angleX += 0.58 * b * Math.sin(age * 30);
          q.angleY += 0.34 * c;
          q.earL -= 0.78 * b;
          q.earR -= 0.78 * b;
          expr = u < 0.18 ? 'wide' : u < 0.84 ? 'grumpy' : 'neutral';
          emote = u < 0.18 ? 'exclaim' : u < 0.84 ? 'anger' : 'none';
        }
      } else if (active && zone === 'forced') {
        expr = p.expr;
        emote = p.emote;
        q.tail += 0.6 * Math.sin(t * 14);
        q.skirt += 0.35 * Math.sin(t * 6);
        q.earL += 0.32 * Math.sin(t * 9);
        q.earR -= 0.28 * Math.sin(t * 9);
      }

      twitchWait -= dt;
      twitchAge += dt;
      if (idle > 2.0 && twitchWait <= 0) {
        twitchAge = 0;
        twitchWait = 2.6 + Math.random() * 4.2;
      }
      var tw = twitchAge < 0.5 ? 0.5 * Math.sin(twitchAge * 32) * Math.exp(-twitchAge * 6.5) : 0;
      q.earL += tw;
      q.earR -= tw * 0.45;
      q.ahoge += 0.35 * q.angleX + 0.12 * Math.sin(t * 2.1);
      q.hairSway = -0.48 * q.angleX + 0.24 * Math.sin(t * 2.3);
      q.earL += 0.24 * q.angleX;
      q.earR -= 0.24 * q.angleX;
      q.tail += 0.36 * Math.sin(t * 2.8);
      q.skirt += 0.22 * q.bodyAngleX + 0.10 * Math.sin(t * 1.9);
      q.squashX -= q.hopY * 0.9;
      q.squashY += q.hopY * 0.9;

      for (i = 0; i < names.length; i++) {
        k = names[i];
        if (k === 'blink') continue;
        if (k === 'catchX' || k === 'catchY') {
          q[k] = p[k === 'catchX' ? 'eyeX' : 'eyeY'];
          w = 6.5; z = 0.86;
        } else if (k === 'eyeX' || k === 'eyeY') {
          w = 15.5; z = 0.9;
        } else if (k === 'bodyAngleX') {
          w = 2.8; z = 0.88;
        } else if (k === 'angleX' || k === 'angleY') {
          w = 6.2; z = 0.88;
        } else {
          w = 18; z = 0.52;
        }
        if (k !== 'eyeX' && k !== 'eyeY' && k !== 'catchX' && k !== 'catchY') {
          q[k] *= motion;
        }
        if (k === 'squashX' || k === 'squashY') q[k] += 1;
        spring(k, q[k], w, z, dt);
        p[k] = clamp(
          p[k],
          k === 'hopY' ? -0.12 : (k === 'squashX' || k === 'squashY') ? 0.82 : -1.15,
          k === 'hopY' ? 0.045 : (k === 'squashX' || k === 'squashY') ? 1.18 : 1.15
        );
      }

      if (blinkAge >= 0) {
        blinkAge += dt;
        if (blinkAge >= 0.15) {
          blinkAge = -1;
          blinkWait = doubleBlink ? 0.11 : 2.3 + Math.random() * 3.4;
          doubleBlink = false;
        }
      } else {
        blinkWait -= dt;
        if (blinkWait <= 0) {
          blinkAge = 0;
          doubleBlink = Math.random() < 0.25;
        }
      }
      p.blink = blinkAge < 0 ? 0 : Math.sin(Math.PI * clamp(blinkAge / 0.15, 0, 1));
      if (zone !== 'forced') {
        p.expr = expr;
        p.emote = emote;
      } else if (!active) {
        p.expr = 'neutral';
        p.emote = 'none';
      }
      p.exprAlpha = active ? (zone === 'forced' ? 1 : phase(0, 0.07, 0.88, 1)) : 0;
    }

    return {
      trigger: trigger,
      forceExpr: forceExpr,
      step: step,
      getParams: function () { return p; }
    };
  }

  /* --------------------------------------------------------------------------
     2. GPU WebGL 连续三角网格柔体变形器（零接缝！真正 Live2D 级连续形变）
     -------------------------------------------------------------------------- */
  var MESH_VERT = [
    'attribute vec2 aPos;',
    'attribute vec2 aUv;',
    'varying vec2 vUv;',
    'void main(){',
    '  vUv = aUv;',
    '  gl_Position = vec4(aPos * 2.0 - 1.0, 0.0, 1.0);',
    '  gl_Position.y = -gl_Position.y;',
    '}'
  ].join('\n');

  var MESH_FRAG = [
    'precision mediump float;',
    'varying vec2 vUv;',
    'uniform sampler2D uTex;',
    'void main(){',
    '  gl_FragColor = texture2D(uTex, vUv);',
    '}'
  ].join('\n');

  function createMeshWarper(cols, rows, w, h) {
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var gl = null;
    try {
      gl = canvas.getContext('webgl', {
        alpha: true,
        antialias: true,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true
      });
    } catch (e) {
      gl = null;
    }

    var vc = (cols + 1) * (rows + 1);
    var posData = new Float32Array(vc * 2);
    var uvData = new Float32Array(vc * 2);
    var idxData = new Uint16Array(cols * rows * 6);
    var r, c, ptr = 0, iPtr = 0;
    for (r = 0; r <= rows; r++) {
      for (c = 0; c <= cols; c++) {
        uvData[ptr] = c / cols;
        uvData[ptr + 1] = r / rows;
        posData[ptr] = c / cols;
        posData[ptr + 1] = r / rows;
        ptr += 2;
      }
    }
    for (r = 0; r < rows; r++) {
      for (c = 0; c < cols; c++) {
        var i0 = r * (cols + 1) + c;
        var i1 = i0 + 1;
        var i2 = i0 + (cols + 1);
        var i3 = i2 + 1;
        idxData[iPtr++] = i0; idxData[iPtr++] = i1; idxData[iPtr++] = i2;
        idxData[iPtr++] = i1; idxData[iPtr++] = i3; idxData[iPtr++] = i2;
      }
    }

    function deformGrid(p, rz, t) {
      var k = 0;
      for (var row = 0; row <= rows; row++) {
        var v = row / rows;
        for (var col = 0; col <= cols; col++) {
          var u = col / cols;
          var dx = 0;
          var dy = 0;

          // 1) Head & bangs turn around neck pivot (subtle 2.5D perspective compression!)
          var headW = 1 - smoothstep(rz.headBotY * 0.88, rz.headBotY + 0.14, v);
          var headDx = p.angleX * 0.032 * headW * (0.45 + 0.55 * (1 - v / Math.max(rz.headBotY, 0.01)));
          // Subtle cheek/side yaw squeeze on far edge
          var yawSq = 1 - Math.abs(p.angleX) * 0.045 * headW;
          dx += (u - 0.5) * (yawSq - 1) + headDx;
          // Head pitch nod + gentle tilt shear
          var headTilt = p.angleX * 0.048 * headW;
          dy += p.angleY * 0.018 * headW + (u - 0.5) * headTilt * 0.55;
          dx += (rz.neckY - Math.min(v, rz.neckY)) * headTilt * 0.9;

          // 2) Body sway lagging head (anchored cleanly at feet!)
          var bodyW = 1 - smoothstep(0.55, rz.anchorY, v);
          dx += p.bodyAngleX * 0.022 * bodyW;

          // 3) Ahoge whip spring strictly at top curl
          if (v < rz.ahogeY) {
            var aw = 1 - v / rz.ahogeY;
            aw = aw * aw;
            dx += p.ahoge * 0.042 * aw;
            dy -= Math.abs(p.ahoge) * 0.012 * aw;
          }

          // 4) Independent Whale-Fin Ears perk & flutter!
          var earV = smoothstep(rz.earY0 - 0.03, rz.earY0 + 0.03, v) * (1 - smoothstep(rz.earY1 - 0.02, rz.earY1 + 0.04, v));
          if (earV > 0.01) {
            if (u < rz.earSideX) {
              var ewL = earV * (1 - u / rz.earSideX);
              dy += p.earL * 0.030 * ewL;
              dx -= Math.abs(p.earL) * 0.010 * ewL;
            } else if (u > 1 - rz.earSideX) {
              var ewR = earV * ((u - (1 - rz.earSideX)) / rz.earSideX);
              dy += p.earR * 0.030 * ewR;
              dx += Math.abs(p.earR) * 0.010 * ewR;
            }
          }

          // 5) Flowing phase-delayed long hair wave (side edges sway gracefully!)
          var hairV = smoothstep(rz.hairY0, rz.hairY0 + 0.08, v) * (1 - smoothstep(rz.hairY1 - 0.08, rz.hairY1 + 0.04, v));
          var hairEdge = smoothstep(0.14, 0.36, Math.abs(u - 0.5));
          if (hairV * hairEdge > 0.01) {
            var phase = Math.sin(t * 2.1 - v * 6.5);
            dx += (p.hairSway * 0.022 + phase * 0.008) * hairV * hairEdge;
            dy += Math.cos(t * 1.9 - v * 5.0) * 0.004 * hairV * hairEdge;
          }

          // 6) Dress / Skirt joyful lift & sway on curtsy / dance!
          var skirtV = smoothstep(rz.skirtY0, rz.skirtY0 + 0.09, v) * (1 - smoothstep(rz.skirtY1 - 0.05, rz.skirtY1 + 0.04, v));
          if (skirtV > 0.01) {
            dx += (u - 0.5) * p.skirt * 0.065 * skirtV + p.skirt * 0.016 * Math.sin(t * 3.0) * skirtV;
            dy -= Math.abs(p.skirt) * 0.012 * skirtV * (0.4 + hairEdge * 0.6);
          }

          // 7) Whale Tail smooth curved arc wag on lower right (legs stay 100% anchored!)
          var tailV = smoothstep(rz.tailY0, rz.tailY0 + 0.06, v) * (1 - smoothstep(rz.tailY1 - 0.04, rz.tailY1 + 0.04, v));
          var tailU = smoothstep(rz.tailX0 - 0.03, rz.tailX0 + 0.09, u);
          if (tailV * tailU > 0.005) {
            var tw = tailV * tailU;
            dy += p.tail * 0.052 * tw;
            dx += p.tail * 0.024 * tw * (0.5 + 0.5 * Math.cos(t * 3.2));
          }

          // 8) Chest breathing lift & subtle horizontal expansion
          var chestV = 1 - smoothstep(0.05, 0.72, v);
          dy -= (p.breath - 0.5) * 0.018 * chestV;
          dx += (u - 0.5) * (p.breath - 0.5) * 0.016 * smoothstep(0.18, 0.34, v) * (1 - smoothstep(0.36, 0.58, v));

          // 9) Feet-pivoted squash/stretch + hop + angry shake
          var fx = (u + dx - 0.5) * p.squashX + 0.5 + p.shakeX;
          var fy = (v + dy - rz.anchorY) * p.squashY + rz.anchorY + p.hopY;

          // Padding margin inside texture canvas so head/ahoge/hop never clip!
          posData[k] = 0.06 + fx * 0.88;
          posData[k + 1] = 0.07 + fy * 0.87;
          k += 2;
        }
      }
    }

    if (gl) {
      var prog = gl.createProgram();
      var ok = Boolean(prog);
      if (ok) {
        var vs = gl.createShader(gl.VERTEX_SHADER);
        var fs = gl.createShader(gl.FRAGMENT_SHADER);
        gl.shaderSource(vs, MESH_VERT); gl.compileShader(vs);
        gl.shaderSource(fs, MESH_FRAG); gl.compileShader(fs);
        if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS) || !gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
          ok = false;
        } else {
          gl.attachShader(prog, vs); gl.attachShader(prog, fs);
          gl.linkProgram(prog);
          if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) ok = false;
        }
      }
      if (ok) {
        gl.useProgram(prog);
        var aPos = gl.getAttribLocation(prog, 'aPos');
        var aUv = gl.getAttribLocation(prog, 'aUv');
        var posBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, posData, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

        var uvBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
        gl.bufferData(gl.ARRAY_BUFFER, uvData, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(aUv);
        gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 0, 0);

        var idxBuf = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idxData, gl.STATIC_DRAW);

        var tex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.uniform1i(gl.getUniformLocation(prog, 'uTex'), 0);
        gl.clearColor(0, 0, 0, 0);
        gl.viewport(0, 0, canvas.width, canvas.height);

        return {
          kind: 'webgl-mesh',
          canvas: canvas,
          draw: function (srcCanvas, params, rigZones, t) {
            deformGrid(params, rigZones, t);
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

    // Smooth Canvas2D fallback if WebGL context limit hit
    var ctx = canvas.getContext('2d');
    return {
      kind: '2d-fallback',
      canvas: canvas,
      draw: function (srcCanvas, params, rz) {
        if (!ctx) return;
        ctx.clearRect(0, 0, w, h);
        ctx.save();
        ctx.translate(w * (0.5 + params.shakeX + params.bodyAngleX * 0.025), h * rz.anchorY + h * params.hopY);
        ctx.rotate(params.angleX * 0.055);
        ctx.scale(params.squashX, params.squashY);
        ctx.translate(-w * 0.5, -h * rz.anchorY);
        ctx.drawImage(srcCanvas, w * 0.06, h * 0.07, w * 0.88, h * 0.87);
        ctx.restore();
      }
    };
  }

  /* --------------------------------------------------------------------------
     3. 角色 Live2D 实例（12 格斜角表情 + 滞后星光高光虹膜追踪 + 三角网格变形）
     -------------------------------------------------------------------------- */
  function createRigInstance(charKey) {
    var spec = CHAR_SPECS[charKey];
    var comp = document.createElement('canvas');
    comp.width = spec.w;
    comp.height = spec.h;
    var cctx = comp.getContext('2d');

    var meshW = Math.round(spec.w * 1.14);
    var meshH = Math.round(spec.h * 1.14);
    var warper = createMeshWarper(18, 26, meshW, meshH);
    var choreo = createChoreographyController();

    function drawAtlasCell(ctx, faceImg, cellName, dx, dy, dw, dh) {
      var pos = EXPR_CELL[cellName] || EXPR_CELL.neutral;
      ctx.drawImage(faceImg, pos[0] * spec.faceW, pos[1] * spec.faceH, spec.faceW, spec.faceH, dx, dy, dw, dh);
    }

    function drawReactionEmotes(ctx, sp, p, t) {
      var kind = p.emote;
      if (!kind || kind === 'none') return;
      var alpha = clamp(p.exprAlpha * 1.35, 0, 1);
      if (alpha <= 0.05) return;
      ctx.save();
      ctx.globalAlpha = alpha;
      var bx = sp.faceX + sp.faceW + (sp.id === 'full' ? 24 : 32);
      var by = sp.faceY + (sp.id === 'full' ? -6 : -26) + Math.sin(t * 7.0) * 6;
      var sc = sp.id === 'full' ? 1.15 : 1.75;
      ctx.translate(bx, by);
      ctx.scale(sc, sc);
      if (kind === 'heart') {
        ctx.fillStyle = '#f46a82';
        ctx.beginPath();
        ctx.moveTo(0, 7);
        ctx.bezierCurveTo(-13, -4, -13, -17, 0, -9);
        ctx.bezierCurveTo(13, -17, 13, -4, 0, 7);
        ctx.fill();
        ctx.fillStyle = '#ff9aad';
        ctx.beginPath();
        ctx.arc(-5, -8, 2.5, 0, Math.PI * 2);
        ctx.fill();
      } else if (kind === 'spark' || kind === 'note') {
        ctx.fillStyle = kind === 'spark' ? '#23ad98' : '#0b8778';
        ctx.rotate(Math.sin(t * 5.2) * 0.25);
        var rs = 13;
        ctx.beginPath();
        for (var i = 0; i < 8; i++) {
          var rad = (i % 2 === 0) ? rs : rs * 0.34;
          var ang = (Math.PI * i) / 4;
          if (i === 0) ctx.moveTo(Math.cos(ang) * rad, Math.sin(ang) * rad);
          else ctx.lineTo(Math.cos(ang) * rad, Math.sin(ang) * rad);
        }
        ctx.closePath();
        ctx.fill();
      } else if (kind === 'anger') {
        ctx.strokeStyle = '#e05a47';
        ctx.lineWidth = 4.2;
        ctx.lineCap = 'round';
        var aR = 10;
        ctx.beginPath();
        ctx.moveTo(-aR, -aR * 0.35); ctx.quadraticCurveTo(-aR * 0.2, -aR * 0.2, -aR * 0.35, -aR);
        ctx.moveTo(aR, -aR * 0.35); ctx.quadraticCurveTo(aR * 0.2, -aR * 0.2, aR * 0.35, -aR);
        ctx.moveTo(-aR, aR * 0.35); ctx.quadraticCurveTo(-aR * 0.2, aR * 0.2, -aR * 0.35, aR);
        ctx.moveTo(aR, aR * 0.35); ctx.quadraticCurveTo(aR * 0.2, aR * 0.2, aR * 0.35, aR);
        ctx.stroke();
      } else if (kind === 'exclaim') {
        ctx.fillStyle = '#0b8778';
        ctx.fillRect(-3.2, -19, 6.4, 13.5);
        ctx.beginPath();
        ctx.arc(0, 2.5, 3.6, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    var rig = {
      charKey: charKey,
      spec: spec,
      canvas: warper.canvas,
      meshKind: warper.kind,
      choreo: choreo,
      clicks: [],
      render: function (t) {
        var asset = state.assets[charKey];
        if (!asset || !asset.base || !cctx) return false;
        var p = choreo.getParams();
        var W = spec.w, H = spec.h;
        cctx.clearRect(0, 0, W, H);
        cctx.drawImage(asset.base, 0, 0, W, H);

        if (asset.face) {
          var fx = spec.faceX, fy = spec.faceY, fw = spec.faceW, fh = spec.faceH;
          var isClosedExpr = (p.expr === 'happy' || p.expr === 'laugh' || p.expr === 'shy' || p.expr === 'grumpy');

          if (isClosedExpr || p.expr === 'wink') {
            drawAtlasCell(cctx, asset.face, p.expr, fx, fy, fw, fh);
          } else if (p.blink > 0.72) {
            drawAtlasCell(cctx, asset.face, 'blink', fx, fy, fw, fh);
          } else {
            // 1) Sclera plate (crisp original lashes + bangs intact!)
            drawAtlasCell(cctx, asset.face, 'sclera', fx, fy, fw, fh);
            // 2) Live mouse-tracking irises + lagging sparkling white catchlight glint!
            var iPos = EXPR_CELL.irises;
            var isx = iPos[0] * fw;
            var isy = iPos[1] * fh;
            for (var ei = 0; ei < spec.eyes.length; ei++) {
              var em = spec.eyes[ei];
              var gx = p.eyeX * em.maxX;
              var gy = p.eyeY * em.maxY;
              var cx_e = fx + em.cx;
              var cy_e = fy + em.cy;
              var rad = (em.tilt || 0) * Math.PI / 180;
              cctx.save();
              cctx.translate(cx_e, cy_e);
              cctx.rotate(rad);
              cctx.beginPath();
              cctx.ellipse(0, 0, em.rx, em.ry, 0, 0, Math.PI * 2);
              cctx.clip();
              cctx.rotate(-rad);
              cctx.translate(-cx_e, -cy_e);
              // Draw iris shifted by fast eye spring
              cctx.drawImage(
                asset.face,
                isx + em.cx - em.rx - 4,
                isy + em.cy - em.ry - 4,
                (em.rx + 4) * 2,
                (em.ry + 4) * 2,
                cx_e - em.rx - 4 + gx,
                cy_e - em.ry - 4 + gy,
                (em.rx + 4) * 2,
                (em.ry + 4) * 2
              );
              // Draw sparkling catchlight glint lagging slightly behind iris for vivid anime life!
              var glX = cx_e + em.glintX + p.catchX * (em.maxX * 0.65);
              var glY = cy_e + em.glintY + p.catchY * (em.maxY * 0.65);
              cctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
              cctx.beginPath();
              cctx.arc(glX, glY, em.glintR, 0, Math.PI * 2);
              cctx.fill();
              // Secondary tiny sparkle dot at lower-right opposite corner
              cctx.fillStyle = 'rgba(220, 248, 255, 0.85)';
              cctx.beginPath();
              cctx.arc(cx_e - em.glintX * 0.9 + gx * 0.8, cy_e - em.glintY * 0.9 + gy * 0.8, em.glintR * 0.42, 0, Math.PI * 2);
              cctx.fill();
              cctx.restore();
            }
            // 3) Pout / Wide brows & mouth overlaid cleanly over live tracking eyes!
            if (p.expr === 'pout') {
              var pp = EXPR_CELL.pout;
              cctx.drawImage(asset.face, pp[0] * fw, pp[1] * fh, fw, fh * 0.25, fx, fy, fw, fh * 0.25);
              cctx.drawImage(asset.face, pp[0] * fw, pp[1] * fh + fh * 0.60, fw, fh * 0.40, fx, fy + fh * 0.60, fw, fh * 0.40);
            } else if (p.expr === 'wide') {
              var wp = EXPR_CELL.wide;
              cctx.drawImage(asset.face, wp[0] * fw, wp[1] * fh + fh * 0.60, fw, fh * 0.40, fx, fy + fh * 0.60, fw, fh * 0.40);
            }
            // 4) Soft half-blink transition
            if (p.blink > 0.08) {
              cctx.save();
              cctx.globalAlpha = clamp(p.blink * 1.15, 0, 1);
              drawAtlasCell(cctx, asset.face, 'blink', fx, fy, fw, fh);
              cctx.restore();
            }
          }
        }

        drawReactionEmotes(cctx, spec, p, t);
        warper.draw(comp, p, spec.rig, t);
        return true;
      }
    };
    return rig;
  }

  /* --------------------------------------------------------------------------
     4. VibeAI 同款全屏 WebGL 胶囊点阵着色器（含 alpha:true 防黑屏 + 眼神清晰增强）
     -------------------------------------------------------------------------- */
  var VERT_SRC = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';
  var FRAG_SRC = [
    'precision mediump float;',
    'uniform vec2 uRes,uFine,uCoarse;',
    'uniform float uDpr,uTime,uLevel,uFigOn;',
    'uniform vec3 uPointer;',
    'uniform vec3 uRip[3];',
    'uniform vec4 uFig,uCrop,uCalm;',
    'uniform sampler2D uTex;',
    'const vec3 BG=vec3(.957,.976,.969);',
    'const vec3 MINT=vec3(.043,.56,.5);',
    'const vec3 AQUA=vec3(.36,.74,.67);',
    'const vec3 WARM=vec3(.91,.6,.55);',
    'float box(vec2 p,vec2 b,float r){vec2 q=abs(p)-b+r;return length(max(q,0.))+min(max(q.x,q.y),0.)-r;}',
    'float ripple(vec2 c){',
    '  float s=0.;',
    '  for(int i=0;i<3;i++){',
    '    vec3 r=uRip[i];',
    '    if(r.z<0.)continue;',
    '    float b=(length(c-r.xy)-r.z*620.*uDpr)/(52.*uDpr);',
    '    s+=exp(-b*b)*pow(max(1.-r.z/1.25,0.),1.7);',
    '  }',
    '  return min(s,1.);',
    '}',
    'vec4 figureAt(vec2 c,out vec2 f){',
    '  f=(c-uFig.xy)/max(uFig.zw,vec2(1.));',
    '  if(f.x<0.||f.x>1.||f.y<0.||f.y>1.)return vec4(0.);',
    '  vec2 uv=uCrop.xy+f*uCrop.zw;',
    '  vec2 o=uFine*.44/max(uFig.zw,vec2(1.))*uCrop.zw;',
    '  vec4 m=texture2D(uTex,uv);',
    '  vec4 n=(texture2D(uTex,uv+vec2(o.x,0.))+texture2D(uTex,uv-vec2(o.x,0.))+texture2D(uTex,uv+vec2(0.,o.y))+texture2D(uTex,uv-vec2(0.,o.y)))*.25;',
    '  float al=m.a*.54+n.a*.46;',
    '  vec3 sharp=clamp(m.rgb+(m.rgb-n.rgb)*1.38,vec3(0.),vec3(max(al,m.a)));',
    '  vec4 s=vec4(mix(sharp,(m.rgb+n.rgb)*.5,.12),al);',
    '  return s*smoothstep(0.,.02,f.x)*smoothstep(1.,.98,f.x)*smoothstep(.995,.86,f.y);',
    '}',
    'void main(){',
    '  vec2 p=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y);',
    '  vec2 cc=(floor(p/uCoarse)+.5)*uCoarse;',
    '  vec2 ff;',
    '  vec4 behind=figureAt(cc,ff);',
    '  float cover=smoothstep(.04,.42,behind.a)*uFigOn;',
    '  vec2 css=cc/uDpr;',
    '  float h=max(uRes.y/uDpr,1.);',
    '  float top=pow(clamp(1.-css.y/h,0.,1.),2.3);',
    '  float wave=.5+.5*sin(css.x*.0062-uTime*.2+sin(css.y*.0048+uTime*.14)*1.9);',
    '  vec2 d=(cc-uPointer.xy)/(235.*uDpr);',
    '  float glow=uPointer.z*exp(-dot(d,d));',
    '  float rip=ripple(cc);',
    '  vec2 fc=(cc-(uFig.xy+uFig.zw*vec2(.5,.56)))/max(uFig.zw*vec2(.76,.88),vec2(1.));',
    '  float hole=uFigOn*smoothstep(1.,.42,length(fc));',
    '  vec2 cd=max(abs(cc-(uCalm.xy+uCalm.zw*.5))-uCalm.zw*.5,vec2(0.));',
    '  float calm=smoothstep(120.*uDpr,0.,length(cd));',
    '  float energy=uLevel*(.055+.27*top*(.5+.5*wave)+.05*wave)*(1.-hole*.86)*(1.-calm*.78)+(glow*.44*(.42+.58*uLevel)+rip*.6)*(1.-calm*.62);',
    '  energy*=1.-cover;',
    '  float barD=box(p-cc,vec2(uCoarse.x*.33,uCoarse.y*.43),uCoarse.x*.24);',
    '  float bar=1.-smoothstep(-.6*uDpr,.6*uDpr,barD);',
    '  vec3 tint=mix(AQUA,MINT,clamp(.25+top*.5+glow*.9+wave*.15,0.,1.));',
    '  tint=mix(tint,WARM,rip*.42);',
    '  vec3 col=mix(BG,tint,bar*clamp(energy,0.,.96));',
    '  vec2 fine=(floor(p/uFine)+.5)*uFine;',
    '  vec2 f;',
    '  vec4 fig=figureAt(fine,f);',
    '  if(fig.a>.05&&uFigOn>.001){',
    '    vec3 rgb=fig.rgb/max(fig.a,.001);',
    '    rgb=clamp((rgb-.5)*1.12+.5,0.,1.);',
    '    float lum=dot(rgb,vec3(.299,.587,.114));',
    '    float spread=max(rgb.r,max(rgb.g,rgb.b))-min(rgb.r,min(rgb.g,rgb.b));',
    '    float warm=smoothstep(.015,.07,rgb.r-rgb.b);',
    '    float mapped=mix(.14,.92,pow(lum,1.2))+warm*.05;',
    '    float gain=mix(1.,1.62,smoothstep(.06,.2,spread));',
    '    rgb=clamp(vec3(mapped)+(rgb-lum)*gain,0.,1.);',
    '    rgb*=mix(vec3(1.),vec3(.86,.92,.93),smoothstep(.74,.98,lum)*(1.-smoothstep(.05,.16,spread))*(1.-warm));',
    '    rgb=floor(rgb*16.+.5)/16.;',
    '    vec2 gd=(fine-uPointer.xy)/(120.*uDpr);',
    '    float g=uPointer.z*exp(-dot(gd,gd));',
    '    float fr=ripple(fine);',
    '    rgb=mix(rgb,mix(rgb,MINT,.5),g*.14);',
    '    rgb=mix(rgb,WARM,fr*.55);',
    '    float hh=uFine.y*.5*(.5+.44*min(fig.a*1.2,1.));',
    '    float sl=1.-smoothstep(-.55*uDpr,.55*uDpr,box(p-fine,vec2(uFine.x*.40,hh),uFine.x*.34));',
    '    col=mix(col,rgb,sl*min(fig.a*1.28,1.)*uFigOn);',
    '  }',
    '  gl_FragColor=vec4(col,1.);',
    '}'
  ].join('\n');

  function createWebGLBoard() {
    var canvas = el('canvas', 'oak-dot-board');
    canvas.setAttribute('aria-hidden', 'true');
    if (document.body.firstChild) document.body.insertBefore(canvas, document.body.firstChild);
    else document.body.appendChild(canvas);

    var gl = null;
    try {
      gl = canvas.getContext('webgl', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance'
      });
    } catch (e) { gl = null; }

    if (gl) {
      var prog = gl.createProgram();
      var ok = Boolean(prog);
      if (ok) {
        var vs = gl.createShader(gl.VERTEX_SHADER);
        var fs = gl.createShader(gl.FRAGMENT_SHADER);
        gl.shaderSource(vs, VERT_SRC); gl.compileShader(vs);
        gl.shaderSource(fs, FRAG_SRC); gl.compileShader(fs);
        if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS) || !gl.getShaderParameter(fs, gl.COMPILE_STATUS)) ok = false;
        else {
          gl.attachShader(prog, vs); gl.attachShader(prog, fs);
          gl.bindAttribLocation(prog, 0, 'a'); gl.linkProgram(prog);
          if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) ok = false;
        }
      }
      if (ok) {
        gl.useProgram(prog);
        var buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        var tex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        var names = ['uRes', 'uFine', 'uCoarse', 'uDpr', 'uTime', 'uLevel', 'uFigOn', 'uPointer', 'uRip', 'uFig', 'uCrop', 'uCalm', 'uTex'];
        var u = {};
        for (var i = 0; i < names.length; i++) u[names[i]] = gl.getUniformLocation(prog, names[i]);
        gl.uniform1i(u.uTex, 0);
        var ripArr = new Float32Array(9);
        var lastOpts = null;
        var api = {
          kind: 'webgl',
          canvas: canvas,
          dpr: 1, w: 1, h: 1,
          resize: function () {
            var dpr = Math.min(window.devicePixelRatio || 1, 2);
            var w = Math.max(1, window.innerWidth || 1280);
            var h = Math.max(1, window.innerHeight || 720);
            if (api.w === w && api.h === h && api.dpr === dpr) return;
            api.w = w; api.h = h; api.dpr = dpr;
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
            gl.viewport(0, 0, canvas.width, canvas.height);
            if (lastOpts) api.draw(lastOpts);
          },
          upload: function (srcCanvas) {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, srcCanvas);
          },
          draw: function (opts) {
            lastOpts = opts;
            var dpr = api.dpr;
            var crop = opts.crop || [0, 0, 1, 1];
            gl.uniform2f(u.uRes, canvas.width, canvas.height);
            gl.uniform2f(u.uFine, opts.fineX * dpr, opts.fineY * dpr);
            gl.uniform2f(u.uCoarse, opts.coarseX * dpr, opts.coarseY * dpr);
            gl.uniform1f(u.uDpr, dpr);
            gl.uniform1f(u.uTime, opts.time);
            gl.uniform1f(u.uLevel, opts.level);
            gl.uniform1f(u.uFigOn, opts.figOn);
            gl.uniform3f(u.uPointer, opts.px * dpr, opts.py * dpr, opts.pAmt);
            gl.uniform4f(u.uFig, opts.fig.x * dpr, opts.fig.y * dpr, opts.fig.w * dpr, opts.fig.h * dpr);
            gl.uniform4f(u.uCrop, crop[0], crop[1], crop[2], crop[3]);
            gl.uniform4f(u.uCalm, opts.calm.x * dpr, opts.calm.y * dpr, opts.calm.w * dpr, opts.calm.h * dpr);
            for (var k = 0; k < 3; k++) {
              var rp = state.ripples[k];
              ripArr[k * 3] = rp ? rp.x : 0;
              ripArr[k * 3 + 1] = rp ? rp.y : 0;
              ripArr[k * 3 + 2] = rp ? rp.age : -1;
            }
            gl.uniform3fv(u.uRip, ripArr);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.flush();
          }
        };
        api.resize();
        return api;
      }
    }

    var ctx = canvas.getContext('2d');
    var fb = {
      kind: '2d',
      canvas: canvas,
      dpr: 1, w: 1, h: 1,
      resize: function () {
        var dpr = Math.min(window.devicePixelRatio || 1, 2);
        var w = Math.max(1, window.innerWidth || 1280);
        var h = Math.max(1, window.innerHeight || 720);
        if (fb.w === w && fb.h === h && fb.dpr === dpr) return;
        fb.w = w; fb.h = h; fb.dpr = dpr;
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      },
      upload: function () {},
      draw: function (opts) {
        if (!ctx) return;
        ctx.setTransform(fb.dpr, 0, 0, fb.dpr, 0, 0);
        ctx.fillStyle = '#f4f9f7';
        ctx.fillRect(0, 0, fb.w, fb.h);
        for (var y = 0; y < fb.h; y += 20) {
          var top = Math.pow(clamp(1 - y / fb.h, 0, 1), 2.1);
          for (var x = 0; x < fb.w; x += 12) {
            var wave = 0.5 + 0.5 * Math.sin(x * 0.008 - opts.time * 0.25);
            ctx.fillStyle = 'rgba(11,135,120,' + clamp(0.05 + 0.16 * top * wave, 0.03, 0.35).toFixed(3) + ')';
            ctx.fillRect(x, y, 4, 11);
          }
        }
      }
    };
    fb.resize();
    return fb;
  }

  /* --------------------------------------------------------------------------
     5. 舞台挂载与交互区域分发
     -------------------------------------------------------------------------- */
  function elevateStaticContainers() {
    var nodes = document.querySelectorAll('header, main, section, footer, .nav-wrap, .wrap, .shell, .app-shell, #console, #login-panel');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n || n.id === 'dock-tile') continue;
      if (window.getComputedStyle(n).position === 'static') n.classList.add('oak-content-layer');
    }
  }

  function detectZone(spec, nx, ny) {
    for (var i = 0; i < spec.zones.length; i++) {
      var z = spec.zones[i];
      if (nx >= z.x0 && nx <= z.x1 && ny >= z.y0 && ny <= z.y1) {
        if (z.edgeOnly && nx >= z.edgeOnly && nx <= 1 - z.edgeOnly) continue;
        return z;
      }
    }
    return spec.zones[spec.zones.length - 1];
  }

  function mountStage(host) {
    if (!host || host.dataset.oakStageMounted === '1') return null;
    host.dataset.oakStageMounted = '1';
    host.classList.add('oak-stage-host');

    var isHero = host.classList.contains('hero-stage');
    var charKey = isHero ? 'full' : 'chibi';
    var rig = createRigInstance(charKey);

    var legacy = host.querySelectorAll('canvas, .stage-cap, .stage-art');
    for (var li = 0; li < legacy.length; li++) {
      var ln = legacy[li];
      if (ln.tagName === 'CANVAS') ln.classList.add('oak-legacy-canvas');
      else if (ln.classList.contains('stage-art')) {
        ln.style.pointerEvents = 'none';
        ln.setAttribute('tabindex', '-1');
      }
    }

    var canvas = el('canvas', 'oak-mascot-canvas');
    canvas.setAttribute('role', 'button');
    canvas.setAttribute('tabindex', '0');
    canvas.setAttribute('aria-label', isHero ? '大肥鱼互动立绘，移动鼠标看眼神跟随，点击呆毛/耳鳍/头顶/脸颊/裙摆触发不同动作与表情' : 'Q版女仆大肥鱼，移动鼠标眼神跟随，点击触发可爱互动');
    host.appendChild(canvas);
    var vctx = canvas.getContext('2d');

    var chip = null, labelArt = null, labelPixel = null;
    if (isHero) {
      chip = el('button', 'oak-mode-chip');
      chip.type = 'button';
      chip.setAttribute('aria-label', '切换原画或点阵显示');
      chip.appendChild(el('span', 'oak-mode-chip-dot'));
      labelArt = el('span', 'oak-mode-chip-label', '原画');
      var sep = el('span', 'oak-mode-chip-sep', '/');
      sep.setAttribute('aria-hidden', 'true');
      labelPixel = el('span', 'oak-mode-chip-label', '点阵');
      chip.appendChild(labelArt);
      chip.appendChild(sep);
      chip.appendChild(labelPixel);
      host.appendChild(chip);
    }

    var bubble = el('div', 'oak-stage-bubble');
    bubble.hidden = true;
    bubble.setAttribute('role', 'status');
    bubble.setAttribute('aria-live', 'polite');
    host.appendChild(bubble);

    var stage = {
      host: host,
      canvas: canvas,
      vctx: vctx,
      isHero: isHero,
      charKey: charKey,
      rig: rig,
      chip: chip,
      bubble: bubble,
      bubbleTimer: { id: 0 },
      figRect: { x: 0, y: 0, w: 0, h: 0 },
      lastCrop: [0, 0, 1, 1],
      localW: 1, localH: 1, dpr: 1,
      visible: false
    };

    function syncChip() {
      if (!chip) return;
      var isPixel = state.mode === 'pixel';
      chip.setAttribute('aria-pressed', isPixel ? 'true' : 'false');
      labelArt.classList.toggle('is-active', !isPixel);
      labelPixel.classList.toggle('is-active', isPixel);
    }
    syncChip();

    function resizeLocal() {
      var r = host.getBoundingClientRect();
      var w = Math.max(1, Math.round(r.width));
      var h = Math.max(1, Math.round(r.height));
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (stage.localW === w && stage.localH === h && stage.dpr === dpr) return;
      stage.localW = w; stage.localH = h; stage.dpr = dpr;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    function computeDrawRect(boxW, boxH) {
      var spec = rig.spec;
      var pad = Math.min(boxW, boxH) * spec.rig.padRatio;
      var bot = spec.rig.bottomReserve;
      var aw = Math.max(40, boxW - pad * 2);
      var ah = Math.max(40, boxH - pad - bot);
      var useBust = isHero && state.mode === 'pixel';
      var cropH = useBust ? 0.62 : 1.0;
      var aspect = rig.canvas.width / (rig.canvas.height * cropH);
      var dw = aw;
      var dh = dw / aspect;
      if (dh > ah) { dh = ah; dw = dh * aspect; }
      return {
        lx: (boxW - dw) * 0.5,
        ly: pad + (ah - dh) * 0.5,
        w: dw,
        h: dh,
        crop: [0, 0, 1, cropH]
      };
    }

    function speak(text, isSpam) {
      var r = host.getBoundingClientRect();
      bubble.style.left = isHero ? '50%' : '52%';
      bubble.style.right = 'auto';
      bubble.style.top = (isHero && r.top < 78) ? '6px' : '-10px';
      bubble.style.transform = (isHero && r.top < 78) ? 'translate(-50%, 0)' : 'translate(-50%, -100%)';
      showBubbleEl(bubble, text, Boolean(isSpam), stage.bubbleTimer, isSpam ? 3600 : 3200);
    }

    function handleInteract(clientX, clientY) {
      var r = host.getBoundingClientRect();
      var cx = (typeof clientX === 'number') ? clientX : (r.left + r.width * 0.5);
      var cy = (typeof clientY === 'number') ? clientY : (r.top + r.height * 0.25);
      var fr = stage.figRect;
      var cropH = (stage.lastCrop && stage.lastCrop[3]) || 1.0;
      var nx = fr.w > 10 ? clamp(((cx - fr.x) / fr.w - 0.06) / 0.88, 0, 1) : 0.5;
      var ny = fr.h > 10 ? clamp((((cy - fr.y) / fr.h) * cropH - 0.07) / 0.87, 0, 1) : 0.3;

      var now = Date.now();
      rig.clicks.push(now);
      while (rig.clicks.length && now - rig.clicks[0] > SPAM_WINDOW) rig.clicks.shift();
      var isSpam = rig.clicks.length >= SPAM_COUNT;
      pushRipple(cx, cy);

      if (isSpam) {
        rig.clicks.length = 0;
        rig.choreo.trigger('spam', true);
        speak(SPAM_LINES[state.spamCursor++ % SPAM_LINES.length], true);
      } else {
        var zone = detectZone(rig.spec, nx, ny);
        rig.choreo.trigger(zone.name, false);
        speak(zone.lines[state.lineCursor++ % zone.lines.length], false);
      }
    }

    if (chip) {
      chip.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var next = state.mode === 'pixel' ? 'art' : 'pixel';
        setMode(next);
        rig.choreo.trigger('ribbon', false);
        speak(next === 'pixel' ? '已切换至 VibeAI 同款 WebGL 点阵！' : '已切换至高清原画 Live2D 互动！', false);
      });
    }

    canvas.addEventListener('click', function (ev) {
      ev.stopPropagation();
      handleInteract(ev.clientX, ev.clientY);
    });
    canvas.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); handleInteract(); }
    });

    stage.syncChip = syncChip;
    stage.resizeLocal = resizeLocal;
    stage.computeDrawRect = computeDrawRect;
    stage.speak = speak;

    loadCharAssets(charKey, function () {
      resizeLocal();
      rig.render(state.time);
    });
    return stage;
  }

  /* --------------------------------------------------------------------------
     6. 悬浮 / 内嵌可爱 Q 版大肥鱼 Dock
     -------------------------------------------------------------------------- */
  function createMenuItem(label, tag, onClick, href) {
    var item = el(href ? 'a' : 'button', 'oak-dock-menu-item');
    item.setAttribute('role', 'menuitem');
    if (href) item.href = href;
    else item.type = 'button';
    item.appendChild(el('span', '', label));
    if (tag) item.appendChild(el('span', 'oak-dock-menu-tag', tag));
    if (onClick) item.addEventListener('click', onClick);
    return item;
  }

  function mountDock(container, isSubpage) {
    if (!container || container.dataset.oakDockMounted === '1') return null;
    container.dataset.oakDockMounted = '1';

    var rig = createRigInstance('chibi');
    var host = el('div', 'oak-dock-host');
    var canvas = el('canvas', 'oak-dock-canvas');
    canvas.setAttribute('role', 'button');
    canvas.setAttribute('tabindex', '0');
    canvas.setAttribute('aria-label', 'Q版大肥鱼快捷菜单');
    canvas.setAttribute('aria-expanded', 'false');
    host.appendChild(canvas);

    var bubble = el('div', 'oak-dock-bubble');
    bubble.hidden = true;
    bubble.setAttribute('role', 'status');
    bubble.setAttribute('aria-live', 'polite');

    var menu = el('div', 'oak-dock-menu');
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    menu.appendChild(el('div', 'oak-dock-menu-head', '大肥鱼快捷导航'));

    function closeMenu() {
      menu.hidden = true;
      menu.classList.remove('is-open');
      canvas.setAttribute('aria-expanded', 'false');
    }
    function scrollToTop() {
      closeMenu();
      window.scrollTo({ top: 0, behavior: state.reduced ? 'auto' : 'smooth' });
    }

    menu.appendChild(createMenuItem('回到顶部', 'Top', scrollToTop));
    var modeBtn = createMenuItem('切换原画 / 点阵', state.mode === 'pixel' ? '点阵' : '原画', function () {
      var next = state.mode === 'pixel' ? 'art' : 'pixel';
      setMode(next);
      rig.choreo.trigger('ribbon', false);
      speak(next === 'pixel' ? '点阵模式已启用！' : '高清原画已启用！', false);
      closeMenu();
    });
    var modeTagEl = modeBtn.querySelector('.oak-dock-menu-tag');
    menu.appendChild(modeBtn);

    if (isSubpage) menu.appendChild(createMenuItem('控制台主页', '/', closeMenu, '/'));
    else {
      menu.appendChild(createMenuItem('多端枢纽', '/channels', closeMenu, '/channels'));
      menu.appendChild(createMenuItem('记忆观测台', '/memory-studio', closeMenu, '/memory-studio'));
    }

    if (isSubpage) {
      var miniTop = el('button', 'oak-mini-top', '↑');
      miniTop.type = 'button';
      miniTop.setAttribute('aria-label', '回到顶部');
      miniTop.addEventListener('click', scrollToTop);
      container.appendChild(miniTop);
      var syncTop = function () { miniTop.classList.toggle('is-shown', (window.scrollY || 0) > 220); };
      window.addEventListener('scroll', syncTop, { passive: true });
      syncTop();
    }

    container.appendChild(bubble);
    container.appendChild(menu);
    container.appendChild(host);

    var ctx = canvas.getContext('2d');
    var bubbleTimer = { id: 0 };
    function speak(text, isSpam) { showBubbleEl(bubble, text, Boolean(isSpam), bubbleTimer, 3000); }

    function drawDock() {
      if (!ctx || !state.assets.chibi.base) return;
      var rect = host.getBoundingClientRect();
      var w = Math.max(46, Math.round(rect.width || 58));
      var h = Math.max(46, Math.round(rect.height || 58));
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      var aspect = rig.canvas.width / rig.canvas.height;
      var dw = w - 2, dh = dw / aspect;
      if (dh > h - 2) { dh = h - 2; dw = dh * aspect; }
      ctx.drawImage(rig.canvas, (w - dw) * 0.5, (h - dh) * 0.5, dw, dh);
    }

    function toggleMenu() {
      var opening = menu.hidden;
      menu.hidden = !opening;
      menu.classList.toggle('is-open', opening);
      canvas.setAttribute('aria-expanded', opening ? 'true' : 'false');
      rig.choreo.trigger(opening ? 'pat' : 'body', false);
      if (opening) speak(DOCK_LINES[state.dockCursor++ % DOCK_LINES.length], false);
    }

    canvas.addEventListener('click', function (ev) { ev.stopPropagation(); toggleMenu(); });
    canvas.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggleMenu(); }
      else if (ev.key === 'Escape') closeMenu();
    });
    document.addEventListener('click', function (ev) {
      if (!menu.hidden && !container.contains(ev.target)) closeMenu();
    });

    loadCharAssets('chibi', function () {
      rig.render(state.time);
      drawDock();
    });

    return {
      rig: rig,
      container: container,
      syncMode: function () { if (modeTagEl) modeTagEl.textContent = state.mode === 'pixel' ? '点阵' : '原画'; },
      speak: speak,
      draw: drawDock
    };
  }

  /* --------------------------------------------------------------------------
     7. 运行时终端演示增强 + 滚动渐显
     -------------------------------------------------------------------------- */
  function enhanceRuntimeBoard() {
    var board = document.getElementById('runtime-board');
    if (!board || board.dataset.oakDemoMounted === '1') return;
    var tabs = board.querySelector('.terminal-tabs');
    if (!tabs) return;
    board.dataset.oakDemoMounted = '1';
    board.classList.add('oak-terminal-enhanced');

    var demoTab = el('button', 'oak-demo-tab');
    demoTab.type = 'button';
    demoTab.setAttribute('role', 'tab');
    demoTab.setAttribute('aria-selected', 'false');
    var pulse = el('span', 'oak-term-pulse'); pulse.setAttribute('aria-hidden', 'true');
    demoTab.appendChild(pulse); demoTab.appendChild(el('span', '', '演示'));
    tabs.appendChild(demoTab);

    var panel = el('div', 'oak-demo-panel'); panel.hidden = true; panel.setAttribute('role', 'tabpanel');
    var bar = el('div', 'oak-demo-bar');
    bar.appendChild(el('span', 'oak-demo-cmd', '$ oak channels demo --simulate'));
    bar.appendChild(el('span', 'oak-demo-note', '演示内容 · 非真实运行结果'));
    var replayBtn = el('button', 'oak-demo-replay', '重播'); replayBtn.type = 'button';
    bar.appendChild(replayBtn);
    var linesWrap = el('div', 'oak-demo-lines');
    panel.appendChild(bar); panel.appendChild(linesWrap); board.appendChild(panel);

    var origPanels = [];
    for (var ci = 0; ci < board.children.length; ci++) {
      var child = board.children[ci];
      if (child === panel || child === tabs || child.contains(tabs) || child.tagName === 'HEADER') continue;
      origPanels.push({ el: child, display: child.style.display });
    }
    var timer = 0, open = false;
    function clearT() { if (timer) { window.clearTimeout(timer); timer = 0; } }
    function addLine(item, caret) {
      var line = el('div', 'oak-demo-line');
      line.appendChild(el('span', 'oak-demo-ts', item.ts));
      line.appendChild(el('span', 'oak-demo-tag', item.tag));
      var msg = el('span', 'oak-demo-msg', item.msg);
      if (caret) { var c = el('span', 'oak-demo-cursor'); c.setAttribute('aria-hidden', 'true'); msg.appendChild(c); }
      line.appendChild(msg); linesWrap.appendChild(line); linesWrap.scrollTop = linesWrap.scrollHeight;
    }
    function play() {
      clearT();
      while (linesWrap.firstChild) linesWrap.removeChild(linesWrap.firstChild);
      if (state.reduced) { for (var i = 0; i < DEMO_LOGS.length; i++) addLine(DEMO_LOGS[i], false); return; }
      var idx = 0;
      (function step() {
        if (!open) return;
        var prev = linesWrap.querySelector('.oak-demo-cursor');
        if (prev && prev.parentNode) prev.parentNode.removeChild(prev);
        if (idx >= DEMO_LOGS.length) return;
        addLine(DEMO_LOGS[idx++], true); timer = window.setTimeout(step, 520);
      })();
    }
    function showOrig() {
      open = false; clearT();
      demoTab.classList.remove('is-active'); demoTab.setAttribute('aria-selected', 'false'); panel.hidden = true;
      for (var i = 0; i < origPanels.length; i++) origPanels[i].el.style.display = origPanels[i].display;
    }
    demoTab.addEventListener('click', function () {
      open = true; demoTab.classList.add('is-active'); demoTab.setAttribute('aria-selected', 'true');
      var oTabs = tabs.querySelectorAll('button:not(.oak-demo-tab)');
      for (var ti = 0; ti < oTabs.length; ti++) oTabs[ti].setAttribute('aria-selected', 'false');
      for (var i = 0; i < origPanels.length; i++) origPanels[i].el.style.display = 'none';
      panel.hidden = false; play();
    });
    replayBtn.addEventListener('click', function (ev) { ev.stopPropagation(); play(); });
    tabs.addEventListener('click', function (ev) {
      var t = ev.target;
      while (t && t !== tabs && t.tagName !== 'BUTTON') t = t.parentNode;
      if (t && t !== tabs && t !== demoTab && open) showOrig();
    }, true);
  }

  function setupScrollReveal() {
    if (state.reduced || typeof window.IntersectionObserver !== 'function') return;
    var candidates = document.querySelectorAll('.card, .panel, .feature-card, .metric-card');
    if (!candidates.length) return;
    var observer = new window.IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].isIntersecting) {
          entries[i].target.classList.add('oak-reveal-in');
          observer.unobserve(entries[i].target);
        }
      }
    }, { threshold: 0.08, rootMargin: '0px 0px -24px 0px' });
    var vh = window.innerHeight || 800;
    for (var j = 0; j < candidates.length; j++) {
      if (candidates[j].getBoundingClientRect().top > vh * 0.92) {
        candidates[j].classList.add('oak-reveal');
        observer.observe(candidates[j]);
      }
    }
  }

  /* --------------------------------------------------------------------------
     8. 统一 60fps 主循环（驱动 Live2D 柔体网格 + WebGL 点阵背景 + 可爱 Q 版 Dock）
     -------------------------------------------------------------------------- */
  function pickActiveStage() {
    var vw = window.innerWidth || 1280;
    var vh = window.innerHeight || 720;
    var best = null;
    for (var i = 0; i < state.stages.length; i++) {
      var st = state.stages[i];
      var r = st.host.getBoundingClientRect();
      st.visible = r.width > 30 && r.height > 30 && r.bottom > -20 && r.top < vh + 20 && r.right > -20 && r.left < vw + 20;
      if (st.visible && (!best || (st.isHero && !best.isHero))) best = st;
    }
    return best;
  }

  function frame(ts) {
    state.rafId = 0;
    if (state.hidden) return;
    var dt = state.lastTs ? Math.min(0.05, (ts - state.lastTs) / 1000) : 0.016;
    state.lastTs = ts;
    if (!state.reduced) state.time += dt;

    var ptrRecent = state.pointerInside && (state.time - state.pointerMovedAt < 2.6);
    state.pointerAmt = lerp(state.pointerAmt, ptrRecent ? 1 : 0, Math.min(1, dt * 7.0));
    state.pointerX = lerp(state.pointerX, state.pointerTargetX, Math.min(1, dt * 12));
    state.pointerY = lerp(state.pointerY, state.pointerTargetY, Math.min(1, dt * 12));

    for (var ri = state.ripples.length - 1; ri >= 0; ri--) {
      state.ripples[ri].age += dt;
      if (state.ripples[ri].age > 1.28) state.ripples.splice(ri, 1);
    }

    var renderer = state.renderer;
    if (renderer) renderer.resize();

    var active = pickActiveStage();
    var figRect = { x: 0, y: 0, w: 1, h: 1 };
    var figCrop = [0, 0, 1, 1];
    var figOn = 0;
    var fineX = 2.6, fineY = 3.6;
    var coarseX = 9.0, coarseY = 17.5;
    var calmRect = { x: 0, y: 0, w: 0, h: 0 };

    var copyEl = document.querySelector('#hero .hero-copy') || document.querySelector('#login-panel .login-copy');
    if (copyEl) {
      var cr = copyEl.getBoundingClientRect();
      if (cr.width > 20 && cr.height > 20) calmRect = { x: cr.left, y: cr.top, w: cr.width, h: cr.height };
    }

    if (active) {
      active.resizeLocal();
      var hr = active.host.getBoundingClientRect();
      var dr = active.computeDrawRect(hr.width, hr.height);
      figRect = { x: hr.left + dr.lx, y: hr.top + dr.ly, w: dr.w, h: dr.h };
      figCrop = dr.crop || [0, 0, 1, 1];
      active.figRect = figRect;
      active.lastCrop = figCrop;

      var eyeWorldX = figRect.x + figRect.w * 0.5;
      var eyeWorldY = figRect.y + figRect.h * (active.rig.spec.eyeNormY / figCrop[3]);
      var gx = ptrRecent ? clamp((state.pointerX - eyeWorldX) / 230, -1, 1) : 0;
      var gy = ptrRecent ? clamp((state.pointerY - eyeWorldY) / 190, -1, 1) : 0;

      active.rig.choreo.step(dt, state.time, gx, gy, ptrRecent, state.reduced);
      var drewRig = active.rig.render(state.time);

      var useShaderFig = drewRig && renderer && renderer.kind === 'webgl' && state.mode === 'pixel' && active.isHero;
      var vctx = active.vctx;
      if (vctx) {
        vctx.setTransform(active.dpr, 0, 0, active.dpr, 0, 0);
        vctx.clearRect(0, 0, active.localW, active.localH);
        if (drewRig && !useShaderFig) {
          // Crisp full-resolution GPU-mesh Live2D character!
          vctx.drawImage(active.rig.canvas, dr.lx, dr.ly, dr.w, dr.h);
        }
      }

      if (useShaderFig) {
        renderer.upload(active.rig.canvas);
        figOn = 1;
        fineX = 2.6;
        fineY = 3.6;
      }
    }

    for (var si = 0; si < state.stages.length; si++) {
      var st = state.stages[si];
      if (st !== active && st.vctx) {
        st.vctx.setTransform(st.dpr, 0, 0, st.dpr, 0, 0);
        st.vctx.clearRect(0, 0, st.localW, st.localH);
      }
    }

    if (renderer) {
      renderer.draw({
        time: state.time,
        level: state.reduced ? 0.5 : 1.0,
        figOn: figOn,
        fineX: fineX,
        fineY: fineY,
        coarseX: coarseX,
        coarseY: coarseY,
        crop: figCrop,
        px: state.pointerX,
        py: state.pointerY,
        pAmt: state.pointerAmt,
        fig: figRect,
        calm: calmRect
      });
    }

    for (var di = 0; di < state.docks.length; di++) {
      var dk = state.docks[di];
      var dkr = dk.container.getBoundingClientRect();
      if (dkr.width > 8 && dkr.height > 8) {
        var dgx = ptrRecent ? clamp((state.pointerX - (dkr.left + dkr.width * 0.5)) / 260, -1, 1) : 0;
        var dgy = ptrRecent ? clamp((state.pointerY - (dkr.top + dkr.height * 0.45)) / 220, -1, 1) : 0;
        dk.rig.choreo.step(dt, state.time, dgx, dgy, ptrRecent, state.reduced);
        dk.rig.render(state.time);
        dk.draw();
      }
    }

    state.rafId = window.requestAnimationFrame(frame);
  }

  function ensureLoop() {
    if (!state.hidden && !state.rafId) {
      state.lastTs = 0;
      state.rafId = window.requestAnimationFrame(frame);
    }
  }

  function setMode(mode) {
    var next = mode === 'pixel' ? 'pixel' : 'art';
    state.mode = next;
    writeMode(next);
    for (var i = 0; i < state.stages.length; i++) state.stages[i].syncChip();
    for (var j = 0; j < state.docks.length; j++) state.docks[j].syncMode();
  }

  function getMode() { return state.mode; }

  function speak(text, opts) {
    var isSpam = Boolean(opts && opts.spam);
    if (state.stages.length) state.stages[0].speak(text || '大肥鱼已就绪～', isSpam);
    else if (state.docks.length) state.docks[0].speak(text || '大肥鱼已就绪～', isSpam);
  }

  function onPointer(ev) {
    state.pointerTargetX = ev.clientX;
    state.pointerTargetY = ev.clientY;
    if (state.pointerX < -999) {
      state.pointerX = ev.clientX;
      state.pointerY = ev.clientY;
    }
    state.pointerInside = true;
    state.pointerMovedAt = state.time;
  }

  function mount() {
    if (state.mounted) return;
    state.mounted = true;

    updateMotionFlags();
    elevateStaticContainers();
    state.renderer = createWebGLBoard();

    var hosts = document.querySelectorAll('.hero-stage, .login-stage');
    for (var i = 0; i < hosts.length; i++) {
      var st = mountStage(hosts[i]);
      if (st) state.stages.push(st);
    }

    var dockTile = document.getElementById('dock-tile');
    if (dockTile) {
      var td = mountDock(dockTile, false);
      if (td) state.docks.push(td);
    } else if (!hosts.length) {
      var floatWrap = el('div', 'oak-float-dock');
      document.body.appendChild(floatWrap);
      var sd = mountDock(floatWrap, true);
      if (sd) state.docks.push(sd);
    }

    enhanceRuntimeBoard();
    setupScrollReveal();

    // Listen to both pointermove & mousemove for maximum compatibility across browsers/touchpads
    window.addEventListener('pointermove', onPointer, { passive: true });
    window.addEventListener('mousemove', onPointer, { passive: true });
    document.addEventListener('pointerleave', function () { state.pointerInside = false; });
    window.addEventListener('pointerdown', function (ev) {
      if (ev.target === document.body || ev.target === document.documentElement || (ev.target.classList && ev.target.classList.contains('hero'))) {
        pushRipple(ev.clientX, ev.clientY);
      }
    }, { passive: true });
    window.addEventListener('resize', function () {
      if (state.renderer) state.renderer.resize();
      for (var k = 0; k < state.stages.length; k++) state.stages[k].resizeLocal();
    }, { passive: true });
    document.addEventListener('visibilitychange', function () {
      updateMotionFlags();
      if (state.hidden && state.rafId) { window.cancelAnimationFrame(state.rafId); state.rafId = 0; }
      else ensureLoop();
    });

    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      var onChange = function () { updateMotionFlags(); };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }

    ensureLoop();
  }

  window.OAKStage = {
    mount: mount,
    setMode: setMode,
    speak: speak,
    getMode: getMode,
    triggerZone: function (zone, isSpam) {
      var target = null;
      for (var i = 0; i < state.stages.length; i++) {
        var r = state.stages[i].host.getBoundingClientRect();
        if (r.width > 30 && r.height > 30 && (!target || state.stages[i].isHero)) target = state.stages[i];
      }
      if (target) {
        target.rig.choreo.trigger(zone || 'body', Boolean(isSpam));
        return target.charKey;
      }
      if (state.docks.length) {
        state.docks[0].rig.choreo.trigger(zone || 'body', Boolean(isSpam));
        return 'dock';
      }
      return null;
    },
    setExpression: function (name, duration, emote) {
      var target = null;
      for (var i = 0; i < state.stages.length; i++) {
        var r = state.stages[i].host.getBoundingClientRect();
        if (r.width > 30 && r.height > 30 && (!target || state.stages[i].isHero)) target = state.stages[i];
      }
      if (target) {
        target.rig.choreo.forceExpr(name, duration || 3.0, emote || 'none');
        return target.charKey;
      }
      if (state.docks.length) {
        state.docks[0].rig.choreo.forceExpr(name, duration || 3.0, emote || 'none');
        return 'dock';
      }
      return null;
    },
    setGaze: function (gx, gy) {
      state.pointerTargetX = (window.innerWidth || 1280) * (0.5 + gx * 0.44);
      state.pointerTargetY = (window.innerHeight || 720) * (0.35 + gy * 0.38);
      state.pointerX = state.pointerTargetX;
      state.pointerY = state.pointerTargetY;
      state.pointerInside = true;
      state.pointerMovedAt = state.time;
    },
    getDebugState: function () {
      return {
        mode: state.mode,
        renderer: state.renderer ? state.renderer.kind : 'none',
        fullReady: state.assets.full.ready,
        chibiReady: state.assets.chibi.ready,
        stages: state.stages.map(function (s) {
          var gp = s.rig.choreo.getParams();
          return {
            key: s.charKey,
            mesh: s.rig.meshKind,
            visible: s.visible,
            expr: gp.expr,
            eyeX: Number(gp.eyeX.toFixed(2)),
            eyeY: Number(gp.eyeY.toFixed(2)),
            angleX: Number(gp.angleX.toFixed(2))
          };
        }),
        docks: state.docks.length
      };
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
