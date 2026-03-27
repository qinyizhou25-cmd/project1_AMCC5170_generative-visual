const canvas = document.getElementById("gl");
const input = document.getElementById("input");
const releaseBtn = document.getElementById("releaseBtn");
const statusEl = document.getElementById("status");
const video = document.getElementById("evapVideo");

/** @type {WebGL2RenderingContext} */
let gl;

let program;
let vao;

let uniforms = {};

// 文本纹理（由 offscreen canvas 生成）
let textCanvas;
let textCtx;
let textTex;

// 可选的视频纹理（用于“蒸发消散”的参考/噪声场）
let videoTex;
let videoReady = false;

let startTime = performance.now();

let text = "";
let isEvap = false;
let evapStart = 0;
const evapDurationMs = 2500;

function setStatus(msg) {
  if (!statusEl) return;
  statusEl.textContent = msg;
}

function compileShader(type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(log || "Shader compile failed");
  }
  return s;
}

function linkProgram(vsSource, fsSource) {
  const vs = compileShader(gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl.FRAGMENT_SHADER, fsSource);
  const p = gl.createProgram();
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p);
    gl.deleteProgram(p);
    throw new Error(log || "Program link failed");
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  return p;
}

function createFullScreenVAO() {
  const verts = new Float32Array([
    -1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1,
    -1, 1, 0, 1, 1, -1, 1, 0, 1, 1, 1, 1
  ]);

  vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

  const stride = 16;
  const locPos = 0;
  const locUV = 1;

  gl.enableVertexAttribArray(locPos);
  gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(locUV);
  gl.vertexAttribPointer(locUV, 2, gl.FLOAT, false, stride, 8);

  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
}

function initTextTexture() {
  textCanvas = document.createElement("canvas");
  textCanvas.width = 1024;
  textCanvas.height = 512;
  textCtx = textCanvas.getContext("2d");

  textTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, textTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    textCanvas.width,
    textCanvas.height,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    null
  );
  gl.bindTexture(gl.TEXTURE_2D, null);
}

function initVideoTexture() {
  videoTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, videoTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([0, 0, 0, 255])
  );
  gl.bindTexture(gl.TEXTURE_2D, null);

  const tryReady = () => {
    if (video.readyState >= 2) {
      videoReady = true;
      setStatus("蒸发参考视频：已加载");
    }
  };
  video.addEventListener("canplay", tryReady);
  video.addEventListener("loadeddata", tryReady);
  video.play().catch(() => {
    // 某些浏览器需要用户交互才允许播放；我们不强制。
  });
}

function wrapTextForCanvas(ctx, inputText, maxWidth) {
  // 支持显式换行：`\n` 代表强制换行；每一段再根据宽度做自动换行。
  const paragraphs = inputText.split("\n");
  const lines = [];

  for (const para of paragraphs) {
    if (para.length === 0) {
      // 连续换行/末尾换行时保留空行
      lines.push("");
      continue;
    }

    let line = "";
    for (const ch of Array.from(para)) {
      const test = line + ch;
      const w = ctx.measureText(test).width;
      if (w > maxWidth && line.length > 0) {
        lines.push(line);
        line = ch;
      } else {
        line = test;
      }
    }
    if (line.length) lines.push(line);
  }

  return lines;
}

