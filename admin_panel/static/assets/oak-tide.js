/* Tide — 大肥鱼. Coordinates are in illustration space; the neck, shoulders,
   wrists and hair roots are pivots, not offsets applied to a flattened bitmap. */
(() => {
  'use strict';
  const { PI, sin, cos, min, max, abs } = Math;
  const ink = '#25305a', lash = '#302343', cream = '#fffdf9', gold = '#ffcf79';
  const cache = new Map();
  function shape(d) {
    if (!cache.has(d)) cache.set(d, new Path2D(d));
    return cache.get(d);
  }

  window.OakTide = function createIllustration(canvas, mini) {
    const c = canvas.getContext('2d');
    const sides = [-1, 1];
    function paint(path, color, outline, width = 2.5) {
      if (color) { c.fillStyle = color; c.fill(path); }
      if (outline) { c.lineWidth = width; c.strokeStyle = outline; c.stroke(path); }
    }
    const path = (d, ...args) => paint(shape(d), ...args);
    const line = (d, color, w) => path(d, null, color, w);
    function oval(x, y, rx, ry, ...args) {
      const o = new Path2D();
      o.ellipse(x, y, rx, ry, 0, 0, PI * 2);
      paint(o, ...args);
    }
    function at(x, y, angle, sx = 1, sy = sx) {
      c.save(); c.translate(x, y); c.rotate(angle); c.scale(sx, sy);
    }
    function end() { c.restore(); }
    function grad(y0, y1, ...stops) {
      const g = c.createLinearGradient(0, y0, 0, y1);
      stops.forEach((color, i) => g.addColorStop(i / (stops.length - 1), color));
      return g;
    }
    function star(x, y, r, color = cream, turn = 0) {
      at(x, y, turn, r);
      path('M0 -1 Q.13 -.12 .8 0 Q.13 .12 0 1 Q-.13 .12 -.8 0 Q-.13 -.12 0 -1', color);
      end();
    }
    function heart(x, y, r, color, angle = 0) {
      at(x, y, angle, r);
      path('M0 .85 C-.27 .61 -1 .16 -1 -.32 C-1 -.96 -.3 -1 0 -.52 C.3 -1 1 -.96 1 -.32 C1 .16 .27 .61 0 .85', color);
      end();
    }
    function whale(x, y, scale, body, belly) {
      at(x, y, -.08, scale);
      path('M-25 4 C-24 -15 -4 -19 8 -7 Q19 5 23 -4 Q14 -7 16 -16 Q23 -16 26 -10 Q30 -17 38 -15 Q37 -6 29 -4 C28 14 7 17 -7 15 Q-24 13 -25 4', body);
      path('M-24 5 Q-7 9 5 5 Q15 5 20 8 Q12 16 -6 14 Q-21 13 -24 5', belly);
      oval(-13, -1, 2, 2, belly);
      path('M-5 -16 Q-18 -22 -12 -25 Q-8 -27 -5 -16 M-3 -17 Q-4 -30 1 -28 Q6 -25 -3 -17', body);
      end();
    }
    function bow(x, y, turn, scale) {
      at(x, y, turn, scale);
      for (const s of sides) {
        at(0, 0, 0, s, 1);
        path('M5 2 Q30 19 32 44 L17 38 L11 46 Q14 24 0 6Z', '#35478d', ink);
        path('M2 -6 C38 -36 48 -28 46 -7 C46 18 44 24 27 18 L3 6Z', grad(-24, 20, '#79bbff', '#5084e0', '#364997'), ink, 3);
        path('M8 1 Q35 -16 40 -9 Q39 -3 28 0 Q40 5 39 12 Q31 14 8 1', '#35458b');
        line('M12 -9 Q27 -20 36 -20', '#c2edff', 2);
        end();
      }
      path('M0 -12 L12 0 L0 14 L-12 0Z', gold, ink);
      path('M0 -7 L7 0 L0 8 L-7 0Z', '#2c80c2'); star(-1, -2, 4);
      end();
    }

    // Back hair flows independently of the head. Two locks per side have
    // different inertia, so their tips follow through after a turn.
    function locks(s, p, t) {
      const wave = s * p.hair + sin(t * 1.8 + s) * .033;
      at(0, 144, 0, s, mini ? .79 : 1);
      at(100, 0, wave, 1, 1); c.translate(-100, 0);
      path('M12 54 Q125 -98 149 29 C151 129 230 139 202 222 Q198 171 167 162 C248 288 133 301 225 373 Q187 375 168 342 C219 437 65 468 101 370 Q82 389 72 413 L-13 360Z', grad(45, 435, '#273167', '#374584', '#494fa1', '#7aa7dd', '#a5e7ff'), ink, 3);
      path('M121 94 C156 140 208 203 166 251 C124 302 193 331 160 387 Q163 350 135 333 C80 279 163 252 135 184Z', '#222e69aa');
      line('M147 53 Q158 111 185 133 C243 186 237 252 208 265 Q187 275 193 251', '#435697', 2);
      line('M151 264 Q133 298 165 326 T168 389', '#a5cafa', 2);
      at(130, 106, wave * .73); c.translate(-130, -106);
      path('M129 80 C163 164 232 183 201 250 C180 295 252 300 225 349 Q229 322 210 313 C250 387 173 424 153 387 C204 398 212 352 171 317 C123 278 222 229 129 160Z', grad(120, 400, '#303c79', '#627ace', '#a2e5ff'), ink);
      path('M189 252 Q173 281 209 310 Q183 299 178 279Z M205 365 Q212 393 173 394 Q198 385 205 365', '#d6f4ff');
      line('M193 234 C200 203 181 177 166 162 M171 318 Q207 346 193 368', '#8eacef', 2);
      end(); end(); end();
    }
    function tail(p, t) {
      at(56, mini ? 484 : 574, .035 * sin(t * 2) + .045 * p.tail, mini ? .97 : 1, mini ? .71 : 1);
      path('M-25 -70 C45 -103 155 6 170 -129 Q193 -153 191 -105 Q189 75 -20 40Z', grad(-140, 37, '#41478e', '#516dc0', '#8cd5ff'), ink, 3);
      path('M66 17 Q171 12 189 -100 Q179 32 66 32', '#d6efff');
      at(180, -121, p.tail * .34 + .12 * sin(t * 2.4));
      path('M-13 18 C-16 -20 -92 -2 -76 -91 Q-65 -72 -49 -68 Q-9 -59 0 -21 C-5 -85 47 -81 55 -122 Q87 -50 29 -17 Q14 -8 11 19', grad(-121, 15, '#94e8ff', '#6886d6', '#414989'), ink, 3);
      path('M0 0 Q-13 -39 -47 -49 Q-70 -58 -75 -79 Q-74 -40 -35 -32 Q-9 -23 0 0 M10 -31 Q21 -76 45 -79 Q22 -58 10 -31', '#9edbff');
      star(47, -67, 10); oval(32, -51, 3, 3, cream); end(); end();
    }
    function dress(p, t) {
      const white = grad(320, 495, '#c8ddff', '#ffffff', '#eceaff');
      const navy = grad(309, 482, '#3e4e97', '#293569', '#1d2552');
      at(0, 456, p.skirt * .09, 1 + abs(p.skirt) * .07, 1);
      path('M-69 -12 Q-165 76 -189 180 Q-138 242 0 243 Q138 242 189 180 Q165 76 69 -12Z', '#f9fbff', ink, 3);
      for (let i = -8; i <= 8; i++) {
        at(i * 21.4, 234 - i * i * .87, -i * .067);
        path('M-16 -19 V-2 Q0 17 16 -2 V-19', '#fefaff', ink, 2);
        path('M-13 -15 L-6 1 L-3 -14', '#d2d7fa'); end();
      }
      path('M-65 -15 Q-162 66 -185 174 Q-110 225 0 225 Q110 225 185 174 Q162 66 65 -15Z', grad(0, 224, '#202953', '#48539b', '#263469'), ink, 3);
      for (const s of sides) {
        at(0, 0, 0, s, 1);
        path('M55 16 Q106 101 138 198 L104 212 Q91 106 55 16 M75 18 Q139 89 171 183 L149 191Z', '#1c2356aa');
        line('M0 208 Q102 210 177 164', gold, 2);
        for (let i = 0; i < 4; i++) star(98 + 20 * i, 183 - 8 * i, i % 2 ? 5 : 9, gold);
        end();
      }
      path('M-58 -3 Q-115 75 -106 155 Q0 213 106 155 Q115 75 58 -3Z', '#ced5f8', ink);
      path('M-55 -4 Q-110 98 -93 148 Q0 192 93 148 Q110 98 55 -4Z', grad(0, 174, '#cbdafa', '#fff', '#f9f8ff'), ink, 2);
      path('M-36 11 Q-64 51 -50 122 L-64 100 L-69 147 Q-87 112 -36 11 M39 8 Q64 43 64 94 L51 63Z', '#dce3ff');
      whale(0, 121, .98, '#415795', '#fdfcff'); end();
      path('M-34 295 L-35 327 Q-101 335 -87 387 L-67 472 H67 L87 387 Q101 335 35 327 L34 295Z', navy, ink, 3);
      path('M-32 285 L-34 329 L0 359 L34 329 L32 285', '#ffdbce', ink);
      path('M-37 318 Q-111 338 -81 375 L-48 369 L-57 386 Q-43 390 -45 410 Q-29 407 -34 425 L-33 458 H33 L34 425 Q29 407 45 410 Q43 390 57 386 L48 369 L81 375 Q111 338 37 318 L0 350Z', white, ink);
      path('M-72 337 L0 369 L72 337 Q38 390 0 388 Q-38 390 -72 337', '#9caad7');
      line('M0 372 V450', '#afb9dc', 2);
      for (const s of sides) {
        at(0, 0, 0, s, 1);
        path('M34 318 Q78 326 88 357 Q69 359 67 352 L60 365 Q46 362 41 354 L33 365 L9 353Z', cream, ink, 2);
        path('M43 367 Q62 399 49 453 L38 453 Q45 416 35 385', '#bfc9f0');
        for (const y of [412, 434]) oval(57, y, 4, 4, gold, ink, 1.3);
        end();
      }
      for (const y of [405, 427]) oval(0, y, 4, 4, '#495993', ink, 1);
      path('M-70 443 Q0 457 70 443 L75 471 Q0 486 -75 471Z', white, ink);
      star(0, 462, 10, '#6483c8'); bow(0, 358, .04 * sin(t * 2) + .12 * p.skirt, .98);
    }
    function leg(side, lift) {
      at(42 * side, 632, side * (-.045 - lift * .31), side, 1 - .14 * lift);
      path('M-26 0 H30 L20 149 L-20 152Z', grad(32, 150, '#a7b2de', '#fbfcff'), ink, 3);
      path('M-23 82 Q-32 86 -26 96 L-21 95 Q-7 106 1 97 Q13 106 23 96 Q35 93 25 82Z', cream, ink);
      path('M-21 136 Q-5 152 21 137 Q63 149 46 174 Q24 187 -18 178 Q-27 161 -21 136', '#242c55', ink, 3);
      path('M-19 139 Q-9 116 21 133 L22 146 Q-4 133 -21 151Z', '#414982', ink);
      star(19, 139, 8, gold); oval(30, 159, 9, 4, '#8391d7'); end();
    }
    function fin(side, flick) {
      at(120 * side, 184, side * (.12 - flick * .46), side, 1);
      path('M-12 -36 Q28 -19 82 32 Q48 60 -4 28Z', '#384481', ink, 3);
      path('M-9 5 Q36 34 82 32 Q65 48 53 43 Q44 54 30 47 Q17 58 7 43 Q-9 48 -13 38', '#e5edff', ink);
      line('M14 -7 Q44 26 65 29', '#6a86cc', 2); end();
    }
    function headwear(p, t) {
      at(-5, 64, p.curl * .39 + .055 * sin(2.5 * t));
      path('M-3 5 C-15 -67 -82 -62 -111 -12 Q-80 -41 -50 -29 Q-18 -19 -10 9Z', grad(-50, 8, '#83aafa', '#3b498f'), ink, 3);
      line('M-91 -29 Q-43 -66 -15 -20', '#b7dfff', 2); end();
      for (let i = -5; i <= 5; i++) {
        at(138 * sin(.241 * i), 182 - 126 * cos(.241 * i), i * .241);
        path('M-21 12 L-25 -9 Q-20 -22 -8 -18 Q2 -31 16 -20 Q30 -21 25 -8 L19 16Z', grad(-24, 14, '#fffefa', '#e3e7ff'), ink, 2.1);
        path('M-13 -10 L-2 11 L4 -4 L8 13 L-19 13Z', '#c5cdec'); end();
      }
      line('M-143 160 C-114 12 113 12 143 160', ink, 16);
      line('M-143 160 C-114 12 113 12 143 160', '#f7fbff', 11);
    }
    function eye(s, p, t) {
      at(55 * s, 227 + p.nod * 3, 0, s, 1);
      const shut = max(p.blink, s < 0 ? p.left : p.right);
      const open = 1 - shut;
      at(0, -42 - p.brow * 6, -p.frown * .29);
      line('M-19 2 Q-2 -10 19 -2', '#784557', 3.2); end();
      const curve = p.smile * 13 - 5;
      if (p.dizzy > .1) {
        c.globalAlpha = p.dizzy; c.beginPath();
        for (let i = 0; i < 72; i++) {
          const angle = i / 5 + t * 5;
          c.lineTo(i * .36 * cos(angle), i * .36 * sin(angle));
        }
        c.lineWidth = 4; c.strokeStyle = lash; c.stroke(); end(); return;
      }
      if (open > .055) {
        at(0, shut * 4, 0, 1, open);
        const socket = 'M-32 -4 C-29 -33 17 -44 35 -13 Q38 24 9 29 Q-31 32 -32 -4';
        path(socket, grad(-33, 13, '#b9b7de', '#fffeff'));
        c.save(); c.clip(shape(socket));
        at(s * p.eyeX * 12 - 1.6, p.eyeY * 8 - 2, 0, 1 + p.brow * .055, 1 + p.brow * .08);
        oval(0, 0, 24, 31, grad(-24, 30, '#16143c', '#354388', '#548be0', '#73ecfb'), '#1b234c', 2.6);
        oval(0, -1, 11, 20, grad(-14, 20, '#12112f', '#252968', '#4887d2'));
        path('M-21 8 Q-6 26 21 7 Q12 30 -3 28 Q-17 27 -21 8', '#93eeff99');
        for (let i = -2; i <= 2; i++) {
          at(0, 2, i * .38); oval(0, 21, 1.2, 3.4, '#e4ffffa6'); end();
        }
        if (p.love > .05) { c.globalAlpha = p.love; heart(0, 1, 18, '#ff659b'); heart(0, 1, 13, '#ffa7c8'); c.globalAlpha = 1; }
        if (p.stars > .05) star(0, 0, 22 * p.stars, '#ffe892', t * .9);
        at(s * (-10 - p.eyeX * 2), -12 - p.eyeY * 2, 0);
        oval(0, 0, 6.8, 7.4, '#fff'); oval(s * 11, -6, 2.7, 2.7, cream); end();
        star(s * 12, 11, 5 + sin(t * 3), cream); end(); c.restore();
        line('M-23 24 Q-9 32 5 30', '#b5727d', 1.6);
        path('M-34 0 Q-30 -39 13 -34 L19 -40 L20 -33 Q31 -31 37 -22 L46 -24 Q43 -16 36 -9 L32 1 C27 -37 -22 -32 -34 0', lash, lash, 2);
        line('M-26 -25 Q-17 -34 -5 -36', '#cf8294', 1.6); end();
      }
      if (shut > .05) {
        c.globalAlpha = shut; c.strokeStyle = lash; c.lineWidth = 5.8;
        c.beginPath(); c.moveTo(-27, 6); c.quadraticCurveTo(0, 6 - 2 * curve, 29, 3); c.lineTo(36, -1); c.stroke();
      }
      end();
    }
    function face(p, t) {
      path('M-129 162 C-134 253 -100 296 -44 307 Q-11 319 0 318 Q16 318 45 307 C106 289 131 257 129 162 Q10 21 -129 162', grad(175, 306, '#ffc9bb', '#ffebdf', '#fff3ea'), ink, 3);
      at(p.yaw * 13, 0, p.yaw * -.016);
      for (const s of sides) {
        at(79 * s, 263, -.12 * s, 1, .55);
        const blush = c.createRadialGradient(0, 0, 0, 0, 0, 38);
        blush.addColorStop(0, `rgba(255,119,137,${.43 + .37 * p.blush})`); blush.addColorStop(1, '#ff849900');
        oval(0, 0, 38, 38, blush); line('M-11 3 L-7 -7 M-3 6 L1 -5 M5 5 L9 -5', '#e68586', 1.5); end();
        eye(s, p, t);
      }
      oval(-1, 254, 1.6, 1.2, '#d28787');
      at(0, 277 + p.nod * 3, p.smirk * -.18, 1 - .55 * p.round, 1);
      const r = 17 - p.frown * 5, top = 4 * p.smile - 7 * p.frown, gap = 21 * p.mouth;
      c.beginPath(); c.moveTo(-r, 0); c.quadraticCurveTo(0, top, r, 0);
      c.bezierCurveTo(r * .66, gap + top * .7, -r * .66, gap + top * .7, -r, 0);
      c.fillStyle = grad(0, 16, '#943951', '#ff8995', '#ffb5b4'); c.fill();
      c.lineWidth = 2.3; c.strokeStyle = '#853e56'; c.stroke();
      if (p.smirk > .1) { at(5, 3, 0, 1, p.smirk); path('M-6 0 Q1 20 10 0', '#ff8e9d', '#a34d62', 1.6); end(); }
      end(); end();
    }
    function fringe(p, t) {
      const hair = grad(65, 275, '#3d478b', '#596fc1', '#384886', '#536bb0');
      path('M-144 202 C-185 16 184 15 144 205 L107 204 L83 150 Q44 176 0 157 Q-65 160 -107 201Z', hair, ink, 3);
      for (const s of sides) {
        at(s * 99, 110, p.hair * .28, s, 1); c.translate(-99, -110);
        path('M33 79 C89 60 155 124 149 201 C144 273 160 277 116 315 Q123 298 120 277 Q99 290 83 279 Q122 269 108 199 Q100 161 69 142 Q85 171 73 203 Q65 153 29 140', hair, ink, 2.6);
        path('M116 151 Q163 221 111 272 Q134 225 116 151 M131 284 Q148 245 146 207 Q158 273 131 284', '#24336799');
        line('M112 190 Q136 254 98 275 M139 176 Q157 225 131 260', '#7c94df', 1.8);
        path('M101 117 Q131 144 133 173 L123 162 L121 169 L109 147 L101 149 L94 137Z', '#9cc5ff66');
        end();
      }
      at(0, 76, .38 * p.hair + .02 * sin(t * 2)); c.translate(0, -76);
      path('M-8 76 C-62 50 -117 145 -98 200 Q-80 185 -68 143 Q-69 175 -45 193 Q-53 180 -48 164 C-40 191 -4 211 22 204 Q8 194 6 175 Q25 199 45 202 Q31 163 48 138 Q68 169 94 179 C90 104 48 57 2 76', grad(70, 205, '#4855a5', '#5c78c9', '#424f94'), ink, 2.5);
      path('M-33 100 Q-43 160 11 200 Q-26 185 -33 150 Q-33 168 -21 181 Q-46 158 -33 100 M27 96 Q8 154 40 198 Q21 134 42 109', '#2b387966');
      line('M-52 109 Q-64 157 -42 180 M13 165 Q9 143 17 125 M55 116 Q70 154 84 163', '#2d407f', 1.6);
      path('M-82 128 Q-49 92 -14 102 L-19 109 Q7 101 18 109 L12 114 L25 116 Q10 127 -8 122 L-6 130 L-38 119 L-33 126 L-61 116Z', '#a7ceff85');
      oval(40, 118, 7, 11, '#b4cdff80'); oval(55, 124, 3.5, 6, '#c4dfff80'); star(-61, 108, 9, '#d5edff'); end();
      bow(133, 154, .35 + p.earR * .19, .72); star(-113, 174, 13, gold, -.22); star(-128, 155, 7);
      whale(-122, 146, .55, '#d6eaff', '#364b91');
    }
    function hand(kind, openness) {
      const skin = grad(-49, 4, '#fff4e7', '#ffdfcf'), edge = '#753f56';
      if (kind === 'wave' || kind === 'peace') {
        path(kind === 'wave'
          ? 'M-12 5 Q-14 -5 -25 -20 C-31 -31 -24 -33 -19 -27 L-13 -21 L-19 -45 C-21 -55 -13 -54 -11 -47 L-6 -32 L-8 -55 C-8 -62 1 -62 1 -54 L3 -35 L7 -53 C10 -60 16 -57 15 -49 L12 -30 L19 -42 C24 -48 29 -42 25 -34 Q18 -15 13 -8 L12 4Z'
          : 'M-12 5 Q-20 -9 -18 -24 Q-18 -30 -12 -30 L-20 -52 C-23 -61 -15 -63 -11 -56 L1 -33 L10 -59 C14 -66 21 -62 19 -55 L12 -26 Q25 -25 18 -12 L12 4Z', skin, edge, 2.4);
        line(kind === 'wave' ? 'M-14 -20 Q-5 -18 -7 -9' : 'M-15 -24 Q-4 -31 6 -21 Q9 -15 -2 -17 M13 -26 Q8 -10 2 -14', '#ba6e76', 1.8);
      } else {
        at(0, 0, 0, 1, 1 + openness * .1);
        path('M-14 3 Q-30 -31 -14 -35 Q-9 -41 -2 -38 Q5 -42 10 -36 Q21 -36 19 -23 Q27 -16 12 3Z', skin, edge, 2.4);
        line('M-13 -33 L-10 -27 M-3 -36 L-1 -30 M8 -34 L9 -29 M18 -23 Q2 -29 3 -19', '#ce8381', 1.7); end();
      }
    }
    function arm(s, p) {
      const a = s < 0 ? p.armL : p.armR;
      // Two articulated segments. Hand destinations are relative to the shoulder.
      const [wx, wy, turn, kind] = a;
      // Bias the elbow outwards and downwards. The two analytic IK solutions
      // flip at the shoulder when a hand moves from the waist to the cheek.
      const reach = min(1, max(0, (90 - wy) / 190));
      const ex = 39 + .47 * wx + 27 * reach;
      const ey = 94 - 102 * reach - max(0, wx - 70) * .13;
      at(77 * s, 353, 0, s, 1);
      const blue = grad(-30, 100, '#5264ae', '#253366');
      at(0, 0, Math.atan2(-ex, ey), 1, Math.hypot(ex, ey) / 100);
      path('M-22 6 C-21 -44 45 -32 37 21 L26 102 Q-3 133 -23 102Z', blue, ink, 3);
      path('M-26 10 C-35 -40 46 -48 43 16 Q50 52 28 52 Q-2 59 -25 41Z', blue, ink, 3);
      path('M-23 14 Q-22 49 26 47 Q5 61 -22 46Z', '#192754');
      line('M-27 33 Q6 52 40 32', '#8faef8', 2); end();
      at(ex, ey, Math.atan2(wx - ex, ey - wy), 1, Math.hypot(wx - ex, wy - ey) / 100);
      path('M-24 3 L-32 -81 Q-3 -98 31 -81 L25 3 Q16 35 -11 24 Q-23 19 -24 3', grad(-80, 20, '#4b5299', '#202854'), ink, 3);
      path('M-28 -61 Q-1 -55 30 -64 L28 -77 Q-3 -68 -29 -76Z', '#667cce');
      line('M-27 -62 Q0 -54 29 -63', gold, 2.3); end();
      at(wx, wy, turn);
      hand(kind, p.breath);
      path('M-28 -5 Q-35 -14 -25 -16 Q-20 -26 -11 -16 Q-5 -23 2 -16 Q9 -24 16 -15 Q30 -20 28 -8 L30 11 Q-1 22 -31 10Z', grad(-20, 18, cream, '#d8e5ff'), ink, 2.4);
      path('M-30 6 Q0 13 30 6 L30 17 Q0 27 -30 17Z', '#384485', ink); star(0, 13, 9, gold); end(); end();
    }
    function draw(p, t, view, w, h) {
      const scale = min(w / view.width, h / view.height);
      c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, canvas.width, canvas.height);
      c.lineCap = c.lineJoin = 'round'; c.scale(canvas.width / w, canvas.height / h);
      c.translate(w / 2, (h - view.height * scale) / 2); c.scale(scale, scale);
      const bodyScale = mini ? .77 : 1, bodyHeight = mini ? .64 : 1;
      const base = 318 + 493 * bodyHeight;
      oval(0, base + 5, 134 - p.lift * 1.3, 15, '#385bb327');
      at(p.sway * 18, 318 + p.dip - p.lift - p.breath * 3, p.lean); c.translate(0, -318);
      tail(p, t);
      for (const s of sides) locks(s, p, t);
      at(0, 318, 0, bodyScale, bodyHeight); c.translate(0, -318);
      for (const s of sides) leg(s, s < 0 ? p.stepL : p.stepR);
      dress(p, t); end();
      at(p.yaw * 9, 309 + p.nod * 12, p.roll - .039); c.translate(0, -309);
      for (const s of sides) fin(s, s < 0 ? p.earL : p.earR);
      headwear(p, t); face(p, t); fringe(p, t); end();
      at(0, 318, 0, bodyScale, bodyHeight); c.translate(0, -318);
      for (const s of sides) arm(s, p); end(); end();
      for (const fx of p.fx) {
        at(fx.x, fx.y, fx.angle, fx.size); c.globalAlpha = fx.alpha;
        if (fx.kind === 'heart') heart(0, 0, 1, '#fa7196');
        else if (fx.kind === 'star') star(0, 0, 1, '#ffb83e');
        else if (fx.kind === 'note') path('M-.4 .2 V-1 L.8 -1.3 V.3 C.8 .94 -.1 .9 -.1 .45 Q-.1 .1 .54 .05 V-.76 L-.15 -.59 V.6 C-.15 1.2 -1 1.14 -1 .68 Q-1 .2 -.4 .2', '#6471d7');
        else if (fx.kind === 'sleep') line('M-.7 -.7 H.7 L-.7 .7 H.7', '#5768ab', .26);
        else if (fx.kind === 'puff') path('M-1 0 Q-1 -1 -.4 -.6 Q.1 -1.4 .4 -.6 C1.6 -.7 .9 .8 .2 .5 Q-.6 1.2 -1 0', cream, '#8da8de', .14);
        else { oval(0, 0, 1, 1, '#a6e3ff55', '#81baef', .11); star(-.44, -.4, .34); }
        end();
      }
    }
    return draw;
  };
})();
