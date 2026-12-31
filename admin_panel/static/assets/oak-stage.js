/* OAK companion stage. All coordinates and gestures are local to the illustration. */
(() => {
  'use strict';
  const {sin, cos, min, max, abs, PI} = Math;
  const limit = (x, a = -1, b = 1) => min(b, max(a, x));
  const ease = x => (x = limit(x, 0, 1), x * x * (3 - 2 * x));
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const pointer = {x: 0, y: 0, inside: false, time: -100};
  const actors = [], key = 'oak-stage-mode-v7';
  let mode = 'art', frameId = 0, previous = 0, clock = 0;
  try { if (localStorage.getItem(key) === 'pixel') mode = 'pixel'; } catch {}
  function add(parent, tag, cls, text) {
    const item = document.createElement(tag);
    item.className = cls;
    if (text) item.textContent = text;
    if (tag === 'button') item.type = 'button';
    parent.append(item);
    return item;
  }

  // Timelines specify the pose, not a sequence of bitmap frames. Face muscles,
  // gaze and hands are interpolated independently, even across interruptions.
  const clips = {
    wave:   ['招手', 2.4, 'bubble', '嗨，等你好久啦！'],
    pat:    ['摸头', 2.7, 'heart', '再摸一下嘛。'],
    dance:  ['跳舞', 3.1, 'note', '一、二，跟着节拍～'],
    sleepy: ['犯困', 3.4, 'sleep', '就眯一小会儿…'],
    love:   ['贴贴', 2.8, 'heart', '给你一颗小心心。'],
    pose:   ['比耶', 2.35, 'star', '看镜头，耶！'],
    shy:    ['害羞', 2.65, 'heart', '不许偷看哦。'],
    cheek:  ['鼓腮', 2.25, 'puff', '脸都要捏圆了！'],
    fin:    ['抖耳', 2.2, 'bubble', '听见海浪了吗？'],
    curl:   ['惊讶', 2.1, 'star', '呆毛接收到信号啦！'],
    splash: ['摆尾', 2.55, 'bubble', '哗啦！'],
    cross:  ['抗议', 2.45, 'puff', '暂停一下，晃晕了！'],
    look:   ['好奇', 2.5, '', '嗯？'],
    stretch:['伸展', 3.15, 'bubble', '伸个懒腰～']
  };
  const reactions = {
    head: ['pat','love','shy'], curl: ['curl','stretch'], fin: ['fin','pose'],
    face: ['cheek','shy','love'], hand: ['wave','pose','stretch'],
    tail: ['splash','fin'], skirt: ['dance','pose','splash'],
    body: ['wave','love','dance','shy','sleepy','pose','stretch']
  };
  const aliases = {ahoge:'curl', ribbon:'fin', ear:'fin', spam:'cross', star:'pose', tease:'pose', dizzy:'cross'};
  const faces = {
    happy:{left:1,right:1,smile:1,mouth:.43}, laugh:{left:1,right:1,smile:1,mouth:1},
    blink:{left:1,right:1,smile:0}, shy:{left:1,right:1,smile:1,blush:1,mouth:.03},
    pout:{frown:1,mouth:.05,round:.42,smile:0}, grumpy:{left:1,right:1,smile:0,frown:1,mouth:.12},
    wink:{left:1,smile:1,mouth:.74}, tehepero:{left:1,smile:1,mouth:.35,smirk:1},
    wide:{round:1,mouth:.91,brow:1,smile:0}, starry:{stars:1,brow:.78,mouth:.9},
    heart_eye:{love:1,blush:1,mouth:.6}, sleepy:{left:.9,right:.9,round:1,smile:0,mouth:.8},
    dizzy:{dizzy:1,round:.3,mouth:.3,smile:0}, neutral:{}
  };
  const base = {yaw:0,nod:0,roll:0,lean:0,sway:0,dip:0,lift:0,stepL:0,stepR:0,
    earL:0,earR:0,skirt:0,tail:0,curl:0,hair:0,eyeX:0,eyeY:0,left:0,right:0,
    smile:.82,mouth:.31,round:0,frown:0,brow:0,smirk:0,love:0,stars:0,blush:0,dizzy:0};
  const restL = [-25,105,-.58,'fist'], restR = [-21,103,-.55,'fist'];
  const copyArm = a => a.slice();
  function pose(name, u, t, q, side, mini) {
    const a = sin(PI*u), b = sin(PI*u*4), beat = sin(PI*u*6), flick = sin(PI*u*9);
    const bow = ease(u/.22) - ease((u-.6)/.3);
    const L = (x,y,r,k='fist') => { q.armL = [x,y,r,k]; };
    const R = (x,y,r,k='fist') => { q.armR = [x,y,r,k]; };
    let face = 'neutral';
    switch (name) {
      case 'wave':
        R(118 + 20*flick, -46 - 14*a, .18 + .58*flick, 'wave'); L(-38,75,.4);
        q.lean = -.065*a; q.roll = .19*a; q.stepR = a*.85; q.tail += beat*.75;
        face = u < .32 ? 'happy' : u < .72 ? 'wink' : 'neutral'; break;
      case 'pat':
        q.nod += .92*bow; q.roll = .23*b; q.sway = .68*b; q.dip = 19*bow;
        q.earL = -.63 + .36*beat; q.earR = -.63 - .36*beat;
        L(-21,-30 + 8*b,.2); R(-21,-30 - 8*b,.2);
        face = u < .24 ? 'happy' : u < .78 ? 'shy' : 'heart_eye'; break;
      case 'dance':
        q.sway = 1.8*beat; q.lean = .1*beat; q.roll = -.26*beat;
        q.stepR = max(0,beat)*1.25; q.stepL = max(0,-beat)*1.25;
        q.skirt = -1.25*beat; q.tail += .7*b; q.dip = 11*cos(u*12*PI);
        L(95-39*beat, 1+80*beat, .85+beat*.51, 'wave'); R(95+39*beat, 1-80*beat, .85-beat*.51, 'wave');
        face = u < .33 ? 'starry' : u < .67 ? 'laugh' : 'wink'; break;
      case 'love':
        L(-55+14*b, -13-21*a, .42); R(-55-14*b, -13-21*a, .42);
        q.roll = .22*b; q.lean = .08*b; q.earL = q.earR = .6*beat; q.stepL = a;
        face = u < .22 ? 'shy' : u < .75 ? 'heart_eye' : 'happy'; break;
      case 'pose':
        R(86,-56+6*b,.19+.12*b,'peace'); L(9,98,-.5);
        q.stepL = .95*bow; q.skirt = .83*bow; q.lean = -.09*bow; q.roll = .31*bow;
        face = u < .3 ? 'starry' : u < .75 ? 'tehepero' : 'wink'; break;
      case 'sleepy':
        q.nod = .48+.28*b; q.roll = .24*bow; q.dip = 16*bow; q.earL = q.earR = -.63;
        R(-3 + flick*9, (mini ? -105 : -79) + 6*beat, -.28); L(-36,70,.45);
        face = u < .66 ? 'sleepy' : u < .81 ? 'wide' : 'blink'; break;
      case 'stretch':
        L(47,-130*bow,.33,'wave'); R(47,-130*bow,.33,'wave');
        q.nod = -.66; q.lean = .09*b; q.skirt = b*.5; q.earL = q.earR = a;
        face = u < .35 ? 'sleepy' : u < .76 ? 'happy' : 'neutral'; break;
      case 'shy':
        L(-39,-66*bow, .13); R(-39,-66*bow, .13); q.nod = .85*a; q.roll = .15*b; q.blush = 1;
        face = u < .57 ? 'shy' : u < .73 ? 'wink' : 'heart_eye'; break;
      case 'cheek':
        q.roll = -.23*side*bow; q.sway = -1.5*side*bow; q.yaw = -.9*side; q.eyeX = side;
        q.earL = -.7; q.earR = -.7; q.blush = 1;
        (side < 0 ? L : R)(-1,-29+beat*7,.36);
        face = u < .2 ? 'wide' : u < .71 ? 'pout' : 'tehepero'; break;
      case 'fin':
        q.earL = flick; q.earR = -flick; q.roll = .27*side*b; q.tail += .9*beat;
        (side < 0 ? L : R)(76,-96,.35+.17*flick,'wave');
        face = u < .36 ? 'wide' : u < .73 ? 'wink' : 'happy'; break;
      case 'curl':
        q.curl = 1.25*flick; q.earL = q.earR = beat; q.nod = -.85; q.eyeY = -1;
        L(79,-34,.2); R(82,-38,-.1); q.roll = .15*beat;
        face = u < .4 ? 'wide' : u < .67 ? 'dizzy' : 'happy'; break;
      case 'splash':
        q.tail = 1.18*flick; q.sway = -1.3*a; q.lean = -.08*a; q.yaw = .95; q.eyeX = 1; q.eyeY = .7;
        R(110,64+19*b,1.95,'wave'); L(-29,17,.4); q.skirt = .77*b;
        face = u < .38 ? 'wide' : u < .7 ? 'starry' : 'laugh'; break;
      case 'cross':
        L(-125,54,-1.35); R(-120,74,-1.49); q.roll = .18*flick; q.yaw = beat; q.earL = q.earR = -.75;
        face = u < .24 ? 'dizzy' : u < .69 ? 'grumpy' : 'pout'; break;
      case 'look':
        q.yaw = side*.84; q.eyeX = side; q.nod = -.31; q.roll = -.21*side; q.brow = .68;
        R(-61,-13,-.4); q.earL = .5; q.earR = .13*beat; q.round = .76; break;
      default: face = name in faces ? name : 'neutral';
    }
    Object.assign(q, faces[face]);
    return face;
  }

  // Only the optional dot view needs a GPU context. Keep a 2D sampler for
  // software-only browsers and for a lost WebGL context.
  function matrix(host,reset) {
    const output = add(host, 'canvas', 'tide-dots');
    output.setAttribute('aria-hidden','true');
    const gl = output.getContext('webgl', {depth:false, antialias:false});
    if (gl) {
      output.addEventListener('webglcontextlost', event => {event.preventDefault(); wake();});
      output.addEventListener('webglcontextrestored', () => {output.remove(); reset(); wake();});
      const prog = gl.createProgram();
      function shader(type, src) {
        const part = gl.createShader(type); gl.shaderSource(part, src); gl.compileShader(part);
        gl.attachShader(prog, part); gl.deleteShader(part);
      }
      shader(gl.VERTEX_SHADER, 'attribute vec2 xy; void main(){gl_Position=vec4(xy,0.,1.);}');
      shader(gl.FRAGMENT_SHADER, `precision highp float;
        uniform sampler2D src; uniform vec2 size, pitch;
        void main(){
          vec2 p=vec2(gl_FragCoord.x,size.y-gl_FragCoord.y);
          vec2 cell=(floor(p/pitch)+.5)*pitch;
          vec2 offset=abs(p-cell)/pitch;
          float d=length(vec2(offset.x, max(0.,offset.y-.13)*1.35));
          vec4 color=texture2D(src,cell/size);
          vec3 rgb=floor(clamp((color.rgb-.5)*1.18+.47,0.,1.)*22.+.5)/22.;
          float alpha=color.a*(1.-smoothstep(.23,.64,d));
          gl_FragColor=vec4(rgb*alpha,alpha);
        }`);
      gl.bindAttribLocation(prog,0,'xy'); gl.linkProgram(prog);
      if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.useProgram(prog); gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0,2,gl.FLOAT,false,0,0);
        gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
        for (const a of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D,a,gl.CLAMP_TO_EDGE);
        const size = gl.getUniformLocation(prog,'size'), pitch = gl.getUniformLocation(prog,'pitch');
        return (source, dpr) => {
          if (gl.isContextLost()) return false;
          const {width:w,height:h} = source;
          if (output.width!==w || output.height!==h) {output.width=w;output.height=h;gl.viewport(0,0,w,h);}
          gl.uniform2f(size,w,h); gl.uniform2f(pitch,Math.round(2*dpr),Math.round(3*dpr));
          gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,source);
          gl.drawArrays(gl.TRIANGLES,0,3); return true;
        };
      }
    }
    output.remove();
    const small = document.createElement('canvas'), ctx = small.getContext('2d');
    return (source,dpr) => {
      const target = source.getContext('2d');
      small.width = Math.ceil(source.width/(dpr*2)); small.height = Math.ceil(source.height/(dpr*2.5));
      ctx.drawImage(source,0,0,small.width,small.height);
      target.save(); target.resetTransform(); target.clearRect(0,0,source.width,source.height);
      target.imageSmoothingEnabled=false; target.drawImage(small,0,0,source.width,source.height); target.restore(); return false;
    };
  }

  function actor(host, type) {
    const mini = type !== 'hero', dock = type === 'dock';
    const view = mini ? {width:620,height:682} : {width:618,height:858};
    const surface = host.querySelector('.tide-surface') || add(host, 'button', 'tide-surface');
    surface.setAttribute('aria-label', dock ? '大肥鱼快捷菜单' : '与大肥鱼互动，点击头发、脸颊、手或尾巴');
    const canvas = surface.querySelector('canvas') || add(surface,'canvas','');
    canvas.className = dock ? 'oak-dock-canvas' : 'oak-mascot-canvas';
    const draw = window.OakTide(canvas, mini);
    const label = add(host,'span','tide-caption'); label.setAttribute('role','status');
    const viewState = {type, host, surface, canvas, active:'', face:'neutral', visible:false};
    const p = {...base, armL:copyArm(restL), armR:copyArm(restR), fx:[]};
    const count = {}, buttons = [], clicks = [];
    let since = 0, duration = 0, side = 1, age = 0, auto = false, forced = false;
    let nextIdle = 5, idleIndex = 0, blinkAt = 2.1, double = false, hover = '', lastHover = 0;
    let effect = '', emitted = 0, hideAt = 0, sampler, chip, w = 0, h = 0, dpr = 1;
    const idle = ['look','fin','stretch','wave','sleepy','pose'];
    function speak(text) {
      if (dock) return;
      label.textContent = text; hideAt = clock + 2.6; wake();
    }
    function play(name, direction = 1, automatic = false, seconds = 0) {
      name = aliases[name] || name;
      if (reactions[name] && !clips[name]) name = reactions[name][0];
      if (!seconds && !Object.hasOwn(clips,name)) name = 'wave';
      forced = seconds > 0; auto = automatic; side = direction;
      since = clock; duration = seconds || clips[name][1];
      effect = forced ? '' : clips[name][2]; emitted = 0; p.fx.length = 0;
      viewState.active = name; nextIdle = clock + duration + 6 + Math.random()*5;
      if (!auto && !forced) speak(clips[name][3]);
      wake();
    }
    function point(e) {
      const rect = surface.getBoundingClientRect();
      const k = min(rect.width / view.width, rect.height / view.height);
      const x = (e.clientX-rect.left-rect.width/2)/k - p.sway*18;
      const y = (e.clientY-rect.top-rect.height/2)/k + view.height/2 - p.dip + p.lift;
      let zone = 'body';
      if (y < 66) zone = 'curl';
      else if (y < 258 && abs(x)>121) zone = 'fin';
      else if (y < 187) zone = 'head';
      else if (y < 318 && abs(x)<127) zone = 'face';
      else if (x > 153 && y>404) zone = 'tail';
      else if (abs(x)>70 && y<488) zone = 'hand';
      else if (y > (mini ? 440 : 485)) zone = 'skirt';
      return {zone, side:x<0?-1:1};
    }
    if (!dock) {
      surface.addEventListener('pointermove', e => {
        const {zone,side:s} = point(e);
        if (zone !== hover) {lastHover=clock; hover=zone;}
        if (zone==='head' && abs(e.movementX)>1 && clock-lastHover>.32 && !viewState.active) play('pat',s,true);
      });
      surface.addEventListener('pointerleave', () => {hover='';});
      surface.addEventListener('click', e => {
        const hit = e.detail ? point(e) : {zone:'body',side:1};
        if (e.detail && !motion.matches) {
          const ring = add(surface, 'span', 'tide-ring');
          const rect = surface.getBoundingClientRect();
          ring.style.left = `${e.clientX - rect.left}px`;
          ring.style.top = `${e.clientY - rect.top}px`;
          ring.onanimationend = ring.onanimationcancel = () => ring.remove();
        }
        clicks.push(performance.now());
        while (clicks[0] < performance.now()-1600) clicks.shift();
        if (clicks.length >= 4) {clicks.length=0; play('cross');return;}
        const choices = reactions[hit.zone], i = count[hit.zone] || 0;
        count[hit.zone] = i+1; play(choices[i%choices.length],hit.side);
      });
    }
    if (!mini) {
      const controls = add(host,'div','tide-controls');
      const actions = add(controls,'div','tide-actions');
      actions.setAttribute('role','group');actions.setAttribute('aria-label','大肥鱼的动作');
      for (const name of ['wave','pat','dance','pose','love','sleepy']) {
        const btn = add(actions,'button','tide-act',clips[name][0]);
        btn.dataset.action=name; btn.onclick=()=>play(name); buttons.push(btn);
      }
      chip = add(controls,'button','tide-mode');
      chip.setAttribute('aria-label','点阵模式');
      chip.onclick=()=>setMode(mode==='art'?'pixel':'art');
    }
    function sync() {
      if (!chip) return;
      chip.textContent = mode === 'pixel'?'原画':'点阵';
      chip.setAttribute('aria-pressed',String(mode==='pixel'));
    }
    function update(dt) {
      const rect = surface.getBoundingClientRect();
      viewState.visible = !!(rect.height && rect.width && rect.bottom>0 && rect.top<innerHeight && (!dock || getComputedStyle(host).visibility==='visible'));
      if (!viewState.visible) return;
      const ratio = min(max(devicePixelRatio || 1, 1.5), 2);
      if (w!==rect.width || h!==rect.height || dpr!==ratio) {
        w=rect.width;h=rect.height;dpr=ratio;
        canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);
      }
      const still = motion.matches, t = still ? 0 : clock;
      const scale = min(w/view.width,h/view.height);
      const dx = pointer.x - rect.left - w/2;
      const dy = pointer.y - rect.top - h/2 - (226-view.height/2)*scale;
      const watching = pointer.inside && (clock-pointer.time < 4 || !!hover);
      const gx = watching ? Math.tanh(dx / max(44,130*scale)) : .31*sin(t*.92);
      const gy = watching ? Math.tanh(dy / max(44,122*scale)) : .18*sin(t*1.15);
      if (viewState.active && (clock-since>=duration || (auto && watching && !hover))) viewState.active='';
      if (!still && !viewState.active && !watching && clock>nextIdle) {
        play(idle[idleIndex++ % idle.length], idleIndex%2?1:-1, true);
      }
      const action = viewState.active;
      age = clock-since;
      if (label.textContent && clock>hideAt) label.textContent='';
      for (const btn of buttons) btn.classList.toggle('playing',btn.dataset.action===action);
      const q = {...base, armL:copyArm(restL),armR:copyArm(restR),eyeX:gx,eyeY:gy,yaw:gx*.86,nod:gy*.58,
        roll:gx*.078+.033*sin(1.54*t),lean:gx*.037,sway:.29*sin(t*1.55),tail:.38*sin(t*2.45),
        earL:.12*sin(t*2.7),earR:.12*cos(t*2.7),skirt:.18*sin(t*1.8),mouth:.28+.12*sin(2.28*t)};
      if (hover==='face') {q.blush=.65;q.brow=.62;}
      if (hover==='fin') q.earL=q.earR=.5+.27*sin(13*t);
      if (hover==='tail') q.tail=.88*sin(7*t);
      if (hover==='hand') q.armR=[60,37,.74,'wave'];
      viewState.face='neutral';
      if (action) {
        if (forced) {Object.assign(q,faces[action]);viewState.face=action;}
        else viewState.face = pose(action,age/duration,t,q,side,mini);
      }
      if (still) {
        for (const k of ['nod','roll','lean','sway','skirt','tail','earL','earR','stepL','stepR','dip','lift','yaw']) q[k]=0;
        q.armL=restL;q.armR=restR;
      }
      const approach = speed => still ? 1 : 1-Math.exp(-dt*speed);
      q.hair += -.28*(q.roll-p.roll)*5 - .12*q.lean + .038*sin(t*2.25);
      q.curl += -.45*p.roll + .16*sin(t*2.4);
      for (const k of Object.keys(base)) {
        const rate = k.startsWith('eye') ? 24 : ['yaw','nod','lean'].includes(k) ? 6 : ['hair','curl'].includes(k)?5:14;
        p[k] += (q[k]-p[k])*approach(rate);
      }
      for (const k of ['armL','armR']) {
        for(let n=0;n<3;n++) p[k][n]+=(q[k][n]-p[k][n])*approach(13);
        p[k][3]=q[k][3];
      }
      p.breath=sin(2.4*t);
      p.blink=still?0:Math.pow(max(0,1-abs(t-blinkAt)/.115),.64);
      if (t>blinkAt+.12) {double=!double && Math.random()<.22;blinkAt=t+(double ? .18 : 2.2+Math.random()*3.4);}
      if (effect && action && !still && age < duration*.8 && emitted <= age*3) {
        const s = emitted++%2 ? -1:1;
        p.fx.push({kind:effect,x:s*(158+Math.random()*43),y:150+Math.random()*96,angle:s*.21,
          size:0,alpha:0,born:clock,dir:s});
      }
      if (still) p.fx.length=0;
      p.fx = p.fx.filter(f => clock-f.born<1.28);
      for (const f of p.fx) {
        const u=(clock-f.born)/1.28;
        f.x+=f.dir*dt*(32+cos(9*u)*32);f.y-=dt*97;f.angle+=dt*.56*f.dir;
        f.size=(mini?14:18)*ease(u*6);f.alpha=1-ease((u-.52)*2.1);
      }
      draw(p,t,view,w,h);
      let dots=false;
      if (!mini && mode==='pixel') { sampler ||= matrix(surface,()=>{sampler=null;}); dots=sampler(canvas,dpr); }
      surface.classList.toggle('matrix',dots);
    }
    Object.assign(viewState,{update,sync,play,speak,p}); actors.push(viewState);sync();
    return viewState;
  }

  function dockMenu(host) {
    const dock = actor(host,'dock');
    const menu = add(document.body,'nav','tide-menu');
    menu.setAttribute('aria-label','快捷导航'); menu.hidden=true;
    dock.surface.setAttribute('aria-expanded','false');
    function close() {menu.hidden=true;dock.surface.setAttribute('aria-expanded','false');}
    for (const [title,url] of [['控制台','/'],['多端接入','/channels'],['记忆观测台','/memory-studio']]) {
      if (location.pathname.replace(/\/$/,'') === url.replace(/\/$/,'')) continue;
      add(menu,'a','',title).href=url;
    }
    add(menu,'button','','回到顶部 ↑').onclick=()=>{close();scrollTo({top:0,behavior:motion.matches?'instant':'smooth'});};
    dock.surface.onclick = () => {
      if (!menu.hidden) return close();
      dock.play('wave');menu.hidden=false;
      const r=host.getBoundingClientRect();
      menu.style.right=`${max(12,innerWidth-r.right)}px`;
      menu.style.bottom=`${max(12,innerHeight-r.top+10)}px`;
      dock.surface.setAttribute('aria-expanded','true');menu.firstElementChild.focus({preventScroll:true});
    };
    document.addEventListener('click',e=>{if(!host.contains(e.target) && !menu.contains(e.target)) close();});
    document.addEventListener('keydown',e=>{if(e.key==='Escape' && !menu.hidden){close();dock.surface.focus();}});
    window.addEventListener('resize',close);
    window.addEventListener('scroll',close,{passive:true});
  }
  function setMode(next) {
    mode=next==='pixel'?'pixel':'art';
    try {localStorage.setItem(key,mode);} catch {}
    actors.forEach(a=>a.sync());wake();
  }
  function wake() {if (!frameId && !document.hidden) frameId=requestAnimationFrame(frame);}
  function frame(now) {
    frameId=0;
    if(document.hidden) return;
    if (previous && now-previous<15) {wake();return;}
    const dt=previous?min(.15,(now-previous)/1000):.016;
    previous=now;clock+=dt;
    for (const a of actors) a.update(dt);
    if (actors.some(a=>a.visible && (!motion.matches || a.active || a.host.querySelector('.tide-caption:not(:empty)')))) wake();
  }
  function current() {return actors.find(a=>a.visible && a.type!=='dock') || actors.find(a=>a.visible);}
  function mount() {
    if (actors.length) return;
    document.body.classList.add('tide-on');
    const main=document.querySelector('.hero-stage');
    if (main) {
      actor(main,'hero'); actor(document.querySelector('.login-stage'),'login');
      dockMenu(document.querySelector('#dock-tile'));
    } else dockMenu(add(document.body,'aside','oak-float-dock'));
    const observer = new IntersectionObserver(wake);
    const resize = new ResizeObserver(wake);
    actors.forEach(a=>{observer.observe(a.surface);resize.observe(a.surface);});
    window.addEventListener('pointermove',e=>{
      Object.assign(pointer,{x:e.clientX,y:e.clientY,inside:true,time:clock});wake();
    },{passive:true,capture:true});
    document.addEventListener('pointerleave',()=>{pointer.inside=false;wake();});
    window.addEventListener('blur',()=>{pointer.inside=false;wake();});
    window.addEventListener('scroll',wake,{passive:true});
    document.addEventListener('visibilitychange',()=>{previous=0;wake();});
    motion.addEventListener('change',wake); wake();
  }
  window.OAKStage = {mount,setMode,getMode:()=>mode,speak:text=>current()?.speak(text),
    triggerZone:(zone,spam)=>current()?.play(spam?'cross':zone),
    setExpression:(name,duration)=>current()?.play(Object.hasOwn(faces,name)?name:'neutral',1,false,duration||2),
    setGaze:(x,y)=>{const r=current()?.surface.getBoundingClientRect();if(r){Object.assign(pointer,{x:r.left+r.width*(.5+.4*x),y:r.top+r.height*(.3+.4*y),inside:true,time:clock});wake();}},
    getDebugState:()=>({mode,stages:actors.map(a=>({key:a.type,visible:a.visible,action:a.active,expr:a.face,eyeX:a.p.eyeX,eyeY:a.p.eyeY,arm:a.p.armR.slice()}))})};
  mount();
})();