function drawTextToCanvas() {
  const w = textCanvas.width;
  const h = textCanvas.height;
  textCtx.clearRect(0, 0, w, h);

  const padX = 70;
  const padTop = 90;
  const maxWidth = w - padX * 2;

  const fontSize = 64;
  const lineHeight = 76;

  // 复古手写风：用系统手写字体作为默认
  const fontStack =
    '"Segoe Print","Bradley Hand","Comic Sans MS","Marker Felt","Apple Chancery",cursive';
  textCtx.font = `${fontSize}px ${fontStack}`;
  textCtx.textBaseline = "top";

  // 绘制文字（纯 alpha 供 shader 使用）
  const lines = wrapTextForCanvas(textCtx, text, maxWidth);

  // 如果行太多，直接截断（原型）
  const maxLines = 4;
  const clipped = lines.slice(0, maxLines);

  const caretBlink =
    input && document.activeElement === input ? Math.floor(Date.now() / 500) % 2 : 0;
  const drawCaret = caretBlink === 1 && !isEvap;

  // 居中对齐
  for (let i = 0; i < clipped.length; i++) {
    const line = clipped[i];
    const metrics = textCtx.measureText(line);
    const x = (w - metrics.width) / 2;
    const y = padTop + i * lineHeight;

    // 轻微描边增强复古观感
    textCtx.lineWidth = 6;
    textCtx.strokeStyle = "rgba(255, 255, 255, 0.20)";
    textCtx.strokeText(line, x, y);
    textCtx.fillStyle = "rgba(245, 250, 255, 0.92)";
    textCtx.fillText(line, x, y);
  }

  if (drawCaret) {
    // 粗略估算光标位置：放在最后一行末尾
    const lastLine = clipped[clipped.length - 1] || "";
    const metrics = textCtx.measureText(lastLine);
    const x = (w - metrics.width) / 2 + metrics.width + 4;

    let caretY = padTop;
    if (clipped.length >= 1) caretY = padTop + (clipped.length - 1) * lineHeight;

    textCtx.fillStyle = "rgba(255, 255, 255, 0.85)";
    textCtx.fillRect(x, caretY + 6, 6, fontSize - 10);
  }
}

function updateTextTexture() {
  drawTextToCanvas();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, textTex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    0,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    textCanvas
  );
}

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.floor(innerWidth * dpr);
  const h = Math.floor(innerHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  gl.viewport(0, 0, canvas.width, canvas.height);
}

function getPanelRectPx() {
  const panel = document.getElementById("panel");
  const r = panel.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  return {
    x: r.left * dpr,
    y: r.top * dpr,
    w: r.width * dpr,
    h: r.height * dpr
  };
}

