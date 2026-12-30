(function () {
  'use strict';

  var MODE_KEY = 'oak-stage-mode';
  var IMG_SRC = '/assets/dafeiyu.png';
  var GRID_W = 72;
  var GRID_H = 66;
  var SPAM_WINDOW = 1600;
  var SPAM_COUNT = 4;

  var NORMAL_LINES = [
    '肥鱼值班中！今天也要稳稳调度每一个 Agent。',
    '全链观测已就绪，多端消息队列安静又顺畅。',
    '科研控制平面运转良好，要一起查查记忆节点吗？',
    '轻轻摸摸头，灵感和吞吐都会慢慢涨起来。',
    '别看我圆滚滚的，并发调度可是很靠谱的哦！',
    'QQ、贴吧和飞书通道都排队听候指令啦。',
    '有空去记忆观测台逛逛，旧线索都整理好了。',
    '点一下左下角切换点阵，看看我的像素分身！'
  ];

  var SPAM_LINES = [
    '再点就要触发限流啦！',
    '呀呀！呆毛要被你戳歪了！',
    '再戳我真要调用拉黑工具咯～',
    '警告：肥鱼情绪值 429 Too Many Boops！'
  ];

  var DOCK_LINES = [
    '肥鱼就在右下角随时待命～',
    '需要传送到多端枢纽或记忆观测台吗？',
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
    assetStatus: 'idle',
    assetSource: null,
    assetW: 762,
    assetH: 700,
    cells: [],
    edgeCells: [],
    dotCells: [],
    stages: [],
    docks: [],
    dotBoard: null,
    assetCallbacks: [],
    lineCursor: 0,
    spamCursor: 0,
    dockCursor: 0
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

  function clamp(v, min, max) {
    return v < min ? min : (v > max ? max : v);
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    var radius = Math.min(r, w * 0.5, h * 0.5);
    if (radius <= 0.1) {
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      return;
    }
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  function pickNext(arr, key) {
    var idx = state[key] % arr.length;
    state[key] = idx + 1;
    return arr[idx];
  }

  function updateMotionFlags() {
    state.hidden = Boolean(document.hidden);
    if (window.matchMedia) {
      state.reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
  }

  function createFallbackWhale() {
    var c = document.createElement('canvas');
    c.width = 762;
    c.height = 700;
    var ctx = c.getContext('2d');
    if (!ctx) return c;

    ctx.save();
    ctx.translate(381, 378);

    var tailGrad = ctx.createLinearGradient(-280, -90, -160, 80);
    tailGrad.addColorStop(0, '#0b8778');
    tailGrad.addColorStop(1, '#23ad98');
    ctx.fillStyle = tailGrad;
    ctx.beginPath();
    ctx.moveTo(-175, 16);
    ctx.quadraticCurveTo(-290, -70, -322, -16);
    ctx.quadraticCurveTo(-295, 22, -238, 22);
    ctx.quadraticCurveTo(-290, 82, -264, 120);
    ctx.quadraticCurveTo(-210, 96, -158, 48);
    ctx.closePath();
    ctx.fill();

    var bodyGrad = ctx.createRadialGradient(-20, -90, 40, 10, 20, 270);
    bodyGrad.addColorStop(0, '#72ebd0');
    bodyGrad.addColorStop(0.55, '#25b39c');
    bodyGrad.addColorStop(1, '#0b8778');
    ctx.fillStyle = bodyGrad;
    ctx.beginPath();
    ctx.ellipse(12, 8, 226, 178, -0.05, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#ebfaf5';
    ctx.beginPath();
    ctx.ellipse(26, 94, 176, 86, -0.03, 0, Math.PI);
    ctx.quadraticCurveTo(18, 176, -150, 90);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#189e8b';
    ctx.beginPath();
    ctx.moveTo(-12, -166);
    ctx.quadraticCurveTo(32, -252, 86, -182);
    ctx.quadraticCurveTo(36, -184, 18, -162);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#132f29';
    ctx.beginPath();
    ctx.arc(-52, -12, 22, 0, Math.PI * 2);
    ctx.arc(98, -18, 22, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(-44, -20, 7.5, 0, Math.PI * 2);
    ctx.arc(106, -26, 7.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = 'rgba(255, 138, 148, 0.45)';
    ctx.beginPath();
    ctx.ellipse(-86, 26, 26, 14, 0, 0, Math.PI * 2);
    ctx.ellipse(134, 20, 26, 14, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = '#17302b';
    ctx.lineWidth = 9;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-4, 28);
    ctx.quadraticCurveTo(22, 54, 48, 26);
    ctx.stroke();

    ctx.restore();
    return c;
  }

  function sampleSource(source, w, h) {
    state.assetSource = source;
    state.assetW = w || 762;
    state.assetH = h || 700;

    var off = document.createElement('canvas');
    off.width = GRID_W;
    off.height = GRID_H;
    var ctx = off.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, GRID_W, GRID_H);
    ctx.drawImage(source, 0, 0, GRID_W, GRID_H);

    var data;
    try {
      data = ctx.getImageData(0, 0, GRID_W, GRID_H).data;
    } catch (err) {
      return;
    }

    var alphaGrid = new Uint8Array(GRID_W * GRID_H);
    var i;
    for (i = 0; i < GRID_W * GRID_H; i++) {
      alphaGrid[i] = data[i * 4 + 3];
    }

    var cells = [];
    var edges = [];
    var dots = [];
    var x;
    var y;
    for (y = 0; y < GRID_H; y++) {
      for (x = 0; x < GRID_W; x++) {
        var idx = y * GRID_W + x;
        var a = alphaGrid[idx];
        if (a < 28) continue;

        var p = idx * 4;
        var r = data[p];
        var g = data[p + 1];
        var b = data[p + 2];
        var color = 'rgb(' + r + ',' + g + ',' + b + ')';
        var isEdge =
          x === 0 || y === 0 || x === GRID_W - 1 || y === GRID_H - 1 ||
          alphaGrid[idx - 1] < 40 || alphaGrid[idx + 1] < 40 ||
          alphaGrid[idx - GRID_W] < 40 || alphaGrid[idx + GRID_W] < 40;

        var cell = {
          nx: (x + 0.5) / GRID_W,
          ny: (y + 0.5) / GRID_H,
          r: r,
          g: g,
          b: b,
          a: a / 255,
          color: color,
          edge: isEdge
        };
        cells.push(cell);
        if (isEdge && (x + y) % 2 === 0) edges.push(cell);
        dots.push(cell);
      }
    }

    state.cells = cells;
    state.edgeCells = edges;
    state.dotCells = dots;
  }

  function flushAssetCallbacks() {
    var list = state.assetCallbacks.slice();
    state.assetCallbacks.length = 0;
    var i;
    for (i = 0; i < list.length; i++) {
      list[i]();
    }
  }

  function loadAsset(cb) {
    if (cb) {
      if (state.assetStatus === 'ready' || state.assetStatus === 'fallback') {
        cb();
      } else {
        state.assetCallbacks.push(cb);
      }
    }
    if (state.assetStatus !== 'idle') return;
    state.assetStatus = 'loading';

    var img = new Image();
    img.decoding = 'async';
    img.onload = function () {
      sampleSource(img, img.naturalWidth || 762, img.naturalHeight || 700);
      state.assetStatus = 'ready';
      flushAssetCallbacks();
    };
    img.onerror = function () {
      var fallback = createFallbackWhale();
      sampleSource(fallback, fallback.width, fallback.height);
      state.assetStatus = 'fallback';
      flushAssetCallbacks();
    };
    img.src = IMG_SRC;
  }

  function elevateStaticContainers() {
    var children = document.body.children;
    var i;
    for (i = 0; i < children.length; i++) {
      var node = children[i];
      if (!node || node.nodeType !== 1) continue;
      var tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'TEMPLATE') continue;
      if (node.classList.contains('oak-dot-board') || node.classList.contains('oak-float-dock')) continue;
      if (node.id === 'dock-tile') continue;
      var cs = window.getComputedStyle(node);
      if (cs.position === 'static') {
        node.classList.add('oak-content-layer');
      }
    }
  }

  function createDotBoard() {
    var canvas = el('canvas', 'oak-dot-board');
    canvas.setAttribute('aria-hidden', 'true');
    document.body.insertBefore(canvas, document.body.firstChild);
    var ctx = canvas.getContext('2d');
    if (!ctx) return null;

    var board = {
      canvas: canvas,
      ctx: ctx,
      w: 0,
      h: 0,
      dpr: 1,
      spacing: 14,
      px: -9999,
      py: -9999,
      targetX: -9999,
      targetY: -9999,
      lastRippleX: -9999,
      lastRippleY: -9999,
      ripples: [],
      rafId: 0,
      running: false,
      time: 0
    };

    function resize() {
      var w = window.innerWidth;
      var h = window.innerHeight;
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      board.w = w;
      board.h = h;
      board.dpr = dpr;
      canvas.width = Math.max(1, Math.floor(w * dpr));
      canvas.height = Math.max(1, Math.floor(h * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!board.running) drawFrame(board.time);
    }

    function pushRipple(x, y, force) {
      if (!force) {
        var dx = x - board.lastRippleX;
        var dy = y - board.lastRippleY;
        if (dx * dx + dy * dy < 3200) return;
      }
      board.lastRippleX = x;
      board.lastRippleY = y;
      board.ripples.push({ x: x, y: y, t: 0 });
      if (board.ripples.length > 6) board.ripples.shift();
    }

    function drawFrame(t) {
      var w = board.w;
      var h = board.h;
      var step = board.spacing;
      ctx.clearRect(0, 0, w, h);

      var cols = Math.ceil(w / step) + 1;
      var rows = Math.ceil(h / step) + 1;
      var offsetX = (w - (cols - 1) * step) * 0.5;
      var offsetY = (h - (rows - 1) * step) * 0.5;

      var ix;
      var iy;
      for (iy = 0; iy < rows; iy++) {
        var baseY = offsetY + iy * step;
        for (ix = 0; ix < cols; ix++) {
          var baseX = offsetX + ix * step;
          var wave = Math.sin(baseX * 0.009 + baseY * 0.007 - t * 1.15) * 0.5 + 0.5;
          var wave2 = Math.cos(baseX * 0.006 - baseY * 0.008 + t * 0.72) * 0.5 + 0.5;
          var energy = wave * 0.34 + wave2 * 0.14;

          var dxp = baseX - board.px;
          var dyp = baseY - board.py;
          var distSq = dxp * dxp + dyp * dyp;
          if (distSq < 48400) {
            var prox = 1 - Math.sqrt(distSq) / 220;
            energy += prox * prox * 0.85;
          }

          var rIdx;
          for (rIdx = 0; rIdx < board.ripples.length; rIdx++) {
            var rp = board.ripples[rIdx];
            var rdx = baseX - rp.x;
            var rdy = baseY - rp.y;
            var rdist = Math.sqrt(rdx * rdx + rdy * rdy);
            var radius = rp.t * 360;
            var band = Math.abs(rdist - radius);
            if (band < 68) {
              var fade = Math.max(0, 1 - rp.t / 1.9);
              energy += (1 - band / 68) * fade * 0.96;
            }
          }

          energy = clamp(energy, 0, 1);
          // VibeAI-style vertical rounded mint bars across the full viewport
          var dotW = 4.2 + energy * 1.4;
          var dotH = 9.0 + energy * 6.5;
          var shiftY = Math.sin(t * 1.2 + ix * 0.28 + iy * 0.18) * (1.2 + energy * 2.4);

          if (energy > 0.62) {
            ctx.fillStyle = 'rgba(20, 184, 154, ' + (0.42 + energy * 0.34).toFixed(3) + ')';
          } else if (energy > 0.36) {
            ctx.fillStyle = 'rgba(72, 206, 178, ' + (0.28 + energy * 0.28).toFixed(3) + ')';
          } else {
            ctx.fillStyle = 'rgba(130, 218, 196, ' + (0.19 + wave * 0.16).toFixed(3) + ')';
          }

          roundRectPath(ctx, baseX - dotW * 0.5, baseY - dotH * 0.5 + shiftY, dotW, dotH, dotW * 0.5);
          ctx.fill();
        }
      }
    }

    var lastTime = 0;
    function tick(now) {
      if (!board.running) return;
      var dt = lastTime ? Math.min(0.05, (now - lastTime) * 0.001) : 0.016;
      lastTime = now;
      board.time += dt;

      board.px = lerp(board.px, board.targetX, Math.min(1, dt * 8));
      board.py = lerp(board.py, board.targetY, Math.min(1, dt * 8));

      var i;
      for (i = board.ripples.length - 1; i >= 0; i--) {
        board.ripples[i].t += dt;
        if (board.ripples[i].t > 1.95) board.ripples.splice(i, 1);
      }

      drawFrame(board.time);
      board.rafId = window.requestAnimationFrame(tick);
    }

    board.syncLoop = function () {
      var shouldRun = !state.hidden && !state.reduced;
      if (shouldRun && !board.running) {
        board.running = true;
        lastTime = 0;
        board.rafId = window.requestAnimationFrame(tick);
      } else if (!shouldRun && board.running) {
        board.running = false;
        if (board.rafId) window.cancelAnimationFrame(board.rafId);
        board.rafId = 0;
        drawFrame(board.time);
      } else if (!shouldRun) {
        drawFrame(board.time);
      }
    };

    function onMove(ev) {
      if (state.reduced) return;
      var p = ev.touches ? ev.touches[0] : ev;
      if (!p) return;
      board.targetX = p.clientX;
      board.targetY = p.clientY;
      if (board.px < -1000) {
        board.px = p.clientX;
        board.py = p.clientY;
      }
      pushRipple(p.clientX, p.clientY, false);
    }

    function onDown(ev) {
      if (state.reduced) return;
      var p = ev.touches ? ev.touches[0] : ev;
      if (!p) return;
      board.targetX = p.clientX;
      board.targetY = p.clientY;
      pushRipple(p.clientX, p.clientY, true);
    }

    function onLeave() {
      board.targetX = -9999;
      board.targetY = -9999;
    }

    window.addEventListener('resize', resize, { passive: true });
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerdown', onDown, { passive: true });
    document.addEventListener('pointerleave', onLeave, { passive: true });

    resize();
    board.syncLoop();
    return board;
  }

  function showBubbleEl(bubble, text, isSpam, timerRef, hideDelay) {
    if (!bubble) return;
    bubble.textContent = text;
    bubble.classList.remove('oak-bubble-pop', 'oak-bubble-spam');
    if (isSpam) bubble.classList.add('oak-bubble-spam');
    bubble.hidden = false;
    void bubble.offsetWidth;
    bubble.classList.add('oak-bubble-pop');
    if (timerRef.id) window.clearTimeout(timerRef.id);
    timerRef.id = window.setTimeout(function () {
      bubble.hidden = true;
      bubble.classList.remove('oak-bubble-pop', 'oak-bubble-spam');
    }, hideDelay || 3400);
  }

  function mountStage(host) {
    if (!host || host.dataset.oakStageMounted === '1') return null;
    host.dataset.oakStageMounted = '1';
    host.classList.add('oak-stage-host');

    var legacyList = host.querySelectorAll('canvas[data-stage]');
    var li;
    for (li = 0; li < legacyList.length; li++) {
      var legacy = legacyList[li];
      legacy.classList.add('oak-legacy-canvas');
      legacy.style.opacity = '0';
      legacy.style.pointerEvents = 'none';
      legacy.setAttribute('aria-hidden', 'true');
    }

      // Hide old pixel badge caption cleanly when interactive stage is mounted
      var oldCaps = host.querySelectorAll('.stage-cap');
      for (var ci = 0; ci < oldCaps.length; ci++) oldCaps[ci].style.display = 'none';
      // Hide old button wrapper pointer hit so mascot canvas receives hover/click cleanly
      var oldArts = host.querySelectorAll('.stage-art');
      for (var ai = 0; ai < oldArts.length; ai++) oldArts[ai].style.pointerEvents = 'none';

      var canvas = el('canvas', 'oak-mascot-canvas');
    canvas.setAttribute('role', 'button');
    canvas.setAttribute('tabindex', '0');
    canvas.setAttribute('aria-label', '互动大肥鱼，点击对话');
    host.appendChild(canvas);

    var chip = el('button', 'oak-mode-chip');
    chip.type = 'button';
    chip.setAttribute('aria-label', '切换原画与点阵模式');
    var chipDot = el('span', 'oak-mode-chip-dot');
    chipDot.setAttribute('aria-hidden', 'true');
    var labelArt = el('span', 'oak-mode-chip-label', '原画');
    var chipSep = el('span', 'oak-mode-chip-sep', '/');
    chipSep.setAttribute('aria-hidden', 'true');
    var labelPixel = el('span', 'oak-mode-chip-label', '点阵');
    chip.appendChild(chipDot);
    chip.appendChild(labelArt);
    chip.appendChild(chipSep);
    chip.appendChild(labelPixel);
    host.appendChild(chip);

    var bubble = el('div', 'oak-stage-bubble');
    bubble.hidden = true;
    bubble.setAttribute('role', 'status');
    bubble.setAttribute('aria-live', 'polite');
    host.appendChild(bubble);

    var ctx = canvas.getContext('2d');
    if (!ctx) return null;

    var stage = {
      host: host,
      canvas: canvas,
      ctx: ctx,
      chip: chip,
      labelArt: labelArt,
      labelPixel: labelPixel,
      bubble: bubble,
      bubbleTimer: { id: 0 },
      w: 240,
      h: 220,
      dpr: 1,
      px: -9999,
      py: -9999,
      tiltX: 0,
      tiltY: 0,
      targetTiltX: 0,
      targetTiltY: 0,
      blend: state.mode === 'pixel' ? 1 : 0,
      sx: 1,
      sy: 1,
      svx: 0,
      svy: 0,
      time: 0,
      hovering: false,
      clicks: [],
      edgeParticles: [],
      dotParticles: [],
      sparks: [],
      rafId: 0,
      running: false
    };

    function syncChip() {
      var isPixel = state.mode === 'pixel';
      chip.setAttribute('aria-pressed', isPixel ? 'true' : 'false');
      labelArt.classList.toggle('is-active', !isPixel);
      labelPixel.classList.toggle('is-active', isPixel);
    }

    function rebuildParticles() {
      stage.edgeParticles = [];
      stage.dotParticles = [];
      var i;
      for (i = 0; i < state.edgeCells.length; i++) {
        var ec = state.edgeCells[i];
        stage.edgeParticles.push({
          nx: ec.nx,
          ny: ec.ny,
          color: ec.color,
          ox: 0,
          oy: 0,
          vx: 0,
          vy: 0,
          size: 2.2 + (i % 3) * 0.65
        });
      }
      for (i = 0; i < state.dotCells.length; i++) {
        var dc = state.dotCells[i];
        stage.dotParticles.push({
          nx: dc.nx,
          ny: dc.ny,
          color: dc.color,
          a: dc.a,
          ox: 0,
          oy: 0,
          vx: 0,
          vy: 0
        });
      }
    }

    function getDrawRect() {
      var pad = Math.min(stage.w, stage.h) * 0.03;
      var availW = Math.max(40, stage.w - pad * 2);
      var availH = Math.max(40, stage.h - pad * 2);
      var aspect = state.assetW / state.assetH;
      var dw = availW;
      var dh = dw / aspect;
      if (dh > availH) {
        dh = availH;
        dw = dh * aspect;
      }
      return {
        x: (stage.w - dw) * 0.5,
        y: (stage.h - dh) * 0.5,
        w: dw,
        h: dh
      };
    }

    function spawnSparks(cx, cy) {
      var palette = ['#23ad98', '#6ee7c8', '#0b8778', '#fbbf24', '#f472b6', '#ffffff'];
      var count = state.reduced ? 0 : 16;
      var i;
      for (i = 0; i < count; i++) {
        var angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.45;
        var speed = 95 + Math.random() * 145;
        stage.sparks.push({
          x: cx,
          y: cy,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 40,
          size: 3 + Math.random() * 4.2,
          color: palette[i % palette.length],
          life: 0,
          maxLife: 0.52 + Math.random() * 0.32
        });
      }
    }

    function speak(text, isSpam) {
      var rect = host.getBoundingClientRect();
      bubble.style.left = '50%';
      bubble.style.right = 'auto';
      bubble.style.top = rect.top < 76 ? '8px' : '-14px';
      bubble.style.transform = rect.top < 76 ? 'translate(-50%, 0)' : 'translate(-50%, -100%)';
      showBubbleEl(bubble, text, Boolean(isSpam), stage.bubbleTimer, isSpam ? 3600 : 3200);
    }

    function interact() {
      var now = Date.now();
      stage.clicks.push(now);
      while (stage.clicks.length && now - stage.clicks[0] > SPAM_WINDOW) {
        stage.clicks.shift();
      }
      var isSpam = stage.clicks.length >= SPAM_COUNT;
      var text = isSpam ? pickNext(SPAM_LINES, 'spamCursor') : pickNext(NORMAL_LINES, 'lineCursor');
      speak(text, isSpam);

      if (!state.reduced) {
        stage.sx = isSpam ? 1.24 : 1.18;
        stage.sy = isSpam ? 0.76 : 0.82;
        stage.svx = 0;
        stage.svy = 0;
        spawnSparks(stage.w * 0.5, stage.h * 0.46);
        var j;
        for (j = 0; j < stage.edgeParticles.length; j++) {
          var ep = stage.edgeParticles[j];
          var ang = Math.atan2(ep.ny - 0.5, ep.nx - 0.5);
          ep.vx += Math.cos(ang) * (90 + Math.random() * 110);
          ep.vy += Math.sin(ang) * (90 + Math.random() * 110);
        }
      }
    }

    function resize() {
      var rect = host.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 20) return;
      var w = Math.max(120, Math.round(rect.width));
      var h = Math.max(120, Math.round(rect.height));
      if (w === stage.w && h === stage.h && stage.dpr === Math.min(window.devicePixelRatio || 1, 2)) return;
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      stage.w = w;
      stage.h = h;
      stage.dpr = dpr;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!stage.running) render(0);
    }

    function updateParticleGroup(list, rect, dt, radius, force, maxDisp) {
      var i;
      for (i = 0; i < list.length; i++) {
        var p = list[i];
        var hx = rect.x + p.nx * rect.w;
        var hy = rect.y + p.ny * rect.h;
        var cx = hx + p.ox;
        var cy = hy + p.oy;

        if (stage.hovering) {
          var dx = cx - stage.px;
          var dy = cy - stage.py;
          var distSq = dx * dx + dy * dy;
          if (distSq > 0.01 && distSq < radius * radius) {
            var dist = Math.sqrt(distSq);
            var push = (1 - dist / radius) * force * dt;
            p.vx += (dx / dist) * push;
            p.vy += (dy / dist) * push;
          }
        }

        p.vx += (-p.ox * 58 - p.vx * 8.5) * dt;
        p.vy += (-p.oy * 58 - p.vy * 8.5) * dt;
        p.ox = clamp(p.ox + p.vx * dt, -maxDisp, maxDisp);
        p.oy = clamp(p.oy + p.vy * dt, -maxDisp, maxDisp);
      }
    }

    function render(dt) {
      var liveRect = host.getBoundingClientRect();
      if (liveRect.width >= 20 && liveRect.height >= 20 && (Math.round(liveRect.width) !== stage.w || Math.round(liveRect.height) !== stage.h)) {
        resize();
      }
      ctx.clearRect(0, 0, stage.w, stage.h);
      if (!state.assetSource) return;

      var targetBlend = state.mode === 'pixel' ? 1 : 0;
      if (state.reduced) {
        stage.blend = targetBlend;
        stage.tiltX = 0;
        stage.tiltY = 0;
        stage.sx = 1;
        stage.sy = 1;
      } else {
        stage.time += dt;
        stage.blend = lerp(stage.blend, targetBlend, Math.min(1, dt * 8.5));
        stage.tiltX = lerp(stage.tiltX, stage.targetTiltX, Math.min(1, dt * 7.5));
        stage.tiltY = lerp(stage.tiltY, stage.targetTiltY, Math.min(1, dt * 7.5));

        stage.svx += ((1 - stage.sx) * 190 - stage.svx * 13) * dt;
        stage.svy += ((1 - stage.sy) * 190 - stage.svy * 13) * dt;
        stage.sx = clamp(stage.sx + stage.svx * dt, 0.72, 1.32);
        stage.sy = clamp(stage.sy + stage.svy * dt, 0.72, 1.32);

        canvas.style.transform =
          'rotateX(' + stage.tiltX.toFixed(2) + 'deg) rotateY(' + stage.tiltY.toFixed(2) + 'deg)';
      }

      var rect = getDrawRect();
      var bob = state.reduced ? 0 : Math.sin(stage.time * 2.1) * 5.2;
      var cx = rect.x + rect.w * 0.5;
      var cy = rect.y + rect.h * 0.5 + bob;

      var drawRect = {
        x: cx - rect.w * 0.5,
        y: cy - rect.h * 0.5,
        w: rect.w,
        h: rect.h
      };

      if (!state.reduced) {
        updateParticleGroup(stage.edgeParticles, drawRect, dt, 68, 920, 42);
        updateParticleGroup(stage.dotParticles, drawRect, dt, 64, 780, 34);
      }

      var artAlpha = clamp(1 - stage.blend, 0, 1);
      var pixelAlpha = clamp(stage.blend, 0, 1);

      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(stage.sx, stage.sy);
      ctx.translate(-cx, -cy);

      if (artAlpha > 0.01) {
        ctx.save();
        ctx.globalAlpha = artAlpha;
        ctx.shadowColor = 'rgba(11, 135, 120, 0.22)';
        ctx.shadowBlur = 18;
        ctx.shadowOffsetY = 10;
        ctx.drawImage(state.assetSource, drawRect.x, drawRect.y, drawRect.w, drawRect.h);
        ctx.restore();

        var ei;
        for (ei = 0; ei < stage.edgeParticles.length; ei++) {
          var ep = stage.edgeParticles[ei];
          var disp = Math.abs(ep.ox) + Math.abs(ep.oy);
          if (disp < 2.2) continue;
          ctx.save();
          ctx.globalAlpha = artAlpha * clamp(disp / 24, 0, 0.92);
          ctx.fillStyle = ep.color;
          ctx.beginPath();
          ctx.arc(drawRect.x + ep.nx * drawRect.w + ep.ox, drawRect.y + ep.ny * drawRect.h + ep.oy, ep.size, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }

      if (pixelAlpha > 0.01) {
        // Render crisp VibeAI-style full-resolution dot-matrix mosaic from the sampled 72×66 grid
        var cellW = drawRect.w / GRID_W;
        var cellH = drawRect.h / GRID_H;
        var bw = Math.max(1.8, cellW * 0.86);
        var bh = Math.max(2.0, cellH * 0.88);
        var br = Math.min(bw, bh) * 0.32;
        // Soft subtle underlay silhouette so the face/eyes read unmistakably clear
        ctx.save();
        ctx.globalAlpha = pixelAlpha * 0.32;
        ctx.drawImage(state.assetSource, drawRect.x, drawRect.y, drawRect.w, drawRect.h);
        ctx.restore();
        var di;
        for (di = 0; di < stage.dotParticles.length; di++) {
          var dp = stage.dotParticles[di];
          var waveY = state.reduced ? 0 : Math.sin(stage.time * 2.4 + dp.nx * 7 + dp.ny * 5) * 0.9;
          var px = drawRect.x + dp.nx * drawRect.w + dp.ox - bw * 0.5;
          var py = drawRect.y + dp.ny * drawRect.h + dp.oy + waveY - bh * 0.5;
          ctx.globalAlpha = pixelAlpha * Math.min(1, dp.a * 1.08);
          ctx.fillStyle = dp.color;
          roundRectPath(ctx, px, py, bw, bh, br);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      }

      ctx.restore();

      var si;
      for (si = stage.sparks.length - 1; si >= 0; si--) {
        var sp = stage.sparks[si];
        sp.life += dt;
        if (sp.life >= sp.maxLife) {
          stage.sparks.splice(si, 1);
          continue;
        }
        sp.vy += 260 * dt;
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        var ratio = 1 - sp.life / sp.maxLife;
        ctx.save();
        ctx.globalAlpha = ratio;
        ctx.fillStyle = sp.color;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sp.size * (0.4 + ratio * 0.6), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    var last = 0;
    function tick(now) {
      if (!stage.running) return;
      var dt = last ? Math.min(0.05, (now - last) * 0.001) : 0.016;
      last = now;
      render(dt);
      stage.rafId = window.requestAnimationFrame(tick);
    }

    stage.syncChip = syncChip;
    stage.speak = speak;
    stage.refreshAsset = function () {
      rebuildParticles();
      render(0);
    };
    stage.syncLoop = function () {
      var shouldRun = !state.hidden && !state.reduced;
      if (shouldRun && !stage.running) {
        stage.running = true;
        last = 0;
        stage.rafId = window.requestAnimationFrame(tick);
      } else if (!shouldRun && stage.running) {
        stage.running = false;
        if (stage.rafId) window.cancelAnimationFrame(stage.rafId);
        stage.rafId = 0;
        canvas.style.transform = '';
        render(0);
      } else if (!shouldRun) {
        render(0);
      }
    };

    canvas.addEventListener('pointermove', function (ev) {
      var r = canvas.getBoundingClientRect();
      stage.px = ev.clientX - r.left;
      stage.py = ev.clientY - r.top;
      stage.hovering = true;
      var nx = (stage.px / Math.max(1, r.width)) - 0.5;
      var ny = (stage.py / Math.max(1, r.height)) - 0.5;
      stage.targetTiltY = clamp(nx * 16, -9, 9);
      stage.targetTiltX = clamp(-ny * 14, -8, 8);
    }, { passive: true });

    canvas.addEventListener('pointerleave', function () {
      stage.hovering = false;
      stage.px = -9999;
      stage.py = -9999;
      stage.targetTiltX = 0;
      stage.targetTiltY = 0;
    }, { passive: true });

    canvas.addEventListener('click', interact);
    canvas.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        interact();
      }
    });

    chip.addEventListener('click', function (ev) {
      ev.stopPropagation();
      setMode(state.mode === 'art' ? 'pixel' : 'art');
      speak(state.mode === 'pixel' ? '已切换为经典点阵分身！' : '已切回高清原画立绘～', false);
    });

    window.addEventListener('resize', resize, { passive: true });
    if (typeof window.ResizeObserver === 'function') {
      try {
        var ro = new window.ResizeObserver(function () { resize(); });
        ro.observe(host);
      } catch (err) {}
    }

    syncChip();
    resize();
    loadAsset(function () {
      rebuildParticles();
      render(0);
    });
    stage.syncLoop();
    return stage;
  }

  function createMenuItem(label, tagText, onClick, href) {
    var node = href ? el('a', 'oak-dock-menu-item') : el('button', 'oak-dock-menu-item');
    if (href) {
      node.href = href;
    } else {
      node.type = 'button';
    }
    var title = el('span', '', label);
    node.appendChild(title);
    if (tagText) {
      var tag = el('span', 'oak-dock-menu-tag', tagText);
      node.appendChild(tag);
    }
    if (onClick) {
      node.addEventListener('click', onClick);
    }
    return node;
  }

  function mountDock(container, isSubpage) {
    if (!container || container.dataset.oakDockMounted === '1') return null;
    container.dataset.oakDockMounted = '1';

    var host = el('div', 'oak-dock-host');
    var canvas = el('canvas', 'oak-dock-canvas');
    canvas.setAttribute('role', 'button');
    canvas.setAttribute('tabindex', '0');
    canvas.setAttribute('aria-label', '大肥鱼快捷菜单');
    canvas.setAttribute('aria-expanded', 'false');
    host.appendChild(canvas);

    var bubble = el('div', 'oak-dock-bubble');
    bubble.hidden = true;
    bubble.setAttribute('role', 'status');
    bubble.setAttribute('aria-live', 'polite');

    var menu = el('div', 'oak-dock-menu');
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    var head = el('div', 'oak-dock-menu-head', '大肥鱼快捷导航');
    menu.appendChild(head);

    var modeTagEl = null;

    function closeMenu() {
      menu.hidden = true;
      canvas.setAttribute('aria-expanded', 'false');
    }

    function scrollToTop() {
      closeMenu();
      window.scrollTo({ top: 0, behavior: state.reduced ? 'auto' : 'smooth' });
    }

    menu.appendChild(createMenuItem('回到顶部', 'Top', scrollToTop));

    var modeBtn = createMenuItem('切换原画 / 点阵', state.mode === 'pixel' ? '点阵' : '原画', function () {
      setMode(state.mode === 'art' ? 'pixel' : 'art');
      speak(state.mode === 'pixel' ? '迷你点阵已上线！' : '迷你原画已上线！', false);
      closeMenu();
    });
    modeTagEl = modeBtn.querySelector('.oak-dock-menu-tag');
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
    }

    container.appendChild(bubble);
    container.appendChild(menu);
    container.appendChild(host);

    var ctx = canvas.getContext('2d');
    var bubbleTimer = { id: 0 };
    var dock = {
      container: container,
      host: host,
      canvas: canvas,
      bubble: bubble,
      menu: menu,
      syncMode: function () {
        if (modeTagEl) modeTagEl.textContent = state.mode === 'pixel' ? '点阵' : '原画';
        draw();
      },
      speak: speak,
      refreshAsset: draw
    };

    function draw() {
      if (!ctx) return;
      var rect = host.getBoundingClientRect();
      var w = Math.max(40, Math.round(rect.width || 56));
      var h = Math.max(40, Math.round(rect.height || 56));
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      if (!state.assetSource) return;

      var pad = 4;
      var aw = w - pad * 2;
      var ah = h - pad * 2;
      var aspect = state.assetW / state.assetH;
      var dw = aw;
      var dh = dw / aspect;
      if (dh > ah) {
        dh = ah;
        dw = dh * aspect;
      }
      var dx = (w - dw) * 0.5;
      var dy = (h - dh) * 0.5;

      if (state.mode === 'pixel' && state.dotCells.length) {
        var bw = Math.max(1.4, (dw / (GRID_W * 0.5)) * 0.9);
        var bh = Math.max(1.4, (dh / (GRID_H * 0.5)) * 0.9);
        var i;
        for (i = 0; i < state.dotCells.length; i += 2) {
          var c = state.dotCells[i];
          ctx.fillStyle = c.color;
          ctx.fillRect(dx + c.nx * dw - bw * 0.5, dy + c.ny * dh - bh * 0.5, bw, bh);
        }
      } else {
        ctx.drawImage(state.assetSource, dx, dy, dw, dh);
      }
    }

    function speak(text, isSpam) {
      showBubbleEl(bubble, text, Boolean(isSpam), bubbleTimer, 3000);
    }

    function toggleMenu() {
      var opening = menu.hidden;
      menu.hidden = !opening;
      canvas.setAttribute('aria-expanded', opening ? 'true' : 'false');
      if (opening) {
        speak(pickNext(DOCK_LINES, 'dockCursor'), false);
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
      }
    });

    document.addEventListener('click', function (ev) {
      if (!menu.hidden && !container.contains(ev.target)) closeMenu();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !menu.hidden) closeMenu();
    });

    window.addEventListener('resize', draw, { passive: true });
    loadAsset(draw);
    return dock;
  }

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
    demoTab.setAttribute('aria-label', '查看渠道同步演示');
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
    replayBtn.setAttribute('aria-label', '重播演示日志');
    bar.appendChild(replayBtn);

    var linesWrap = el('div', 'oak-demo-lines');
    panel.appendChild(bar);
    panel.appendChild(linesWrap);
    board.appendChild(panel);

    var origPanels = [];
    var children = board.children;
    var ci;
    for (ci = 0; ci < children.length; ci++) {
      var child = children[ci];
      if (child === panel || child === tabs || child.contains(tabs)) continue;
      if (child.tagName === 'HEADER') continue;
      origPanels.push({ el: child, display: child.style.display });
    }

    var timer = 0;
    var isDemoOpen = false;

    function clearTimer() {
      if (timer) {
        window.clearTimeout(timer);
        timer = 0;
      }
    }

    function appendDemoLine(item, withCursor) {
      var line = el('div', 'oak-demo-line');
      line.appendChild(el('span', 'oak-demo-ts', item.ts));
      line.appendChild(el('span', 'oak-demo-tag', item.tag));
      var msg = el('span', 'oak-demo-msg', item.msg);
      if (withCursor) {
        var cursor = el('span', 'oak-demo-cursor');
        cursor.setAttribute('aria-hidden', 'true');
        msg.appendChild(cursor);
      }
      line.appendChild(msg);
      linesWrap.appendChild(line);
      linesWrap.scrollTop = linesWrap.scrollHeight;
    }

    function playDemo() {
      clearTimer();
      while (linesWrap.firstChild) linesWrap.removeChild(linesWrap.firstChild);

      if (state.reduced) {
        var i;
        for (i = 0; i < DEMO_LOGS.length; i++) {
          appendDemoLine(DEMO_LOGS[i], false);
        }
        return;
      }

      var idx = 0;
      function step() {
        if (!isDemoOpen) return;
        var prevCursor = linesWrap.querySelector('.oak-demo-cursor');
        if (prevCursor && prevCursor.parentNode) prevCursor.parentNode.removeChild(prevCursor);
        if (idx >= DEMO_LOGS.length) return;
        appendDemoLine(DEMO_LOGS[idx], true);
        idx += 1;
        timer = window.setTimeout(step, 520);
      }
      step();
    }

    function showOriginal() {
      isDemoOpen = false;
      clearTimer();
      demoTab.classList.remove('is-active');
      demoTab.setAttribute('aria-selected', 'false');
      panel.hidden = true;
      var i;
      for (i = 0; i < origPanels.length; i++) {
        origPanels[i].el.style.display = origPanels[i].display;
      }
    }

    function showDemo() {
      isDemoOpen = true;
      demoTab.classList.add('is-active');
      demoTab.setAttribute('aria-selected', 'true');
      var origTabs = tabs.querySelectorAll('button:not(.oak-demo-tab)');
      var ti;
      for (ti = 0; ti < origTabs.length; ti++) {
        origTabs[ti].setAttribute('aria-selected', 'false');
      }
      var i;
      for (i = 0; i < origPanels.length; i++) {
        origPanels[i].el.style.display = 'none';
      }
      panel.hidden = false;
      playDemo();
    }

    demoTab.addEventListener('click', function () {
      showDemo();
    });

    replayBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      playDemo();
    });

    tabs.addEventListener('click', function (ev) {
      var target = ev.target;
      while (target && target !== tabs && target.tagName !== 'BUTTON') {
        target = target.parentNode;
      }
      if (target && target !== tabs && target !== demoTab && isDemoOpen) {
        showOriginal();
      }
    }, true);
  }

  function setupScrollReveal() {
    if (state.reduced || typeof window.IntersectionObserver !== 'function') return;
    var candidates = document.querySelectorAll('.card, .panel, .feature-card, .metric-card');
    if (!candidates.length) return;

    var observer = new window.IntersectionObserver(function (entries) {
      var i;
      for (i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (entry.isIntersecting) {
          entry.target.classList.add('oak-reveal-in');
          observer.unobserve(entry.target);
        }
      }
    }, { threshold: 0.08, rootMargin: '0px 0px -24px 0px' });

    var vh = window.innerHeight || 800;
    var j;
    for (j = 0; j < candidates.length; j++) {
      var node = candidates[j];
      var rect = node.getBoundingClientRect();
      if (rect.top > vh * 0.92) {
        node.classList.add('oak-reveal');
        observer.observe(node);
      }
    }
  }

  function setMode(mode) {
    var next = mode === 'pixel' ? 'pixel' : 'art';
    state.mode = next;
    writeMode(next);
    var i;
    for (i = 0; i < state.stages.length; i++) {
      state.stages[i].syncChip();
    }
    for (i = 0; i < state.docks.length; i++) {
      state.docks[i].syncMode();
    }
  }

  function getMode() {
    return state.mode;
  }

  function speak(text, opts) {
    var msg = typeof text === 'string' && text.trim() ? text : pickNext(NORMAL_LINES, 'lineCursor');
    var isSpam = Boolean(opts && opts.spam);
    if (state.stages.length) {
      state.stages[0].speak(msg, isSpam);
    } else if (state.docks.length) {
      state.docks[0].speak(msg, isSpam);
    }
  }

  function mount() {
    if (state.mounted) return;
    state.mounted = true;

    updateMotionFlags();
    elevateStaticContainers();
    state.dotBoard = createDotBoard();

    var heroHosts = document.querySelectorAll('.hero-stage, .login-stage');
    var hi;
    for (hi = 0; hi < heroHosts.length; hi++) {
      var s = mountStage(heroHosts[hi]);
      if (s) state.stages.push(s);
    }

    var dockTile = document.getElementById('dock-tile');
    if (dockTile) {
      var tileDock = mountDock(dockTile, false);
      if (tileDock) state.docks.push(tileDock);
    } else if (!heroHosts.length) {
      var floatWrap = el('div', 'oak-float-dock');
      document.body.appendChild(floatWrap);
      var subDock = mountDock(floatWrap, true);
      if (subDock) state.docks.push(subDock);
    }

    enhanceRuntimeBoard();
    setupScrollReveal();

    document.addEventListener('visibilitychange', function () {
      updateMotionFlags();
      if (state.dotBoard) state.dotBoard.syncLoop();
      var i;
      for (i = 0; i < state.stages.length; i++) {
        state.stages[i].syncLoop();
      }
    });

    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      var onMotionChange = function () {
        updateMotionFlags();
        if (state.dotBoard) state.dotBoard.syncLoop();
        var i;
        for (i = 0; i < state.stages.length; i++) {
          state.stages[i].syncLoop();
        }
      };
      if (mq.addEventListener) mq.addEventListener('change', onMotionChange);
      else if (mq.addListener) mq.addListener(onMotionChange);
    }
  }

  window.OAKStage = {
    mount: mount,
    setMode: setMode,
    speak: speak,
    getMode: getMode
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
