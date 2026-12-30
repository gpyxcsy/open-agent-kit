/* ==========================================================================
   Open Agent Kit — 大肥鱼 Live2D 交互舞台引擎 v4 (oak-stage.js)
   架构复刻 VibeAI：
     1. 隐藏离屏 Live2D-style 实时骨骼/表情合成层 (full 女仆立绘 + chibi 水手服 Q 版)
        - 全局鼠标视线追踪 (虹膜裁切位移) + 头部/身体/呆毛/裙摆/鱼尾 2.5D 分带柔体视差
        - 自然周期眨眼 (含偶发双眨) + 按部位点击触发多表情 (happy/laugh/wink/shy/pout/wide/grumpy)
     2. 全屏 WebGL 胶囊点阵着色器 (16 级量化色 + 锐化采样 + hole 呼吸留白 + calm 文字避让 + 薄荷光晕 + 暖珊瑚点击波纹)
     3. 一键切换「点阵 / 原画」模式；WebGL 不可用时优雅降级 Canvas2D
   零外部依赖 · CSP 安全 · 尊重 prefers-reduced-motion
   ========================================================================== */
(function () {
  'use strict';

  var MODE_KEY = 'oak-stage-mode';
  var SPAM_WINDOW = 1650;
  var SPAM_COUNT = 4;
  var MAX_RIPPLES = 3;

  var CHAR_SPECS = {
    full: {
      id: 'full',
      baseSrc: '/assets/dafeiyu-full-v3.png?v=4',
      faceSrc: '/assets/dafeiyu-full-face.png?v=4',
      w: 435,
      h: 1078,
      faceX: 146,
      faceY: 146,
      faceW: 144,
      faceH: 86,
      atlasCols: 4,
      atlasRows: 3,
      eyes: [
        { cx: 40.5, cy: 37.5, rx: 14.6, ry: 14.0, topY: 27, maxX: 3.1, maxY: 2.2 },
        { cx: 100.5, cy: 37.5, rx: 14.6, ry: 14.0, topY: 27, maxX: 3.1, maxY: 2.2 }
      ],
      zones: [
        { name: 'ahoge', x0: 0.30, y0: 0.00, x1: 0.64, y1: 0.075, expr: 'wide', alt: 'laugh', lines: ['呀！别戳我的呆毛啦！', '呆毛是接收调度信号的雷达！', '戳歪了要重新校准咯～'] },
        { name: 'ribbon', x0: 0.08, y0: 0.095, x1: 0.92, y1: 0.185, expr: 'wink', alt: 'happy', edgeOnly: 0.32, lines: ['蝴蝶结和鲸鱼耳鳍今天也很精神！', 'Wink～收到一个信号满格！', '发现隐藏机关啦，奖励一个眨眼～'] },
        { name: 'pat', x0: 0.25, y0: 0.06, x1: 0.75, y1: 0.155, expr: 'shy', alt: 'happy', lines: ['呼呼…摸头会让吞吐变快哦。', '再摸一会儿我就要脸红啦…', '轻轻揉揉，今天也是稳稳值班的一天。'] },
        { name: 'cheek', x0: 0.30, y0: 0.155, x1: 0.70, y1: 0.23, expr: 'pout', alt: 'shy', lines: ['唔…别捏脸啦，要鼓起来了！', '再捏我就鼓嘴抗议咯～', '脸颊是软的，但并发调度很硬核哦。'] },
        { name: 'body', x0: 0.0, y0: 0.0, x1: 1.0, y1: 1.0, expr: 'happy', alt: 'laugh', lines: ['大肥鱼值班中！今天也要稳稳调度每一个 Agent。', '全链观测已就绪，多端消息队列安静又顺畅。', 'QQ、贴吧和飞书通道都排队听候指令啦。', '点一下底部切换点阵 / 原画，看看我的两种形态！', '围裙上的小鲸鱼说：记忆切片全都整理好啦～'] }
      ],
      headTop: 0.055,
      headBot: 0.245,
      bodyBot: 0.72,
      tailStart: 0.56,
      tailEnd: 0.76,
      ahogeEnd: 0.078,
      padRatio: 0.025,
      bottomReserve: 42
    },
    chibi: {
      id: 'chibi',
      baseSrc: '/assets/dafeiyu-chibi-v3.png?v=4',
      faceSrc: '/assets/dafeiyu-chibi-face.png?v=4',
      w: 472,
      h: 662,
      faceX: 126,
      faceY: 224,
      faceW: 210,
      faceH: 112,
      atlasCols: 4,
      atlasRows: 3,
      eyes: [
        { cx: 45.0, cy: 55.0, rx: 26.9, ry: 23.2, topY: 37, maxX: 5.2, maxY: 3.4 },
        { cx: 154.5, cy: 55.0, rx: 26.9, ry: 23.2, topY: 37, maxX: 5.2, maxY: 3.4 }
      ],
      zones: [
        { name: 'ahoge', x0: 0.22, y0: 0.00, x1: 0.56, y1: 0.11, expr: 'wide', alt: 'laugh', lines: ['呀！呆毛雷达被你戳到啦！', '水手服小肥鱼正在接收令牌信号～'] },
        { name: 'ribbon', x0: 0.02, y0: 0.15, x1: 0.98, y1: 0.44, expr: 'wink', alt: 'happy', edgeOnly: 0.27, lines: ['帽帽上的小鲸鱼也向你 Wink～', '小鱼鳍耳朵动起来啦！'] },
        { name: 'pat', x0: 0.18, y0: 0.08, x1: 0.82, y1: 0.34, expr: 'shy', alt: 'happy', lines: ['针织帽很暖和，摸摸头更暖和～', '呼呼，准备好像小水手一样起航啦！'] },
        { name: 'cheek', x0: 0.24, y0: 0.36, x1: 0.76, y1: 0.52, expr: 'pout', alt: 'shy', lines: ['唔…Q版脸颊也不准随便捏哦！', '鼓嘴抗议中（但还是会帮你登录的）。'] },
        { name: 'body', x0: 0.0, y0: 0.0, x1: 1.0, y1: 1.0, expr: 'happy', alt: 'laugh', lines: ['你好呀，我是 Q 版大肥鱼！输入令牌就能起航。', '小鲸鱼斜挎包已装满记忆碎片～', '点击我看看不同的表情和动作吧！'] }
      ],
      headTop: 0.09,
      headBot: 0.52,
      bodyBot: 0.88,
      tailStart: 0.74,
      tailEnd: 0.94,
      ahogeEnd: 0.115,
      padRatio: 0.03,
      bottomReserve: 10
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
    '再戳就要触发限流啦！429 Too Many Boops！',
    '呀呀！呆毛和耳鳍都要被你晃晕了！',
    '好啦好啦不准连点了！人家要鼓嘴啦！',
    '警告：肥鱼情绪值过载，正在努力卖萌冷却…'
  ];

  var DOCK_LINES = [
    'Q 版小肥鱼就在右下角随时待命～',
    '要传送去多端枢纽还是记忆观测台呢？',
    '快捷菜单打开啦，挑一个目的地吧！'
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
      return saved === 'art' ? 'art' : 'pixel';
    } catch (err) {
      return 'pixel';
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
    if (entry.ready) {
      if (cb) cb(entry);
      return;
    }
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
        for (var i = 0; i < list.length; i++) {
          list[i](entry);
        }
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
    }, duration || 3200);
  }

  function pushRipple(cssX, cssY) {
    var dpr = state.renderer ? state.renderer.dpr : Math.min(window.devicePixelRatio || 1, 2);
    state.ripples.unshift({
      x: cssX * dpr,
      y: cssY * dpr,
      age: 0
    });
    if (state.ripples.length > MAX_RIPPLES) state.ripples.length = MAX_RIPPLES;
  }

  /* --------------------------------------------------------------------------
     1. Live2D-style 离屏角色合成器（虹膜视线追踪 + 分带柔体变形 + 自动眨眼 + 多表情）
     -------------------------------------------------------------------------- */
  function createRigInstance(charKey) {
    var spec = CHAR_SPECS[charKey];
    var src = document.createElement('canvas');
    src.width = spec.w;
    src.height = spec.h;
    var sctx = src.getContext('2d');

    // Intermediate un-warped composited canvas (base + live expression / gaze)
    var comp = document.createElement('canvas');
    comp.width = spec.w;
    comp.height = spec.h;
    var cctx = comp.getContext('2d');

    var rig = {
      charKey: charKey,
      spec: spec,
      canvas: src,
      comp: comp,
      sctx: sctx,
      cctx: cctx,
      headX: 0,
      headY: 0,
      gazeX: 0,
      gazeY: 0,
      tilt: 0,
      ahoge: 0,
      ahogeV: 0,
      tail: 0,
      hopY: 0,
      hopV: 0,
      sqX: 1,
      sqY: 1,
      sqVX: 0,
      sqVY: 0,
      shakeT: 0,
      expr: 'neutral',
      exprTimer: 0,
      exprAltToggle: false,
      blinkState: 0, // 0=open, 1=closed
      blinkPhase: 'open', // open | closing | closed | opening
      blinkT: 0,
      nextBlink: 2.2 + Math.random() * 2.4,
      doubleBlinkPending: false,
      clicks: [],
      dirty: true,
      lastZone: 'body'
    };

    function drawAtlasCell(ctx, faceImg, cellName, dx, dy, dw, dh) {
      var pos = EXPR_CELL[cellName] || EXPR_CELL.neutral;
      var sx = pos[0] * spec.faceW;
      var sy = pos[1] * spec.faceH;
      ctx.drawImage(faceImg, sx, sy, spec.faceW, spec.faceH, dx, dy, dw, dh);
    }

    function setExpression(name, duration) {
      rig.expr = name || 'neutral';
      rig.exprTimer = duration || 2.2;
      rig.dirty = true;
    }

    function triggerReaction(zoneName, isSpam) {
      rig.lastZone = zoneName || 'body';
      if (isSpam) {
        setExpression('grumpy', 2.4);
        rig.shakeT = 0.52;
        rig.sqVX -= 1.6;
        rig.sqVY += 1.6;
        rig.ahogeV += (Math.random() > 0.5 ? 1 : -1) * 14;
        rig.hopV -= 22;
        return;
      }
      var chosen = 'happy';
      for (var i = 0; i < spec.zones.length; i++) {
        if (spec.zones[i].name === zoneName) {
          chosen = rig.exprAltToggle ? spec.zones[i].alt : spec.zones[i].expr;
          rig.exprAltToggle = !rig.exprAltToggle;
          break;
        }
      }
      setExpression(chosen, chosen === 'laugh' ? 2.4 : 2.1);
      if (zoneName === 'ahoge') {
        rig.ahogeV += (Math.random() > 0.5 ? 1 : -1) * 18;
        rig.hopV -= 28;
        rig.sqVX -= 0.9;
        rig.sqVY += 0.9;
      } else if (zoneName === 'pat') {
        rig.sqVX += 1.1;
        rig.sqVY -= 1.1;
        rig.hopV -= 10;
      } else if (zoneName === 'cheek') {
        rig.sqVX += 0.9;
        rig.sqVY -= 0.6;
        rig.ahogeV -= 8;
      } else if (zoneName === 'ribbon') {
        rig.hopV -= 22;
        rig.ahogeV += 11;
      } else {
        rig.hopV -= 20;
        rig.sqVX += 0.7;
        rig.sqVY -= 0.7;
      }
    }

    function step(dt, t, targetGX, targetGY, idleAllowed) {
      // Eye & head tracking (eyes lead head!)
      var followRate = Math.min(1, dt * 8.5);
      var headRate = Math.min(1, dt * 4.4);
      rig.gazeX = lerp(rig.gazeX, targetGX, followRate);
      rig.gazeY = lerp(rig.gazeY, targetGY, followRate);
      rig.headX = lerp(rig.headX, targetGX * (charKey === 'full' ? 7.5 : 8.5), headRate);
      rig.headY = lerp(rig.headY, targetGY * (charKey === 'full' ? 4.2 : 4.8), headRate);
      rig.tilt = lerp(rig.tilt, targetGX * 0.048, headRate);

      // Spring ahoge secondary physics
      var ahogeTarget = -rig.headX * 1.45 + (idleAllowed ? Math.sin(t * 2.1) * 3.2 : 0);
      rig.ahogeV += (ahogeTarget - rig.ahoge) * 95 * dt;
      rig.ahogeV *= Math.exp(-6.5 * dt);
      rig.ahoge += rig.ahogeV * dt;

      // Tail gentle wag
      var tailBase = idleAllowed ? Math.sin(t * 1.9 + (charKey === 'chibi' ? 1.1 : 0)) * (charKey === 'full' ? 7.5 : 9.0) : 0;
      rig.tail = lerp(rig.tail, tailBase + (rig.expr === 'happy' || rig.expr === 'laugh' ? Math.sin(t * 7.5) * 6.5 : 0), Math.min(1, dt * 6));

      // Click hop & squash-stretch spring
      rig.hopV += (-rig.hopY) * 140 * dt;
      rig.hopV *= Math.exp(-9.5 * dt);
      rig.hopY += rig.hopV * dt;

      rig.sqVX += (1 - rig.sqX) * 180 * dt;
      rig.sqVY += (1 - rig.sqY) * 180 * dt;
      rig.sqVX *= Math.exp(-10.5 * dt);
      rig.sqVY *= Math.exp(-10.5 * dt);
      rig.sqX += rig.sqVX * dt;
      rig.sqY += rig.sqVY * dt;

      if (rig.shakeT > 0) rig.shakeT = Math.max(0, rig.shakeT - dt);

      // Expression countdown
      if (rig.exprTimer > 0) {
        rig.exprTimer -= dt;
        if (rig.exprTimer <= 0) {
          rig.expr = 'neutral';
          rig.exprTimer = 0;
        }
      }

      // Natural blinking state machine
      if (rig.expr === 'neutral' || rig.expr === 'pout' || rig.expr === 'wide') {
        if (rig.blinkPhase === 'open') {
          rig.nextBlink -= dt;
          if (rig.nextBlink <= 0 && idleAllowed) {
            rig.blinkPhase = 'closing';
            rig.blinkT = 0;
          }
        } else if (rig.blinkPhase === 'closing') {
          rig.blinkT += dt / 0.068;
          rig.blinkState = clamp(rig.blinkT, 0, 1);
          if (rig.blinkT >= 1) {
            rig.blinkPhase = 'closed';
            rig.blinkT = 0;
          }
        } else if (rig.blinkPhase === 'closed') {
          rig.blinkState = 1;
          rig.blinkT += dt;
          if (rig.blinkT >= 0.055) {
            rig.blinkPhase = 'opening';
            rig.blinkT = 0;
          }
        } else if (rig.blinkPhase === 'opening') {
          rig.blinkT += dt / 0.095;
          rig.blinkState = clamp(1 - rig.blinkT, 0, 1);
          if (rig.blinkT >= 1) {
            rig.blinkState = 0;
            rig.blinkPhase = 'open';
            if (!rig.doubleBlinkPending && Math.random() < 0.22) {
              rig.doubleBlinkPending = true;
              rig.nextBlink = 0.14;
            } else {
              rig.doubleBlinkPending = false;
              rig.nextBlink = 2.6 + Math.random() * 3.4;
            }
          }
        }
      } else {
        rig.blinkState = 0;
        rig.blinkPhase = 'open';
      }
    }

    function render(t, idleAllowed) {
      var asset = state.assets[charKey];
      if (!asset || !asset.base || !sctx || !cctx) return false;

      var W = spec.w;
      var H = spec.h;
      cctx.clearRect(0, 0, W, H);
      cctx.drawImage(asset.base, 0, 0, W, H);

      // Composite live face expression / real-time iris tracking on comp canvas
      if (asset.face) {
        var fx = spec.faceX;
        var fy = spec.faceY;
        var fw = spec.faceW;
        var fh = spec.faceH;

        var isEyeClosedExpr = (
          rig.expr === 'happy' ||
          rig.expr === 'laugh' ||
          rig.expr === 'shy' ||
          rig.expr === 'grumpy'
        );

        if (isEyeClosedExpr || rig.expr === 'wink') {
          drawAtlasCell(cctx, asset.face, rig.expr, fx, fy, fw, fh);
        } else if (rig.blinkState > 0.72) {
          drawAtlasCell(cctx, asset.face, 'blink', fx, fy, fw, fh);
        } else {
          // Real-time mouse-tracking eyes!
          // 1) Draw sclera plate (with exact upper lashes & bangs intact)
          drawAtlasCell(cctx, asset.face, 'sclera', fx, fy, fw, fh);
          // 2) Draw shifted irises clipped inside each eye's sclera ellipse
          var iPos = EXPR_CELL.irises;
          var isx = iPos[0] * fw;
          var isy = iPos[1] * fh;
          for (var ei = 0; ei < spec.eyes.length; ei++) {
            var em = spec.eyes[ei];
            var gx = rig.gazeX * em.maxX;
            var gy = rig.gazeY * em.maxY;
            cctx.save();
            cctx.beginPath();
            cctx.ellipse(fx + em.cx, fy + em.cy, em.rx, em.ry, 0, 0, Math.PI * 2);
            cctx.clip();
            cctx.drawImage(
              asset.face,
              isx + em.cx - em.rx - 4,
              isy + em.topY - 2,
              (em.rx + 4) * 2,
              (em.ry + 6) * 2,
              fx + em.cx - em.rx - 4 + gx,
              fy + em.topY - 2 + gy,
              (em.rx + 4) * 2,
              (em.ry + 6) * 2
            );
            cctx.restore();
          }
          // 3) If pout or wide, composite mouth/brows smoothly on top?
          //    Even cleaner: draw pout/wide cell with subtle alpha only on mouth+brow zones!
          if (rig.expr === 'pout') {
            // Draw furrowed brows & pout mouth directly from pout cell
            var pPos = EXPR_CELL.pout;
            cctx.drawImage(asset.face, pPos[0] * fw, pPos[1] * fh, fw, fh * 0.24, fx, fy, fw, fh * 0.24);
            cctx.drawImage(asset.face, pPos[0] * fw, pPos[1] * fh + fh * 0.62, fw, fh * 0.38, fx, fy + fh * 0.62, fw, fh * 0.38);
          } else if (rig.expr === 'wide') {
            var wPos = EXPR_CELL.wide;
            cctx.drawImage(asset.face, wPos[0] * fw, wPos[1] * fh + fh * 0.64, fw, fh * 0.36, fx, fy + fh * 0.64, fw, fh * 0.36);
          }
          // 4) Soft eyelid half-blink drop when blinkState in (0.08..0.72)
          if (rig.blinkState > 0.08) {
            cctx.save();
            cctx.globalAlpha = clamp(rig.blinkState * 1.15, 0, 1);
            drawAtlasCell(cctx, asset.face, 'blink', fx, fy, fw, fh);
            cctx.restore();
          }
        }
      }

      // Now draw comp onto src canvas cleanly (ZERO seam lines!)
      sctx.clearRect(0, 0, W, H);
      // Smooth global transform (zero strip-slicing seams!) + separate wagging tail & ahoge!
      var breath = idleAllowed ? Math.sin(t * 2.15) : 0;
      var shakeX = rig.shakeT > 0 ? Math.sin(t * 58) * 7.5 * (rig.shakeT / 0.52) : 0;
      var swayX = rig.headX * 0.42 + (idleAllowed ? Math.sin(t * 1.35) * 2.2 : 0);
      var rot = rig.tilt * 0.65 + (idleAllowed ? Math.sin(t * 1.1) * 0.009 : 0);

      // Single-pass smooth Live2D transform (zero slice seams!) + reaction emotes
      sctx.save();
      sctx.translate(W * 0.5 + shakeX + swayX * 0.35, H * 0.97 + rig.hopY);
      sctx.rotate(rot);
      sctx.scale(rig.sqX + breath * 0.004, rig.sqY + breath * 0.008);
      sctx.translate(-W * 0.5, -H * 0.97);
      sctx.drawImage(comp, 0, 0, W, H);

      // Draw sparkle / anger pop-marks during reactions directly on source canvas so dot-shader picks them up too!
      if (rig.expr === 'happy' || rig.expr === 'laugh' || rig.expr === 'wink') {
        var popA = clamp(rig.exprTimer * 1.2, 0, 1);
        drawReactionEmotes(sctx, spec, t, popA, rig.expr === 'laugh' ? 'spark' : 'note');
      } else if (rig.expr === 'shy') {
        drawReactionEmotes(sctx, spec, t, clamp(rig.exprTimer * 1.2, 0, 1), 'heart');
      } else if (rig.expr === 'grumpy') {
        drawReactionEmotes(sctx, spec, t, clamp(rig.exprTimer * 1.2, 0, 1), 'anger');
      } else if (rig.expr === 'wide') {
        drawReactionEmotes(sctx, spec, t, clamp(rig.exprTimer * 1.2, 0, 1), 'exclaim');
      }

      sctx.restore();
      return true;
    }

    function drawReactionEmotes(ctx, sp, t, alpha, kind) {
      if (alpha <= 0.04) return;
      ctx.save();
      ctx.globalAlpha = alpha;
      var bx = sp.faceX + sp.faceW + (sp.id === 'full' ? 18 : 26);
      var by = sp.faceY + (sp.id === 'full' ? -12 : -22) + Math.sin(t * 6.5) * 4;
      if (kind === 'heart') {
        ctx.fillStyle = '#f46a82';
        ctx.beginPath();
        var s = sp.id === 'full' ? 1.0 : 1.5;
        ctx.translate(bx, by);
        ctx.scale(s, s);
        ctx.moveTo(0, 6);
        ctx.bezierCurveTo(-12, -4, -12, -16, 0, -8);
        ctx.bezierCurveTo(12, -16, 12, -4, 0, 6);
        ctx.fill();
      } else if (kind === 'spark' || kind === 'note') {
        ctx.fillStyle = kind === 'spark' ? '#23ad98' : '#0b8778';
        var rs = sp.id === 'full' ? 11 : 17;
        ctx.translate(bx, by);
        ctx.rotate(Math.sin(t * 4) * 0.2);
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
        ctx.lineWidth = sp.id === 'full' ? 4 : 6;
        ctx.lineCap = 'round';
        var aR = sp.id === 'full' ? 9 : 14;
        ctx.translate(bx - 12, by + 4);
        ctx.beginPath();
        ctx.moveTo(-aR, -aR * 0.35); ctx.quadraticCurveTo(-aR * 0.2, -aR * 0.2, -aR * 0.35, -aR);
        ctx.moveTo(aR, -aR * 0.35); ctx.quadraticCurveTo(aR * 0.2, -aR * 0.2, aR * 0.35, -aR);
        ctx.moveTo(-aR, aR * 0.35); ctx.quadraticCurveTo(-aR * 0.2, aR * 0.2, -aR * 0.35, aR);
        ctx.moveTo(aR, aR * 0.35); ctx.quadraticCurveTo(aR * 0.2, aR * 0.2, aR * 0.35, aR);
        ctx.stroke();
      } else if (kind === 'exclaim') {
        ctx.fillStyle = '#0b8778';
        ctx.translate(bx, by);
        var eh = sp.id === 'full' ? 18 : 26;
        var ew = sp.id === 'full' ? 6 : 9;
        ctx.fillRect(-ew * 0.5, -eh, ew, eh * 0.72);
        ctx.beginPath();
        ctx.arc(0, 2, ew * 0.52, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    rig.step = step;
    rig.render = render;
    rig.setExpression = setExpression;
    rig.triggerReaction = triggerReaction;
    return rig;
  }

  /* --------------------------------------------------------------------------
     2. VibeAI 同款全屏 WebGL 胶囊点阵着色器（含 Canvas2D 自动降级）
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
    '  float al=m.a*.52+n.a*.48;',
    '  vec3 sharp=clamp(m.rgb+(m.rgb-n.rgb)*1.3,vec3(0.),vec3(max(al,m.a)));',
    '  vec4 s=vec4(mix(sharp,(m.rgb+n.rgb)*.5,.14),al);',
    '  return s*smoothstep(0.,.03,f.x)*smoothstep(1.,.97,f.x)*smoothstep(.995,.84,f.y);',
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
    '  vec2 fc=(cc-(uFig.xy+uFig.zw*vec2(.5,.58)))/max(uFig.zw*vec2(.74,.86),vec2(1.));',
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
    '    rgb=clamp((rgb-.5)*1.08+.5,0.,1.);',
    '    float lum=dot(rgb,vec3(.299,.587,.114));',
    '    float spread=max(rgb.r,max(rgb.g,rgb.b))-min(rgb.r,min(rgb.g,rgb.b));',
    '    float warm=smoothstep(.015,.07,rgb.r-rgb.b);',
    '    float mapped=mix(.15,.9,pow(lum,1.25))+warm*.06;',
    '    float gain=mix(1.,1.6,smoothstep(.06,.2,spread));',
    '    rgb=clamp(vec3(mapped)+(rgb-lum)*gain,0.,1.);',
    '    rgb*=mix(vec3(1.),vec3(.84,.91,.92),smoothstep(.72,.98,lum)*(1.-smoothstep(.05,.16,spread))*(1.-warm));',
    '    rgb=floor(rgb*16.+.5)/16.;',
    '    vec2 gd=(fine-uPointer.xy)/(120.*uDpr);',
    '    float g=uPointer.z*exp(-dot(gd,gd));',
    '    float fr=ripple(fine);',
    '    rgb=mix(rgb,mix(rgb,MINT,.5),g*.14);',
    '    rgb=mix(rgb,WARM,fr*.55);',
    '    float hh=uFine.y*.5*(.5+.42*min(fig.a*1.2,1.));',
    '    float sl=1.-smoothstep(-.55*uDpr,.55*uDpr,box(p-fine,vec2(uFine.x*.385,hh),uFine.x*.36));',
    '    col=mix(col,rgb,sl*min(fig.a*1.25,1.)*uFigOn);',
    '  }',
    '  gl_FragColor=vec4(col,1.);',
    '}'
  ].join('\n');

  function createWebGLBoard() {
    var canvas = el('canvas', 'oak-dot-board');
    canvas.setAttribute('aria-hidden', 'true');
    if (document.body.firstChild) {
      document.body.insertBefore(canvas, document.body.firstChild);
    } else {
      document.body.appendChild(canvas);
    }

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
    } catch (e) {
      gl = null;
    }

    if (gl) {
      var prog = gl.createProgram();
      var ok = Boolean(prog);
      if (ok) {
        var vs = gl.createShader(gl.VERTEX_SHADER);
        var fs = gl.createShader(gl.FRAGMENT_SHADER);
        gl.shaderSource(vs, VERT_SRC); gl.compileShader(vs);
        gl.shaderSource(fs, FRAG_SRC); gl.compileShader(fs);
        if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS) || !gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
          ok = false;
        } else {
          gl.attachShader(prog, vs);
          gl.attachShader(prog, fs);
          gl.bindAttribLocation(prog, 0, 'a');
          gl.linkProgram(prog);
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
        gl.clearColor(0.957, 0.976, 0.969, 1.0);
        var lastDrawOpts = null;
        var api = {
          kind: 'webgl',
          canvas: canvas,
          dpr: 1,
          w: 1,
          h: 1,
          resize: function () {
            var dpr = Math.min(window.devicePixelRatio || 1, 2);
            var w = Math.max(1, window.innerWidth || 1280);
            var h = Math.max(1, window.innerHeight || 720);
            if (api.w === w && api.h === h && api.dpr === dpr) return;
            api.w = w; api.h = h; api.dpr = dpr;
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
            gl.viewport(0, 0, canvas.width, canvas.height);
            if (lastDrawOpts) api.draw(lastDrawOpts);
          },
          upload: function (srcCanvas) {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, srcCanvas);
          },
          draw: function (opts) {
            lastDrawOpts = opts;
            var dpr = api.dpr;
            var fineX = opts.fineX * dpr;
            var fineY = opts.fineY * dpr;
            var crop = opts.crop || [0, 0, 1, 1];
            gl.uniform2f(u.uRes, canvas.width, canvas.height);
            gl.uniform2f(u.uFine, fineX, fineY);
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

    // Graceful Canvas2D fallback if WebGL is disabled
    var ctx = canvas.getContext('2d');
    var fb = {
      kind: '2d',
      canvas: canvas,
      dpr: 1,
      w: 1,
      h: 1,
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
        var spX = 12, spY = 20;
        for (var y = 0; y < fb.h; y += spY) {
          var top = Math.pow(clamp(1 - y / fb.h, 0, 1), 2.1);
          for (var x = 0; x < fb.w; x += spX) {
            var wave = 0.5 + 0.5 * Math.sin(x * 0.008 - opts.time * 0.25);
            var a = clamp(0.05 + 0.16 * top * wave, 0.03, 0.35);
            ctx.fillStyle = 'rgba(11,135,120,' + a.toFixed(3) + ')';
            ctx.fillRect(x, y, 4, 11);
          }
        }
      }
    };
    fb.resize();
    return fb;
  }

  /* --------------------------------------------------------------------------
     3. 舞台挂载（Hero 全身女仆大肥鱼 + Login 水手服 Q 版大肥鱼）
     -------------------------------------------------------------------------- */
  function elevateStaticContainers() {
    var nodes = document.querySelectorAll('header, main, section, footer, .nav-wrap, .wrap, .shell, .app-shell, #console, #login-panel');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n || n.id === 'dock-tile') continue;
      if (window.getComputedStyle(n).position === 'static') {
        n.classList.add('oak-content-layer');
      }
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
      if (ln.tagName === 'CANVAS') {
        ln.classList.add('oak-legacy-canvas');
      } else if (ln.classList.contains('stage-art')) {
        ln.style.pointerEvents = 'none';
        ln.setAttribute('tabindex', '-1');
      }
    }

    // Visible canvas used BOTH as hit-target / accessibility button AND for Art mode (or 2D fallback)
    var canvas = el('canvas', 'oak-mascot-canvas');
    canvas.setAttribute('role', 'button');
    canvas.setAttribute('tabindex', '0');
    canvas.setAttribute('aria-label', isHero ? '大肥鱼互动立绘，移动鼠标看眼神跟随，点击不同部位触发不同表情' : 'Q版大肥鱼，点击触发互动表情');
    host.appendChild(canvas);
    var vctx = canvas.getContext('2d');

    // Mode toggle chip ONLY on hero stage (never cover chibi face on login!)
    var chip = null;
    var labelPixel = null;
    var labelArt = null;
    if (isHero) {
      chip = el('button', 'oak-mode-chip');
      chip.type = 'button';
      chip.setAttribute('aria-label', '切换点阵或原画显示');
      chip.appendChild(el('span', 'oak-mode-chip-dot'));
      labelPixel = el('span', 'oak-mode-chip-label', '点阵');
      var sep = el('span', 'oak-mode-chip-sep', '/');
      sep.setAttribute('aria-hidden', 'true');
      labelArt = el('span', 'oak-mode-chip-label', '原画');
      chip.appendChild(labelPixel);
      chip.appendChild(sep);
      chip.appendChild(labelArt);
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
      localW: 1,
      localH: 1,
      dpr: 1,
      visible: false
    };

    function syncChip() {
      if (!chip) return;
      var isPixel = state.mode === 'pixel';
      chip.setAttribute('aria-pressed', isPixel ? 'true' : 'false');
      labelPixel.classList.toggle('is-active', isPixel);
      labelArt.classList.toggle('is-active', !isPixel);
    }
    syncChip();

    function resizeLocal() {
      var r = host.getBoundingClientRect();
      var w = Math.max(1, Math.round(r.width));
      var h = Math.max(1, Math.round(r.height));
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (stage.localW === w && stage.localH === h && stage.dpr === dpr) return;
      stage.localW = w;
      stage.localH = h;
      stage.dpr = dpr;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    function computeDrawRect(boxW, boxH) {
      var spec = rig.spec;
      var pad = Math.min(boxW, boxH) * spec.padRatio;
      var bot = spec.bottomReserve;
      var aw = Math.max(40, boxW - pad * 2);
      var ah = Math.max(40, boxH - pad - bot);
      var useBust = isHero && state.mode === 'pixel';
      var cropH = useBust ? 0.68 : 1.0;
      var aspect = spec.w / (spec.h * cropH);
      var dw = aw;
      var dh = dw / aspect;
      if (dh > ah) {
        dh = ah;
        dw = dh * aspect;
      }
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
      var anchorTop = isHero ? (r.top < 78 ? '6px' : '-12px') : '-10px';
      bubble.style.left = isHero ? '50%' : '54%';
      bubble.style.right = 'auto';
      bubble.style.top = anchorTop;
      bubble.style.transform = r.top < 78 && isHero ? 'translate(-50%, 0)' : 'translate(-50%, -100%)';
      showBubbleEl(bubble, text, Boolean(isSpam), stage.bubbleTimer, isSpam ? 3600 : 3200);
    }

    function handleInteract(clientX, clientY) {
      var r = host.getBoundingClientRect();
      var cx = (typeof clientX === 'number') ? clientX : (r.left + r.width * 0.5);
      var cy = (typeof clientY === 'number') ? clientY : (r.top + r.height * 0.25);

      // Compute normalized click position relative to full character height (accounting for bust crop!)
      var fr = stage.figRect;
      var cropH = (stage.lastCrop && stage.lastCrop[3]) || 1.0;
      var nx = fr.w > 10 ? clamp((cx - fr.x) / fr.w, 0, 1) : 0.5;
      var ny = fr.h > 10 ? clamp(((cy - fr.y) / fr.h) * cropH, 0, 1) : 0.2;

      var now = Date.now();
      rig.clicks.push(now);
      while (rig.clicks.length && now - rig.clicks[0] > SPAM_WINDOW) rig.clicks.shift();
      var isSpam = rig.clicks.length >= SPAM_COUNT;

      pushRipple(cx, cy);

      if (isSpam) {
        rig.clicks.length = 0;
        rig.triggerReaction('body', true);
        var sMsg = SPAM_LINES[state.spamCursor % SPAM_LINES.length];
        state.spamCursor += 1;
        speak(sMsg, true);
      } else {
        var zone = detectZone(rig.spec, nx, ny);
        rig.triggerReaction(zone.name, false);
        var msg = zone.lines[state.lineCursor % zone.lines.length];
        state.lineCursor += 1;
        speak(msg, false);
      }
    }

    if (chip) {
      chip.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var next = state.mode === 'pixel' ? 'art' : 'pixel';
        setMode(next);
        rig.setExpression(next === 'pixel' ? 'wink' : 'happy', 1.6);
        speak(next === 'pixel' ? '已切换至 VibeAI 同款 WebGL 点阵！' : '已切换至高清原画 Live 互动！', false);
      });
    }

    canvas.addEventListener('click', function (ev) {
      ev.stopPropagation();
      handleInteract(ev.clientX, ev.clientY);
    });
    canvas.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        handleInteract();
      }
    });

    stage.syncChip = syncChip;
    stage.resizeLocal = resizeLocal;
    stage.computeDrawRect = computeDrawRect;
    stage.speak = speak;

    loadCharAssets(charKey, function () {
      resizeLocal();
      rig.render(state.time, !state.reduced);
    });
    return stage;
  }

  /* --------------------------------------------------------------------------
     4. 悬浮 / 内嵌 Q 版大肥鱼 Dock（支持呼吸、眨眼、点击表情互动！）
     -------------------------------------------------------------------------- */
  function createMenuItem(label, tag, onClick, href) {
    var item = el(href ? 'a' : 'button', 'oak-dock-menu-item');
    item.setAttribute('role', 'menuitem');
    if (href) {
      item.href = href;
    } else {
      item.type = 'button';
    }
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
    var modeBtn = createMenuItem('切换点阵 / 原画', state.mode === 'pixel' ? '点阵' : '原画', function () {
      var next = state.mode === 'pixel' ? 'art' : 'pixel';
      setMode(next);
      rig.setExpression('wink', 1.6);
      speak(next === 'pixel' ? '点阵模式已启用！' : '高清原画已启用！', false);
      closeMenu();
    });
    var modeTagEl = modeBtn.querySelector('.oak-dock-menu-tag');
    menu.appendChild(modeBtn);

    if (isSubpage) {
      menu.appendChild(createMenuItem('控制台主页', '/', closeMenu, '/'));
    } else {
      menu.appendChild(createMenuItem('多端枢纽', '/channels', closeMenu, '/channels'));
      menu.appendChild(createMenuItem('记忆观测台', '/memory-studio', closeMenu, '/memory-studio'));
    }

    if (isSubpage) {
      var miniTop = el('button', 'oak-mini-top', '↑');
      miniTop.type = 'button';
      miniTop.setAttribute('aria-label', '回到顶部');
      miniTop.addEventListener('click', scrollToTop);
      container.appendChild(miniTop);
      var syncTop = function () {
        miniTop.classList.toggle('is-shown', (window.scrollY || 0) > 220);
      };
      window.addEventListener('scroll', syncTop, { passive: true });
      syncTop();
    }

    container.appendChild(bubble);
    container.appendChild(menu);
    container.appendChild(host);

    var ctx = canvas.getContext('2d');
    var bubbleTimer = { id: 0 };

    function speak(text, isSpam) {
      showBubbleEl(bubble, text, Boolean(isSpam), bubbleTimer, 3000);
    }

    function drawDock() {
      if (!ctx || !state.assets.chibi.base) return;
      var rect = host.getBoundingClientRect();
      var w = Math.max(44, Math.round(rect.width || 56));
      var h = Math.max(44, Math.round(rect.height || 56));
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      var pad = 2;
      var aw = w - pad * 2;
      var ah = h - pad * 2;
      var aspect = rig.spec.w / rig.spec.h;
      var dw = aw;
      var dh = dw / aspect;
      if (dh > ah) {
        dh = ah;
        dw = dh * aspect;
      }
      ctx.drawImage(rig.canvas, (w - dw) * 0.5, (h - dh) * 0.5, dw, dh);
    }

    function toggleMenu() {
      var opening = menu.hidden;
      menu.hidden = !opening;
      menu.classList.toggle('is-open', opening);
      canvas.setAttribute('aria-expanded', opening ? 'true' : 'false');
      rig.triggerReaction(opening ? 'pat' : 'body', false);
      if (opening) {
        speak(DOCK_LINES[state.dockCursor % DOCK_LINES.length], false);
        state.dockCursor += 1;
      }
    }

    canvas.addEventListener('click', function (ev) {
      ev.stopPropagation();
      toggleMenu();
    });
    canvas.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        toggleMenu();
      } else if (ev.key === 'Escape') {
        closeMenu();
      }
    });
    document.addEventListener('click', function (ev) {
      if (!menu.hidden && !container.contains(ev.target)) closeMenu();
    });

    loadCharAssets('chibi', function () {
      rig.render(state.time, !state.reduced);
      drawDock();
    });

    return {
      rig: rig,
      container: container,
      syncMode: function () {
        if (modeTagEl) modeTagEl.textContent = state.mode === 'pixel' ? '点阵' : '原画';
      },
      speak: speak,
      draw: drawDock
    };
  }

  /* --------------------------------------------------------------------------
     5. 运行时终端「演示」增强 + 滚动渐显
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
    var pulse = el('span', 'oak-term-pulse');
    pulse.setAttribute('aria-hidden', 'true');
    demoTab.appendChild(pulse);
    demoTab.appendChild(el('span', '', '演示'));
    tabs.appendChild(demoTab);

    var panel = el('div', 'oak-demo-panel');
    panel.hidden = true;
    panel.setAttribute('role', 'tabpanel');
    var bar = el('div', 'oak-demo-bar');
    bar.appendChild(el('span', 'oak-demo-cmd', '$ oak channels demo --simulate'));
    bar.appendChild(el('span', 'oak-demo-note', '演示内容 · 非真实运行结果'));
    var replayBtn = el('button', 'oak-demo-replay', '重播');
    replayBtn.type = 'button';
    bar.appendChild(replayBtn);
    var linesWrap = el('div', 'oak-demo-lines');
    panel.appendChild(bar);
    panel.appendChild(linesWrap);
    board.appendChild(panel);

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
      line.appendChild(msg);
      linesWrap.appendChild(line);
      linesWrap.scrollTop = linesWrap.scrollHeight;
    }
    function play() {
      clearT();
      while (linesWrap.firstChild) linesWrap.removeChild(linesWrap.firstChild);
      if (state.reduced) {
        for (var i = 0; i < DEMO_LOGS.length; i++) addLine(DEMO_LOGS[i], false);
        return;
      }
      var idx = 0;
      (function step() {
        if (!open) return;
        var prev = linesWrap.querySelector('.oak-demo-cursor');
        if (prev && prev.parentNode) prev.parentNode.removeChild(prev);
        if (idx >= DEMO_LOGS.length) return;
        addLine(DEMO_LOGS[idx++], true);
        timer = window.setTimeout(step, 520);
      })();
    }
    function showOrig() {
      open = false; clearT();
      demoTab.classList.remove('is-active');
      demoTab.setAttribute('aria-selected', 'false');
      panel.hidden = true;
      for (var i = 0; i < origPanels.length; i++) origPanels[i].el.style.display = origPanels[i].display;
    }
    demoTab.addEventListener('click', function () {
      open = true;
      demoTab.classList.add('is-active');
      demoTab.setAttribute('aria-selected', 'true');
      var oTabs = tabs.querySelectorAll('button:not(.oak-demo-tab)');
      for (var ti = 0; ti < oTabs.length; ti++) oTabs[ti].setAttribute('aria-selected', 'false');
      for (var i = 0; i < origPanels.length; i++) origPanels[i].el.style.display = 'none';
      panel.hidden = false;
      play();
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
     6. 统一 60fps 主循环（驱动 WebGL 着色器 + 所有可见舞台 + Q 版 Dock）
     -------------------------------------------------------------------------- */
  function pickActiveStage() {
    var vw = window.innerWidth || 1280;
    var vh = window.innerHeight || 720;
    var best = null;
    for (var i = 0; i < state.stages.length; i++) {
      var st = state.stages[i];
      var r = st.host.getBoundingClientRect();
      st.visible = r.width > 30 && r.height > 30 && r.bottom > -20 && r.top < vh + 20 && r.right > -20 && r.left < vw + 20;
      if (st.visible && (!best || (st.isHero && !best.isHero))) {
        best = st;
      }
    }
    return best;
  }

  function frame(ts) {
    state.rafId = 0;
    if (state.hidden) return;
    var dt = state.lastTs ? Math.min(0.05, (ts - state.lastTs) / 1000) : 0.016;
    state.lastTs = ts;
    if (!state.reduced) state.time += dt;

    // Smooth pointer glow
    var activeP = state.pointerInside && (state.time - state.pointerMovedAt < 2.2);
    state.pointerAmt = lerp(state.pointerAmt, activeP ? 1 : 0, Math.min(1, dt * 6.5));
    state.pointerX = lerp(state.pointerX, state.pointerTargetX, Math.min(1, dt * 10));
    state.pointerY = lerp(state.pointerY, state.pointerTargetY, Math.min(1, dt * 10));

    // Advance click ripples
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
    var fineX = 3.2, fineY = 4.5;
    var coarseX = 9.0, coarseY = 17.0;
    var calmRect = { x: 0, y: 0, w: 0, h: 0 };

    // Calm box behind primary text column for razor legibility
    var copyEl = document.querySelector('#hero .hero-copy') || document.querySelector('#login-panel .login-copy');
    if (copyEl) {
      var cr = copyEl.getBoundingClientRect();
      if (cr.width > 20 && cr.height > 20) {
        calmRect = { x: cr.left, y: cr.top, w: cr.width, h: cr.height };
      }
    }

    // Update & render active stage
    if (active) {
      active.resizeLocal();
      var hr = active.host.getBoundingClientRect();
      var dr = active.computeDrawRect(hr.width, hr.height);
      figRect = { x: hr.left + dr.lx, y: hr.top + dr.ly, w: dr.w, h: dr.h };
      figCrop = dr.crop || [0, 0, 1, 1];
      active.figRect = figRect;
      active.lastCrop = figCrop;

      // Compute normalized gaze toward pointer relative to character's eye center!
      var eyeWorldX = figRect.x + figRect.w * 0.5;
      var eyeNormY = active.isHero ? (0.17 / figCrop[3]) : 0.42;
      var eyeWorldY = figRect.y + figRect.h * eyeNormY;
      var gx = 0, gy = 0;
      if (state.pointerAmt > 0.02) {
        gx = clamp((state.pointerX - eyeWorldX) / 280, -1, 1);
        gy = clamp((state.pointerY - eyeWorldY) / 240, -1, 1);
      } else if (!state.reduced) {
        // Gentle idle glance
        gx = Math.sin(state.time * 0.55) * 0.18;
        gy = Math.sin(state.time * 0.37) * 0.10;
      }

      active.rig.step(dt, state.time, gx, gy, !state.reduced);
      var drewRig = active.rig.render(state.time, !state.reduced);

      // On visible stage canvas: clear in WebGL pixel mode (shader draws it!), draw crisp rig in Art mode OR 2D fallback!
      var useShaderFig = drewRig && renderer && renderer.kind === 'webgl' && state.mode === 'pixel' && active.isHero;
      var vctx = active.vctx;
      if (vctx) {
        vctx.setTransform(active.dpr, 0, 0, active.dpr, 0, 0);
        vctx.clearRect(0, 0, active.localW, active.localH);
        if (drewRig && !useShaderFig) {
          // Crisp full-resolution Live2D-style character in Art mode (and Login Q-version!)
          vctx.drawImage(active.rig.canvas, dr.lx, dr.ly, dr.w, dr.h);
        }
      }
      // Subtle 3D perspective head-follow tilt on stage canvas for extra tactile Live2D depth
      if (active.canvas && !state.reduced) {
        var rY = (gx * 6.5).toFixed(2);
        var rX = (-gy * 4.0).toFixed(2);
        active.canvas.style.transform = 'perspective(900px) rotateY(' + rY + 'deg) rotateX(' + rX + 'deg)';
      }

      if (useShaderFig) {
        renderer.upload(active.rig.canvas);
        figOn = 1;
        fineX = 2.65;
        fineY = 3.7;
        coarseX = 9.0;
        coarseY = 17.5;
      }
    }

    // Clear hidden/inactive stages so they don't leave ghost frames
    for (var si = 0; si < state.stages.length; si++) {
      var st = state.stages[si];
      if (st !== active && st.vctx) {
        st.vctx.setTransform(st.dpr, 0, 0, st.dpr, 0, 0);
        st.vctx.clearRect(0, 0, st.localW, st.localH);
      }
    }

    // Draw background WebGL dot-matrix shader (with live character if active!)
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

    // Update & render live mini Chibi Docks
    for (var di = 0; di < state.docks.length; di++) {
      var dk = state.docks[di];
      var dkr = dk.container.getBoundingClientRect();
      if (dkr.width > 8 && dkr.height > 8) {
        var dgx = state.pointerAmt > 0.02 ? clamp((state.pointerX - (dkr.left + dkr.width * 0.5)) / 320, -1, 1) : 0;
        var dgy = state.pointerAmt > 0.02 ? clamp((state.pointerY - (dkr.top + dkr.height * 0.45)) / 260, -1, 1) : 0;
        dk.rig.step(dt, state.time, dgx, dgy, !state.reduced);
        dk.rig.render(state.time, !state.reduced);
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
    var next = mode === 'art' ? 'art' : 'pixel';
    state.mode = next;
    writeMode(next);
    for (var i = 0; i < state.stages.length; i++) state.stages[i].syncChip();
    for (var j = 0; j < state.docks.length; j++) state.docks[j].syncMode();
  }

  function getMode() {
    return state.mode;
  }

  function speak(text, opts) {
    var isSpam = Boolean(opts && opts.spam);
    if (state.stages.length) {
      state.stages[0].speak(text || '大肥鱼已就绪～', isSpam);
    } else if (state.docks.length) {
      state.docks[0].speak(text || '大肥鱼已就绪～', isSpam);
    }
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

    window.addEventListener('pointermove', function (ev) {
      state.pointerTargetX = ev.clientX;
      state.pointerTargetY = ev.clientY;
      if (state.pointerX < -999) {
        state.pointerX = ev.clientX;
        state.pointerY = ev.clientY;
      }
      state.pointerInside = true;
      state.pointerMovedAt = state.time;
    }, { passive: true });
    document.addEventListener('pointerleave', function () {
      state.pointerInside = false;
    });
    window.addEventListener('pointerdown', function (ev) {
      // Subtle ambient ripple anywhere user clicks empty background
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
      if (state.hidden && state.rafId) {
        window.cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      } else {
        ensureLoop();
      }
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
    // Test / inspection hook to trigger expression directly without DOM pointer tricks
    setExpression: function (name, duration) {
      for (var i = 0; i < state.stages.length; i++) {
        if (state.stages[i].visible) {
          state.stages[i].rig.setExpression(name, duration || 3.0);
          return state.stages[i].charKey;
        }
      }
      if (state.docks.length) {
        state.docks[0].rig.setExpression(name, duration || 3.0);
        return 'dock';
      }
      return null;
    },
    setGaze: function (gx, gy) {
      for (var i = 0; i < state.stages.length; i++) {
        state.stages[i].rig.gazeX = clamp(gx, -1, 1);
        state.stages[i].rig.gazeY = clamp(gy, -1, 1);
      }
      state.pointerTargetX = (window.innerWidth || 1280) * (0.5 + gx * 0.42);
      state.pointerTargetY = (window.innerHeight || 720) * (0.4 + gy * 0.35);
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
          return { key: s.charKey, visible: s.visible, expr: s.rig.expr, figRect: s.figRect };
        }),
        docks: state.docks.length
      };
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