function initGL() {
  gl = canvas.getContext("webgl2", { antialias: true, alpha: false, premultipliedAlpha: false });
  if (!gl) throw new Error("WebGL2 not supported");

  const vs = `#version 300 es
  precision highp float;
  layout(location=0) in vec2 aPos;
  layout(location=1) in vec2 aUV;
  out vec2 vUV;
  void main(){
    vUV = aUV;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }`;

  // ShaderToy 风格：iResolution / iTime
  const fs = `#version 300 es
  precision highp float;
  in vec2 vUV;
  out vec4 fragColor;

  uniform vec2 u_resolution; // px
  uniform float u_time; // seconds

  uniform sampler2D u_textTex;
  uniform sampler2D u_evapTex;
  uniform float u_evapTexEnabled; // 0/1

  uniform vec4 u_panelRect; // x,y,w,h in px
  uniform float u_evapProgress; // 0..1
  uniform float u_isEvap; // 0/1

  // ---- noise helpers ----
  float hash11(float p){
    p = fract(p * 0.1031);
    p *= p + 33.33;
    p *= p + p;
    return fract(p);
  }
  float hash21(vec2 p){
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  float noise(vec2 p){
    vec2 i = floor(p);
    vec2 f = fract(p);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    vec2 u = f*f*(3.0-2.0*f);
    return mix(a, b, u.x) + (c - a)*u.y*(1.0-u.x) + (d - b)*u.x*u.y;
  }
  float fbm(vec2 p){
    float s = 0.0;
    float a = 0.5;
    for(int i=0;i<5;i++){
      s += a * noise(p);
      p = mat2(1.6, 1.2, -1.2, 1.6) * p;
      a *= 0.55;
    }
    return s;
  }

  vec2 rainUV(vec2 fragCoord){
    // 标准化坐标（类似 ShaderToy）
    return (fragCoord - 0.5 * u_resolution) / u_resolution.y;
  }

  vec3 rainBackground(vec2 fragCoord){
    vec2 p = rainUV(fragCoord);
    float t = u_time;

    vec3 col = vec3(0.02, 0.03, 0.05);

    // 远处雾气/水膜色块
    float haze = fbm(p * 1.2 + vec2(0.0, t*0.08));
    col += vec3(0.03, 0.04, 0.06) * haze;

    // 雨丝（多层）
    float streak = 0.0;
    for(int i=0;i<4;i++){
      float fi = float(i);
      float sp = 0.9 + fi*0.25;
      float y = p.y + t*0.25*sp;
      float x = p.x + 0.15*sin((p.y + fi)*2.0 + t*0.4);
      float cell = floor(x*12.0 + fi*17.0);
      float rnd = hash11(cell);
      float local = fract(y * (6.0 + rnd*4.0));
      float d = abs(local - 0.02 - rnd*0.06);
      streak += smoothstep(0.03, 0.0, d) * (0.55 + fi*0.15);
    }

    // 亮斑与眩光
    float sparkle = 0.0;
    for(int i=0;i<14;i++){
      float fi = float(i);
      vec2 q = vec2(hash11(fi*17.1), hash11(fi*31.7));
      q = q*2.0 - 1.0;
      q.x *= 1.2;
      q += 0.18*sin(vec2(fi*0.7, fi*1.3) + p*1.1 + t*0.2);
      float r = length(p - q);
      sparkle += 1.0/(1.0 + 40.0*r*r) * smoothstep(0.9, 1.0, noise(q*6.0 + t*0.05));
    }

    col += vec3(0.22, 0.28, 0.42) * (streak*0.08);
    col += vec3(0.10, 0.14, 0.20) * (sparkle*0.09);

    // 视角暗角
    float v = smoothstep(1.3, 0.2, length(p));
    col *= 0.65 + 0.35*v;

    return col;
  }

  void main(){
    vec2 fragCoord = gl_FragCoord.xy;
    vec3 col = rainBackground(fragCoord);

    // ---- text sampling in panel rect ----
    vec4 pr = u_panelRect;
    // panel 内坐标 -> uv(0..1)
    vec2 panelUV = (fragCoord - pr.xy) / pr.zw;
    vec2 inPanel = step(vec2(0.0), panelUV) * step(panelUV, vec2(1.0));
    float panelMask = inPanel.x * inPanel.y;

    float a = 0.0;
    if(panelMask > 0.5){
      vec4 t = texture(u_textTex, panelUV);
      a = t.a;

      // 蒸发效果：基于时间的噪声阈值 + 轻微拉伸漂移
      float prog = clamp(u_evapProgress, 0.0, 1.0);
      if(u_isEvap > 0.5 && a > 0.001){
        vec2 q = panelUV;
        float n = fbm(q*6.5 + vec2(0.0, u_time*0.22));

        // 让字“往上消失”，同时噪声扭曲采样
        vec2 disp = vec2(
          (n - 0.5) * 0.10,
          -(n - 0.5) * 0.22
        );
        disp *= smoothstep(0.0, 1.0, prog);
        q += disp * (0.6 + 1.2*prog);
        q.y -= prog * 0.22;
        q = clamp(q, vec2(0.0), vec2(1.0));

        float baseA = texture(u_textTex, q).a;

        // 使用视频纹理作为蒸发“参考图案”（可选）
        float v = 0.0;
        if(u_evapTexEnabled > 0.5){
          // video 纹理的 UV：轻微滑动，避免固定条纹
          vec2 vu = vec2(panelUV.x, 1.0 - panelUV.y);
          vu += vec2(u_time*0.05, prog*0.10);
          v = texture(u_evapTex, vu).r;
        }

        // dissolve 越往 prog 推进越强
        float dissolve = smoothstep(0.25, 0.75, v*0.65 + n*0.6 + prog*0.75);
        float upFade = 1.0 - smoothstep(0.55, 1.0, prog);

        a = baseA * (1.0 - dissolve) * upFade;

        // 增加发散亮边，让蒸发更“可见”
        float edge = smoothstep(0.02, 0.12, abs(n - (0.65 - prog*0.3)));
        vec3 textCol = vec3(1.0, 0.96, 0.98);
        col += textCol * edge * prog * 0.25;
      }

      // 非蒸发：直接显示文字（带一点冷光）
      if(u_isEvap < 0.5 || u_evapProgress < 0.001){
        vec3 textCol = vec3(0.95, 0.98, 1.0);
        col += textCol * a * 1.25;
      }
      // 蒸发过程中的主体文字
      if(u_isEvap > 0.5 && u_evapProgress > 0.001){
        vec3 textCol = mix(vec3(0.96, 0.98, 1.0), vec3(1.0, 0.75, 0.55), u_evapProgress*0.25);
        col += textCol * a * 1.55;
      }
    }

    // 顶部轻微水膜扰动（整体统一雨感）
    float water = fbm((fragCoord.xy/u_resolution)*2.2 + vec2(0.0, u_time*0.05));
    col += vec3(0.02,0.03,0.04) * water * 0.15;

    fragColor = vec4(col, 1.0);
  }`;

  program = linkProgram(vs, fs);
  createFullScreenVAO();

  gl.useProgram(program);

  uniforms.u_resolution = gl.getUniformLocation(program, "u_resolution");
  uniforms.u_time = gl.getUniformLocation(program, "u_time");

  uniforms.u_textTex = gl.getUniformLocation(program, "u_textTex");
  uniforms.u_evapTex = gl.getUniformLocation(program, "u_evapTex");
  uniforms.u_evapTexEnabled = gl.getUniformLocation(program, "u_evapTexEnabled");

  uniforms.u_panelRect = gl.getUniformLocation(program, "u_panelRect");
  uniforms.u_evapProgress = gl.getUniformLocation(program, "u_evapProgress");
  uniforms.u_isEvap = gl.getUniformLocation(program, "u_isEvap");

  // 纹理绑定（固定单位）
  gl.uniform1i(uniforms.u_textTex, 0);
  gl.uniform1i(uniforms.u_evapTex, 1);
  gl.uniform1f(uniforms.u_evapTexEnabled, 0.0);

  initTextTexture();
  initVideoTexture();

  updateTextTexture();
}

