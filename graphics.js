/* graphics.js - realistic rendering for Open Road City: Jaipur
 *
 * Loaded after the main script. The game runs without it. With it you get:
 *   - an HDR post-processing pipeline: bloom, FXAA, god rays, ACES film tone mapping, colour grading,
 *     speed blur, chromatic aberration, film grain, vignette
 *   - rain with wet, reflective roads and dimmer, hazier light      (L)
 *   - volumetric headlight beams at night
 *   - tyre smoke, dust, skid marks, nitro flames
 *   - sun glare
 * J turns every effect on or off. Quality (O): Fast = no post-processing, High = 85% internal scale, Ultra = full scale.
 * All buffers are fixed size; nothing is allocated per frame.
 */
(function () {
  'use strict';
  var G = null, T = null, on = true;
  var tmp, tmp2, camDir, sunV, sz;
  var clamp = function (x, a, b) { return Math.max(a, Math.min(b, x)); };

  /* =====================================================================
   *  1. POST-PROCESSING
   *  Scene -> half-float render target (linear HDR + depth texture) -> bright pass -> blur chain -> composite to screen.
   *  While active the renderer's own tone mapping / sRGB output are switched off and done in the composite shader.
   *  If anything looks wrong at start-up (black screen, no float targets) it switches itself off and the normal renderer takes over.
   * ===================================================================== */
  var post = { active: false, failed: false, cap: undefined, w: 0, h: 0, frames: 0, rtS: null, rtA: null, rtB: null, rtC: null, rtD: null, fsScene: null, fsCam: null, fsMesh: null, m: {}, savedTM: 0, savedEnc: 0, sunUV: null };
  var VS = 'varying vec2 vUv;void main(){vUv=uv;gl_Position=vec4(position.xy,0.,1.);}';

  var FS_BRIGHT = [
    'varying vec2 vUv;uniform sampler2D tScene,tDepth;uniform vec2 texel;uniform float thr;',
    'vec3 pk(vec2 o){vec3 s=min(texture2D(tScene,vUv+o*texel).rgb,vec3(24.));float b=max(max(s.r,s.g),s.b);return s*max(b-thr,0.)/max(b,1e-4);}',
    'void main(){',
    '  vec3 c=(pk(vec2(-1.5,-1.5))+pk(vec2(1.5,-1.5))+pk(vec2(-1.5,1.5))+pk(vec2(1.5,1.5)))*.25;',
    '  float sky=step(.99995,texture2D(tDepth,vUv).r);',
    '  float l=dot(texture2D(tScene,vUv).rgb,vec3(.2126,.7152,.0722));',
    '  gl_FragColor=vec4(c,sky*smoothstep(.55,1.6,l));',
    '}'].join('\n');

  var FS_BLUR = [
    'varying vec2 vUv;uniform sampler2D tIn;uniform vec2 dir;',
    'void main(){',
    '  vec4 c=texture2D(tIn,vUv)*.227027;',
    '  c+=texture2D(tIn,vUv+dir*1.3846153846)*.3162162162;c+=texture2D(tIn,vUv-dir*1.3846153846)*.3162162162;',
    '  c+=texture2D(tIn,vUv+dir*3.2307692308)*.0702702703;c+=texture2D(tIn,vUv-dir*3.2307692308)*.0702702703;',
    '  gl_FragColor=c;',
    '}'].join('\n');

  var FS_COMP = [
    'varying vec2 vUv;',
    'uniform sampler2D tScene,tDepth,tBloomA,tBloomD;',
    'uniform vec2 texel,res,sunUV;',
    'uniform float exposure,bloomK,speed,nitro,time,sunVis,dayF,grain,vigK,aber,wet;',
    'float luma(vec3 c){return dot(c,vec3(.2126,.7152,.0722));}',
    'vec3 S(vec2 uv){return texture2D(tScene,uv).rgb;}',
    'float cl(vec3 c){c=c/(c+.6);return dot(c,vec3(.299,.587,.114));}',
    // FXAA (Lottes), run on a tone-compressed luma so HDR highlights do not over-trigger
    'vec3 fxaa(vec2 uv){',
    '  vec3 m=S(uv),nw=S(uv+vec2(-1.,-1.)*texel),ne=S(uv+vec2(1.,-1.)*texel),sw=S(uv+vec2(-1.,1.)*texel),se=S(uv+vec2(1.,1.)*texel);',
    '  float lM=cl(m),lNW=cl(nw),lNE=cl(ne),lSW=cl(sw),lSE=cl(se);',
    '  float lMin=min(lM,min(min(lNW,lNE),min(lSW,lSE))),lMax=max(lM,max(max(lNW,lNE),max(lSW,lSE)));',
    '  if(lMax-lMin<max(.03,lMax*.1))return m;',
    '  vec2 dir=vec2(-((lNW+lNE)-(lSW+lSE)),((lNW+lSW)-(lNE+lSE)));',
    '  float dr=max((lNW+lNE+lSW+lSE)*.03125,.0078125);',
    '  dir=clamp(dir/(min(abs(dir.x),abs(dir.y))+dr),-8.,8.)*texel;',
    '  vec3 a=.5*(S(uv+dir*(1./3.-.5))+S(uv+dir*(2./3.-.5)));',
    '  vec3 b=a*.5+.25*(S(uv+dir*-.5)+S(uv+dir*.5));',
    '  float lB=cl(b);',
    '  return (lB<lMin||lB>lMax)?a:b;',
    '}',
    'vec3 aces(vec3 c){',
    '  const mat3 I=mat3(vec3(.59719,.07600,.02840),vec3(.35458,.90834,.13383),vec3(.04823,.01566,.83777));',
    '  const mat3 O=mat3(vec3(1.60475,-.10208,-.00327),vec3(-.53108,1.10813,-.07276),vec3(-.07367,-.00605,1.07602));',
    '  c=I*(c/.6);vec3 a=c*(c+.0245786)-.000090537;vec3 b=c*(.983729*c+.4329510)+.238081;return clamp(O*(a/b),0.,1.);',
    '}',
    'vec3 srgb(vec3 c){c=max(c,0.);return mix(c*12.92,1.055*pow(c,vec3(1./2.4))-.055,step(.0031308,c));}',
    'float hash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}',
    'void main(){',
    '  vec2 uv=vUv,cv=uv-.5;float r=length(cv)*1.4142;',
    '  vec3 col=fxaa(uv);',
    // chromatic aberration grows toward the edges and with speed
    '  float k=aber*.0015*(1.+speed*3.+nitro*2.)*r;',
    '  if(k>.00001){col.r=S(uv+cv*k*2.).r;col.b=S(uv-cv*k*2.).b;}',
    // radial speed blur, only toward the screen edges
    '  float mb=speed*.055+nitro*.035;',
    '  if(mb>.004){vec3 acc=col;for(int i=1;i<=6;i++)acc+=S(uv-cv*mb*float(i)/6.);col=mix(col,acc/7.,smoothstep(.25,.95,r));}',
    // mild sharpen (clamped so bright edges do not ring)
    '  vec3 bl=(S(uv+vec2(texel.x,0.))+S(uv-vec2(texel.x,0.))+S(uv+vec2(0.,texel.y))+S(uv-vec2(0.,texel.y)))*.25;',
    '  col=max(col+clamp(col-bl,-.3,.3)*.4,0.);',
    // bloom (tight + wide)
    '  col+=(texture2D(tBloomA,uv).rgb*.55+texture2D(tBloomD,uv).rgb*.95)*bloomK;',
    // god rays: radial march through the blurred "bright sky" mask toward the sun
    '  if(sunVis>.01){',
    '    vec2 dl=(sunUV-uv)*(.85/16.),tc=uv;float acc=0.,w=1.;',
    '    for(int i=0;i<16;i++){tc+=dl;acc+=texture2D(tBloomA,tc).a*w;w*=.94;}',
    '    col+=vec3(1.,.82,.55)*acc*(1./16.)*sunVis*.5*(.35+.65*smoothstep(1.4,0.,length(sunUV-uv)*1.5));',
    '  }',
    // film tone mapping for the world, a soft shoulder for the sky so its colours stay as authored
    '  float sky=step(.99995,texture2D(tDepth,uv).r);',
    '  vec3 tm=aces(col*exposure);',
    '  vec3 sk=col/(1.+max(max(col.r,max(col.g,col.b))-1.,0.)*.8);',
    '  vec3 c=mix(tm,sk,sky);',
    // grade: slight saturation, warm light by day / cool at night, soft S-curve; rain desaturates
    '  float l=luma(c);',
    '  c=mix(vec3(l),c,1.1-.25*wet);',
    '  c*=mix(vec3(.95,.99,1.06),vec3(1.035,1.,.965),dayF);',
    '  c=mix(c,c*c*(3.-2.*c),.2);',
    '  c*=mix(1.,smoothstep(1.2,.3,r),vigK+speed*.3);',
    '  c=srgb(c);',
    '  float n=hash(uv*res+fract(time)*61.7)-.5;',
    '  c+=n*(grain*(1.-l*.8)+.0035);',
    '  gl_FragColor=vec4(c,1.);',
    '}'].join('\n');

  function mkMat(fs, u) {
    return new T.ShaderMaterial({ vertexShader: VS, fragmentShader: fs, uniforms: u, depthTest: false, depthWrite: false, fog: false, toneMapped: false });
  }
  function supported() {
    if (post.cap !== undefined) return post.cap;
    var r = G.renderer, ok = false;
    try { ok = !!(r.capabilities.isWebGL2 && (r.extensions.has('EXT_color_buffer_float') || r.extensions.has('EXT_color_buffer_half_float'))); } catch (e) { ok = false; }
    post.cap = ok; return ok;
  }
  function makeTarget(w, h, depth) {
    var rt = new T.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
      type: T.HalfFloatType, format: T.RGBAFormat, minFilter: T.LinearFilter, magFilter: T.LinearFilter,
      depthBuffer: !!depth, stencilBuffer: false, generateMipmaps: false
    });
    if (depth) rt.depthTexture = new T.DepthTexture(Math.max(1, w), Math.max(1, h), T.UnsignedIntType);
    return rt;
  }
  function disposeTargets() {
    ['rtS', 'rtA', 'rtB', 'rtC', 'rtD'].forEach(function (k) { if (post[k]) { post[k].dispose(); if (post[k].depthTexture) post[k].depthTexture.dispose(); post[k] = null; } });
    post.w = post.h = 0;
  }
  function ensureTargets() {
    G.renderer.getDrawingBufferSize(sz);
    var sc = G.quality >= 2 ? 1 : .85;
    var w = Math.max(64, Math.floor(sz.x * sc)), h = Math.max(64, Math.floor(sz.y * sc));
    if (post.rtS && post.w === w && post.h === h) return;
    disposeTargets();
    post.w = w; post.h = h;
    post.rtS = makeTarget(w, h, true);
    post.rtA = makeTarget(w >> 2, h >> 2, false); post.rtB = makeTarget(w >> 2, h >> 2, false);
    post.rtC = makeTarget(w >> 3, h >> 3, false); post.rtD = makeTarget(w >> 3, h >> 3, false);
    var m = post.m;
    m.bright.uniforms.texel.value.set(1 / w, 1 / h);
    m.comp.uniforms.texel.value.set(1 / w, 1 / h);
    m.comp.uniforms.res.value.set(w, h);
  }
  function initPost() {
    post.fsScene = new T.Scene(); post.fsCam = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    post.fsMesh = new T.Mesh(new T.PlaneGeometry(2, 2), null); post.fsMesh.frustumCulled = false; post.fsScene.add(post.fsMesh);
    post.sunUV = new T.Vector2(.5, .5);
    var U = function (v) { return { value: v }; }, m = post.m;
    m.bright = mkMat(FS_BRIGHT, { tScene: U(null), tDepth: U(null), texel: U(new T.Vector2()), thr: U(2.2) });
    m.blurH = mkMat(FS_BLUR, { tIn: U(null), dir: U(new T.Vector2()) });
    m.blurV = mkMat(FS_BLUR, { tIn: U(null), dir: U(new T.Vector2()) });
    m.blurH2 = mkMat(FS_BLUR, { tIn: U(null), dir: U(new T.Vector2()) });
    m.blurV2 = mkMat(FS_BLUR, { tIn: U(null), dir: U(new T.Vector2()) });
    m.comp = mkMat(FS_COMP, {
      tScene: U(null), tDepth: U(null), tBloomA: U(null), tBloomD: U(null), texel: U(new T.Vector2()), res: U(new T.Vector2()), sunUV: U(post.sunUV),
      exposure: U(1), bloomK: U(.45), speed: U(0), nitro: U(0), time: U(0), sunVis: U(0), dayF: U(1), grain: U(.03), vigK: U(.4), aber: U(1), wet: U(0)
    });
  }
  function setActive(v) {
    var r = G.renderer;
    if (v) { post.savedTM = r.toneMapping; post.savedEnc = r.outputEncoding; r.toneMapping = T.NoToneMapping; r.outputEncoding = T.LinearEncoding; }
    else { r.toneMapping = post.savedTM || T.ACESFilmicToneMapping; r.outputEncoding = post.savedEnc || T.sRGBEncoding; r.setRenderTarget(null); }
    post.active = v;
  }
  function fail(why) {
    console.warn('graphics.js: post-processing disabled (' + why + ')');
    post.failed = true; if (post.active) setActive(false); disposeTargets();
  }
  function pass(mat, target) { post.fsMesh.material = mat; G.renderer.setRenderTarget(target); G.renderer.render(post.fsScene, post.fsCam); }
  function sanityOk() {
    var gl = G.renderer.getContext(), buf = new Uint8Array(4), w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, any = false;
    var pts = [[.5, .5], [.5, .8], [.5, .2], [.2, .5], [.8, .5]];
    for (var i = 0; i < pts.length; i++) { gl.readPixels(Math.floor(w * pts[i][0]), Math.floor(h * pts[i][1]), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf); if (buf[0] + buf[1] + buf[2] > 0) any = true; }
    return any;
  }
  function runPost(scene, camera) {
    var r = G.renderer, m = post.m, W = post.w, H = post.h, day = G.dayF;
    ensureTargets();
    r.setRenderTarget(post.rtS); r.render(scene, camera);
    // sun position on screen (for god rays)
    camera.getWorldDirection(camDir);
    sunV.copy(G.sun.position).sub(G.sun.target.position).normalize();
    var facing = camDir.dot(sunV);
    tmp.copy(camera.position).addScaledVector(sunV, 1000).project(camera);
    post.sunUV.set(tmp.x * .5 + .5, tmp.y * .5 + .5);
    var sunVis = day > .5 && facing > .1 ? clamp((facing - .1) / .5, 0, 1) * clamp((day - .5) * 2, 0, 1) : 0;
    var wet = G.WX.wet, v = G.mode === 'drive' && G.player.veh ? G.player.veh : null;
    var sp = v ? clamp((Math.hypot(v.vx, v.vz) - 12) / 55, 0, 1) : 0;
    var nit = v && (G.K.ShiftLeft || G.K.ShiftRight) && sp > .05 && v.spec.kind !== 'bike' ? 1 : 0;
    m.bright.uniforms.tScene.value = post.rtS.texture; m.bright.uniforms.tDepth.value = post.rtS.depthTexture;
    m.bright.uniforms.thr.value = 2.3 - 1.65 * (1 - day);           // day: only the sun and hot glints bloom; night: lamps and windows glow
    pass(m.bright, post.rtA);
    var ax = 1 / (W >> 2), ay = 1 / (H >> 2), cx = 1 / (W >> 3), cy = 1 / (H >> 3);
    m.blurH.uniforms.tIn.value = post.rtA.texture; m.blurH.uniforms.dir.value.set(ax * 1.2, 0); pass(m.blurH, post.rtB);
    m.blurV.uniforms.tIn.value = post.rtB.texture; m.blurV.uniforms.dir.value.set(0, ay * 1.2); pass(m.blurV, post.rtA);
    m.blurH2.uniforms.tIn.value = post.rtA.texture; m.blurH2.uniforms.dir.value.set(ax * 2.2, 0); pass(m.blurH2, post.rtC);
    m.blurV2.uniforms.tIn.value = post.rtC.texture; m.blurV2.uniforms.dir.value.set(0, cy * 2.2); pass(m.blurV2, post.rtD);
    var u = m.comp.uniforms;
    u.tScene.value = post.rtS.texture; u.tDepth.value = post.rtS.depthTexture; u.tBloomA.value = post.rtA.texture; u.tBloomD.value = post.rtD.texture;
    u.exposure.value = r.toneMappingExposure; u.bloomK.value = .55 - .15 * day + .15 * wet; u.speed.value = sp; u.nitro.value = nit;
    u.time.value = G.time; u.sunVis.value = sunVis * (1 - .7 * wet); u.dayF.value = day; u.wet.value = wet;
    u.grain.value = .028; u.vigK.value = .38; u.aber.value = 1;
    pass(m.comp, null);
    post.frames++;
    if (post.frames === 3 || post.frames === 9) { if (!sanityOk()) fail('black frame'); }
  }

  /* =====================================================================
   *  2. RAIN, wet roads, hazy dim light
   * ===================================================================== */
  var rain = { mesh: null, mat: null, target: 0, wet: 0, applied: -1, roadMats: [] };
  var RAIN_N = 2600, RB = 22, RH = 26;
  function makeRain() {
    var pos = new Float32Array(RAIN_N * 6), end = new Float32Array(RAIN_N * 2);
    for (var i = 0; i < RAIN_N; i++) {
      var x = Math.random() * RB * 2, y = Math.random() * RH, z = Math.random() * RB * 2;
      pos.set([x, y, z, x, y, z], i * 6); end[i * 2] = 0; end[i * 2 + 1] = 1;
    }
    var g = new T.BufferGeometry();
    g.setAttribute('position', new T.BufferAttribute(pos, 3)); g.setAttribute('aEnd', new T.BufferAttribute(end, 1));
    var mat = new T.ShaderMaterial({
      transparent: true, depthWrite: false, fog: false,
      uniforms: { time: { value: 0 }, cam: { value: new T.Vector3() }, wet: { value: 0 }, day: { value: 1 } },
      vertexShader: 'attribute float aEnd;uniform float time,wet;uniform vec3 cam;varying float vA;const float RB=' + RB + '.,RH=' + RH + '.;' +
        'void main(){vec3 p=position;float sp=17.+fract(p.x*7.13)*7.;' +
        'p.x=cam.x+mod(p.x-cam.x,2.*RB)-RB;p.z=cam.z+mod(p.z-cam.z,2.*RB)-RB;p.y=cam.y-9.+mod(p.y-time*sp,RH);' +
        'p+=normalize(vec3(-.1,1.,-.05))*1.15*aEnd;' +
        'vec4 mv=modelViewMatrix*vec4(p,1.);vA=(1.-aEnd*.85)*.42*wet*(.5+.5*fract(position.z*3.7));gl_Position=projectionMatrix*mv;}',
      fragmentShader: 'varying float vA;uniform float day;void main(){gl_FragColor=vec4(vec3(.72,.8,.9)*(.25+.75*day),vA);}'
    });
    var m = new T.LineSegments(g, mat); m.frustumCulled = false; m.renderOrder = 6; m.visible = false;
    G.scene.add(m); rain.mesh = m; rain.mat = mat;
    // roads: DoubleSide standard material with polygon offset and a bump map
    var seen = [];
    for (var k = 0; k < G.scene.children.length; k++) {
      var o = G.scene.children[k], mt = o.isMesh && o.material;
      if (mt && mt.isMeshStandardMaterial && mt.polygonOffset && mt.side === T.DoubleSide && mt.bumpMap && seen.indexOf(mt) < 0) { seen.push(mt); }
    }
    rain.roadMats = seen.map(function (mt) { return { m: mt, r: mt.roughness, mt: mt.metalness, e: mt.envMapIntensity }; });
  }
  function updateRain(dt, cam) {
    rain.wet += (rain.target - rain.wet) * Math.min(1, dt * .35);
    var w = rain.wet; if (Math.abs(w - rain.target) < .004) w = rain.wet = rain.target;
    G.WX.wet = w; G.WX.dim = w;
    if (Math.abs(w - rain.applied) > .015 || (w === 0 && rain.applied !== 0)) {
      rain.applied = w; G.applyWeather();
      for (var i = 0; i < rain.roadMats.length; i++) { var q = rain.roadMats[i]; q.m.roughness = q.r - .62 * w; q.m.metalness = q.mt + .2 * w; q.m.envMapIntensity = (q.e || 1) + .9 * w; }
    }
    rain.mesh.visible = w > .02;
    if (rain.mesh.visible) { var u = rain.mat.uniforms; u.time.value = G.time; u.cam.value.copy(cam.position); u.wet.value = w; u.day.value = .25 + .75 * G.dayF; }
  }

  /* =====================================================================
   *  3. HEADLIGHT BEAMS (night / rain), pooled
   * ===================================================================== */
  var beams = { list: [], mat: null, n: 0 };
  function makeBeams() {
    var geo = new T.CylinderGeometry(2.9, .16, 17, 20, 1, true); geo.translate(0, 8.5, 0); geo.rotateX(Math.PI / 2);   // narrow end at the lamp, wide end 17 m ahead (+z)
    beams.mat = new T.ShaderMaterial({
      transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide, fog: false,
      uniforms: { k: { value: 0 } },
      vertexShader: 'varying vec3 vN,vV;varying float vT;void main(){vT=clamp(position.z/17.,0.,1.);vec4 mv=modelViewMatrix*vec4(position,1.);vN=normalize(normalMatrix*normal);vV=normalize(-mv.xyz);gl_Position=projectionMatrix*mv;}',
      fragmentShader: 'varying vec3 vN,vV;varying float vT;uniform float k;void main(){float f=abs(dot(normalize(vN),normalize(vV)));float a=pow(f,1.7)*pow(1.-vT,1.5)*k*.2;gl_FragColor=vec4(vec3(1.,.93,.78),a);}'
    });
    for (var i = 0; i < 16; i++) { var m = new T.Mesh(geo, beams.mat); m.visible = false; m.frustumCulled = false; m.renderOrder = 4; m.rotation.x = .05; beams.list.push(m); }
  }
  function updateBeams() {
    var k = clamp((.7 - G.dayF) / .4, 0, 1) + G.WX.dim * .35; k = Math.min(1, k);
    var i, used = 0;
    if (k < .03 || G.quality < 1) { for (i = 0; i < beams.list.length; i++) beams.list[i].visible = false; return; }
    beams.mat.uniforms.k.value = k;
    var cam = G.camera.position, vs = G.vehicles, pv = G.mode === 'drive' ? G.player.veh : null, cnt = 0;
    function give(v) {
      var bike = v.spec.kind === 'bike', n = bike ? 1 : 2, y = bike ? .85 : Math.min(1.2, (v.spec.hB || .8) * .78), z = v.spec.L / 2 - .15;
      for (var s = 0; s < n; s++) {
        if (used >= beams.list.length) return;
        var m = beams.list[used++]; if (m.parent !== v.group) v.group.add(m);
        m.position.set(bike ? 0 : (s ? 1 : -1) * v.spec.W * .3, y, z); m.visible = true;
      }
    }
    if (pv) { give(pv); cnt++; }
    for (i = 0; i < vs.length && cnt < 8; i++) {
      var v = vs[i]; if (v === pv || !v.group.visible) continue;
      if (Math.abs(v.x - cam.x) > 95 || Math.abs(v.z - cam.z) > 95) continue;
      if (!v.ai || Math.hypot(v.vx, v.vz) < 1) continue;     // parked cars have their lights off
      give(v); cnt++;
    }
    for (; used < beams.list.length; used++) beams.list[used].visible = false;
  }

  /* =====================================================================
   *  4. TYRE SMOKE / DUST / NITRO (one pooled Points object) and SKID MARKS (one ring-buffer mesh)
   * ===================================================================== */
  var MAX_P = 260, MAX_SK = 360, P = null, SK = null, flames = [], vig = null, glare = null, gradeOn = false;
  var lastMark = new Map(), smokeAcc = 0;
  function makeParticles() {
    var pos = new Float32Array(MAX_P * 3), col = new Float32Array(MAX_P * 3), siz = new Float32Array(MAX_P), alp = new Float32Array(MAX_P);
    var g = new T.BufferGeometry();
    g.setAttribute('position', new T.BufferAttribute(pos, 3).setUsage(T.DynamicDrawUsage));
    g.setAttribute('color', new T.BufferAttribute(col, 3).setUsage(T.DynamicDrawUsage));
    g.setAttribute('size', new T.BufferAttribute(siz, 1).setUsage(T.DynamicDrawUsage));
    g.setAttribute('alpha', new T.BufferAttribute(alp, 1).setUsage(T.DynamicDrawUsage));
    var m = new T.ShaderMaterial({
      transparent: true, depthWrite: false, uniforms: { scale: { value: 600 } },
      vertexShader: 'attribute float size;attribute float alpha;attribute vec3 color;varying float vA;varying vec3 vC;uniform float scale;' +
        'void main(){vA=alpha;vC=color;vec4 mv=modelViewMatrix*vec4(position,1.);gl_PointSize=clamp(size*scale/max(-mv.z,.5),1.,160.);gl_Position=projectionMatrix*mv;}',
      fragmentShader: 'varying float vA;varying vec3 vC;void main(){vec2 d=gl_PointCoord-.5;float r=length(d)*2.;if(r>1.)discard;gl_FragColor=vec4(vC,vA*(1.-r*r));}'
    });
    var pts = new T.Points(g, m); pts.frustumCulled = false; pts.renderOrder = 5; G.scene.add(pts);
    var life = new Float32Array(MAX_P), age = new Float32Array(MAX_P);
    for (var i = 0; i < MAX_P; i++) { life[i] = 0; age[i] = 1; }
    return { pts: pts, m: m, g: g, pos: pos, col: col, siz: siz, alp: alp, life: life, age: age, vel: new Float32Array(MAX_P * 3), grow: new Float32Array(MAX_P), base: new Float32Array(MAX_P), a0: new Float32Array(MAX_P), rise: new Float32Array(MAX_P), head: 0 };
  }
  function emit(x, y, z, vx, vy, vz, r, gg, b, size, life, grow, alpha, rise) {
    var p = P, i = p.head; p.head = (i + 1) % MAX_P;
    p.pos[i * 3] = x; p.pos[i * 3 + 1] = y; p.pos[i * 3 + 2] = z; p.vel[i * 3] = vx; p.vel[i * 3 + 1] = vy; p.vel[i * 3 + 2] = vz;
    p.col[i * 3] = r; p.col[i * 3 + 1] = gg; p.col[i * 3 + 2] = b; p.base[i] = size; p.grow[i] = grow; p.life[i] = life; p.age[i] = 0; p.a0[i] = alpha; p.rise[i] = rise;
  }
  function stepParticles(dt) {
    var p = P;
    for (var i = 0; i < MAX_P; i++) {
      if (p.age[i] >= p.life[i]) { p.alp[i] = 0; p.siz[i] = 0; continue; }
      p.age[i] += dt; var k = p.age[i] / p.life[i];
      if (k >= 1) { p.alp[i] = 0; p.siz[i] = 0; continue; }
      var d = Math.exp(-dt * 1.6);
      p.vel[i * 3] *= d; p.vel[i * 3 + 2] *= d; p.vel[i * 3 + 1] += p.rise[i] * dt;
      p.pos[i * 3] += p.vel[i * 3] * dt; p.pos[i * 3 + 1] += p.vel[i * 3 + 1] * dt; p.pos[i * 3 + 2] += p.vel[i * 3 + 2] * dt;
      p.siz[i] = p.base[i] + p.grow[i] * k; p.alp[i] = p.a0[i] * (k < .12 ? k / .12 : 1 - (k - .12) / .88);
    }
    var a = p.g.attributes; a.position.needsUpdate = a.size.needsUpdate = a.alpha.needsUpdate = a.color.needsUpdate = true;
  }
  function makeSkids() {
    var pos = new Float32Array(MAX_SK * 12), idx = new Uint16Array(MAX_SK * 6);
    for (var i = 0; i < MAX_SK; i++) { var o = i * 4; idx.set([o, o + 1, o + 2, o, o + 2, o + 3], i * 6); }
    var g = new T.BufferGeometry();
    g.setAttribute('position', new T.BufferAttribute(pos, 3).setUsage(T.DynamicDrawUsage)); g.setIndex(new T.BufferAttribute(idx, 1));
    var m = new T.MeshBasicMaterial({ color: 0x050505, transparent: true, opacity: .5, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, side: T.DoubleSide });
    var mesh = new T.Mesh(g, m); mesh.frustumCulled = false; mesh.renderOrder = 2; G.scene.add(mesh);
    return { mesh: mesh, pos: pos, g: g, head: 0, dirty: false };
  }
  function addSkid(x0, z0, x1, z1, w) {
    var dx = x1 - x0, dz = z1 - z0, L = Math.hypot(dx, dz); if (L < .05 || L > 4) return;
    var nx = -dz / L * w, nz = dx / L * w, y0 = G.groundH(x0, z0) + .07, y1 = G.groundH(x1, z1) + .07;
    var i = SK.head; SK.head = (i + 1) % MAX_SK; var a = SK.pos, o = i * 12;
    a[o] = x0 + nx; a[o + 1] = y0; a[o + 2] = z0 + nz; a[o + 3] = x0 - nx; a[o + 4] = y0; a[o + 5] = z0 - nz;
    a[o + 6] = x1 - nx; a[o + 7] = y1; a[o + 8] = z1 - nz; a[o + 9] = x1 + nx; a[o + 10] = y1; a[o + 11] = z1 + nz; SK.dirty = true;
  }
  function rearWheels(v) { var w = v.wheels, out = []; if (v.spec.kind === 'bike') return w.length ? [w[0]] : out; for (var i = 0; i < w.length; i++) if (!w[i].front) out.push(w[i]); return out; }
  function vehicleFx(v, dt) {
    var skid = v.skid || 0, spd = Math.hypot(v.vx, v.vz), rw = rearWheels(v), road = G.maskAt(v.x, v.z) === 1;
    for (var i = 0; i < rw.length; i++) {
      var q = rw[i]; q.pivot.getWorldPosition(tmp); var gy = G.groundH(tmp.x, tmp.z);
      if (!v.air && skid > .28) {
        var last = lastMark.get(q);
        if (last) addSkid(last[0], last[1], tmp.x, tmp.z, v.spec.kind === 'bike' ? .08 : .13); else { last = [0, 0]; lastMark.set(q, last); }
        last[0] = tmp.x; last[1] = tmp.z;
        if (smokeAcc > .028) {
          var s = 1.3 + skid * 1.7;
          if (road) emit(tmp.x, gy + .15, tmp.z, (Math.random() - .5) * 1.2 - v.vx * .06, .5 + Math.random() * .5, (Math.random() - .5) * 1.2 - v.vz * .06, .9, .9, .92, s, 3.2, 1 + skid, .34 * skid + .08, .5);
          else emit(tmp.x, gy + .2, tmp.z, (Math.random() - .5) * 2, .8, (Math.random() - .5) * 2, .62, .52, .38, s * .9, 2.4, .9, .42, .7);
        }
      } else if (lastMark.has(q)) lastMark.delete(q);
      if (!v.air && !road && spd > 7 && smokeAcc > .028 && Math.random() < .6) emit(tmp.x, gy + .1, tmp.z, Math.random() - .5, .9, Math.random() - .5, .6, .5, .37, .9, 1.8, 1.2, .26, .5);
    }
    var boost = v.driven && (G.K.ShiftLeft || G.K.ShiftRight) && spd > 4 && v.spec.kind !== 'bike' ? 1 : 0;
    for (var f = 0; f < flames.length; f++) {
      var fl = flames[f]; fl.visible = !!boost;
      if (boost) { fl.position.set((f ? 1 : -1) * v.spec.W * .26, .32, -v.spec.L / 2 - .1); var pu = .75 + Math.random() * .6; fl.scale.set(.5 * pu, .5 * pu, 1); if (fl.parent !== v.group) v.group.add(fl); }
    }
    if (boost && smokeAcc > .028) { v.group.getWorldPosition(tmp2); emit(tmp2.x - Math.sin(v.heading) * v.spec.L / 2, tmp2.y + .35, tmp2.z - Math.cos(v.heading) * v.spec.L / 2, -v.vx * .2, .2, -v.vz * .2, .4, .65, 1, .5, .5, .9, .55, 0); }
  }
  function nitroSprite() {
    var c = document.createElement('canvas'); c.width = c.height = 64;
    var g = c.getContext('2d'), r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(.25, 'rgba(120,190,255,.95)'); r.addColorStop(.6, 'rgba(40,110,255,.4)'); r.addColorStop(1, 'rgba(20,60,255,0)');
    g.fillStyle = r; g.fillRect(0, 0, 64, 64);
    var s = new T.Sprite(new T.SpriteMaterial({ map: new T.CanvasTexture(c), blending: T.AdditiveBlending, transparent: true, depthWrite: false, fog: false })); s.visible = false; return s;
  }

  /* =====================================================================
   *  5. DOM overlays used when post-processing is not running (Fast quality)
   * ===================================================================== */
  function makeOverlays() {
    vig = document.createElement('div');
    vig.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:1;opacity:0;background:radial-gradient(ellipse at 50% 50%,rgba(0,0,0,0) 52%,rgba(0,0,0,.55) 100%)';
    glare = document.createElement('div');
    glare.style.cssText = 'position:fixed;left:0;top:0;width:520px;height:520px;margin:-260px 0 0 -260px;pointer-events:none;z-index:1;opacity:0;mix-blend-mode:screen;background:radial-gradient(circle,rgba(255,236,190,.85) 0,rgba(255,214,150,.28) 22%,rgba(255,200,120,0) 62%)';
    document.body.appendChild(vig); document.body.appendChild(glare);
  }
  function setGrade(v) { gradeOn = v; G.canvas.style.filter = v ? 'contrast(1.07) saturate(1.14) brightness(1.02)' : ''; }

  /* =====================================================================
   *  lifecycle
   * ===================================================================== */
  function applyOn() {
    if (P) P.pts.visible = on; if (SK) SK.mesh.visible = on;
    if (glare) glare.style.display = on ? '' : 'none';
    if (!on) { rain.mesh && (rain.mesh.visible = false); for (var i = 0; i < beams.list.length; i++) beams.list[i].visible = false; for (var f = 0; f < flames.length; f++) flames[f].visible = false; }
  }
  var Graphics = {
    init: function (api) {
      G = api; T = api.THREE;
      tmp = new T.Vector3(); tmp2 = new T.Vector3(); camDir = new T.Vector3(); sunV = new T.Vector3(); sz = new T.Vector2();
      P = makeParticles(); SK = makeSkids(); makeOverlays(); makeRain(); makeBeams(); flames = [nitroSprite(), nitroSprite()];
      try { initPost(); } catch (e) { fail('init: ' + e.message); }
      applyOn();
      addEventListener('keydown', function (e) {
        if (e.repeat || !G.started) return;
        if (e.code === 'KeyJ') { on = !on; applyOn(); if (!on) { rain.target = 0; rain.wet = 0; G.WX.wet = G.WX.dim = 0; G.applyWeather(); } G.say(on ? 'Effects on' : 'Effects off'); }
        if (e.code === 'KeyL' && on) { rain.target = rain.target ? 0 : 1; G.say(rain.target ? 'Rain' : 'Clearing up'); }
      });
    },
    /* called by the game instead of renderer.render; returns false to let the game render normally */
    render: function (scene, camera) {
      if (!G) return false;
      var want = on && G.quality >= 1 && !post.failed && !!post.fsMesh && supported();
      if (want !== post.active) { try { setActive(want); } catch (e) { fail(e.message); return false; } }
      if (!post.active) return false;
      try { runPost(scene, camera); } catch (e) { fail(e.message); return false; }
      return true;
    },
    update: function (dt) {
      if (!G) return;
      var cam = G.camera;
      if (on) updateRain(dt, cam);
      if (!on) { vig.style.opacity = 0; glare.style.opacity = 0; if (gradeOn) setGrade(false); return; }
      var v = G.mode === 'drive' ? G.player.veh : null;
      P.m.uniforms.scale.value = (post.active ? post.h : G.renderer.domElement.height) * .55 / Math.tan(cam.fov * Math.PI / 360) / 2.2;
      smokeAcc += dt;
      if (v) vehicleFx(v, dt); else for (var f = 0; f < flames.length; f++) flames[f].visible = false;
      var list = G.vehicles;
      for (var i = 0; i < list.length; i++) { var o = list[i]; if (o === v || o.driven) continue; if ((o.skid || 0) > .5 && Math.abs(o.x - cam.position.x) < 60 && Math.abs(o.z - cam.position.z) < 60) vehicleFx(o, dt); }
      if (smokeAcc > .028) smokeAcc = 0;
      stepParticles(dt);
      if (SK.dirty) { SK.g.attributes.position.needsUpdate = true; SK.dirty = false; }
      updateBeams();
      // fallback overlays only when the post pipeline is not running
      var sp = v ? Math.hypot(v.vx, v.vz) : 0, nit = v && (G.K.ShiftLeft || G.K.ShiftRight) && sp > 4;
      vig.style.opacity = post.active ? 0 : (Math.min(1, Math.max(0, (sp - 14) / 50)) * .8 + (nit ? .25 : 0)).toFixed(3);
      var wantGrade = G.quality >= 1 && !post.active;
      if (gradeOn !== wantGrade) setGrade(wantGrade);
      // sun glare overlay (half strength when god rays are active)
      cam.getWorldDirection(camDir); sunV.copy(G.sun.position).sub(G.sun.target.position).normalize();
      var d = camDir.dot(sunV), day = G.dayF;
      if (d > .72 && day > .5) {
        tmp.copy(cam.position).addScaledVector(sunV, 500).project(cam);
        glare.style.transform = 'translate(' + ((tmp.x * .5 + .5) * innerWidth).toFixed(1) + 'px,' + ((-tmp.y * .5 + .5) * innerHeight).toFixed(1) + 'px)';
        glare.style.opacity = (Math.pow((d - .72) / .28, 1.5) * (day - .5) * 2 * (post.active ? .3 : .55) * (1 - .8 * G.WX.wet)).toFixed(3);
      } else glare.style.opacity = 0;
    }
  };
  window.Graphics = Graphics;
})();