function startEvap() {
  if (!text || isEvap) return;
  isEvap = true;
  evapStart = performance.now();
  setStatus("蒸发中...");
}

function finishEvapIfNeeded(now) {
  if (!isEvap) return;
  const elapsed = now - evapStart;
  const prog = elapsed / evapDurationMs;
  if (prog >= 1.0) {
    isEvap = false;
    text = "";
    input.value = "";
    setStatus("已释放，可继续打字");
  }
}

function handleInputKeydown(e) {
  if (!input) return;
  if (isEvap) {
    e.preventDefault();
    return;
  }

  if (e.key === "Enter") {
    e.preventDefault();
    text += "\n";
    input.value = text;
    updateTextTexture();
    return;
  }

  if (e.key === "Backspace") {
    e.preventDefault();
    text = text.slice(0, -1);
    input.value = text;
    updateTextTexture();
    return;
  }

  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    text += e.key;
    input.value = text;
    updateTextTexture();
    return;
  }

  // 其他按键不处理
}

function animate() {
  resize();
  const now = performance.now();
  const t = (now - startTime) / 1000.0;

  finishEvapIfNeeded(now);

  const prog = isEvap ? (now - evapStart) / evapDurationMs : 0.0;
  const panelRect = getPanelRectPx();

  gl.useProgram(program);
  gl.bindVertexArray(vao);

  gl.uniform2f(uniforms.u_resolution, canvas.width, canvas.height);
  gl.uniform1f(uniforms.u_time, t);
  gl.uniform4f(uniforms.u_panelRect, panelRect.x, panelRect.y, panelRect.w, panelRect.h);
  gl.uniform1f(uniforms.u_evapProgress, prog);
  gl.uniform1f(uniforms.u_isEvap, isEvap ? 1.0 : 0.0);

  // 视频纹理更新（可选）
  if (videoReady && videoTex) {
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, videoTex);
    gl.uniform1f(uniforms.u_evapTexEnabled, 1.0);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    } catch (err) {
      // 某些浏览器在视频帧不可用时会抛错，忽略
    }
  } else {
    gl.uniform1f(uniforms.u_evapTexEnabled, 0.0);
  }

  // 每帧刷新一次纹理以便光标闪烁（原型；后续可优化）
  updateTextTexture();

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, textTex);

  gl.drawArrays(gl.TRIANGLES, 0, 6);

  gl.bindVertexArray(null);
  requestAnimationFrame(animate);
}

async function main() {
  try {
    initGL();
  } catch (err) {
    console.error(err);
    setStatus("WebGL 初始化失败（请检查浏览器/显卡）");
    return;
  }

  // 让面板点击聚焦输入框（用户体验）
  document.getElementById("panel").addEventListener("pointerdown", () => {
    input.focus();
  });

  input.addEventListener("keydown", handleInputKeydown);
  input.value = "";

  releaseBtn.addEventListener("click", () => {
    startEvap();
    input.focus();
  });

  setStatus("就绪：开始打字");
  input.focus();
  requestAnimationFrame(animate);
}

main();

