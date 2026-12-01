// اختبار شامل للمحادثة الصوتية المباشرة (Qwen-Audio-3.1-Live): التطبيق الحقيقي في Chromium بميكروفون وهمي يبث نغمة،
// وخادم يحاكي QwenCloud بأحداث الوثائق الرسمية (docs/VOICE-LIVE.md)، وطرف WebRTC حقيقي في صفحة ثانية يجيب على العرض
// ويرد بصوت، ومزوّد Anthropic محاكٍ تنفّذ به المهام المفوَّضة. يغطي: الموافقة، والاتصال، والصوت في الاتجاهين،
// والنص المتزامن من الطريقين بلا تكرار، وتفويض مهمة تعمل بالتوازي، والكتم، والإنهاء، والحدود، وحماية المسار.
// لا يثبت أن QwenCloud الحقيقية تقبل الطلبات: ذلك يحتاج مفتاحًا. التشغيل: npm run build && npm run e2e:voice
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { WebSocketServer } from "ws";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const axeSource = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const PORT = 4331;
const BASE = `http://localhost:${PORT}`;
const OUT = path.resolve("test-output", "voice");
fs.mkdirSync(OUT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hessara-voice-"));
const dbPath = path.join(tmp, "e2e.db");
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10_000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await sleep(step); }
}

// ميكروفون وهمي: نغمة متصلة يكررها Chromium، فيُقاس وصول الصوت وانقطاعه عند الكتم بلا تذبذب.
const wav = path.join(tmp, "tone.wav");
{
  const rate = 48_000, secs = 2, n = rate * secs;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 300 * i) / rate) * 12_000), 44 + i * 2);
  fs.writeFileSync(wav, b);
}

// ───── مزوّد Anthropic محاكٍ لتنفيذ المهام ─────
const llmCalls = [];
const TASK_ANSWER = "الخلاصة: الخطة قابلة للتنفيذ إن حُددت معايير قبول لكل مرحلة.\n\n## التفاصيل\n1. قسّم الأسابيع الثمانية إلى ثلاث مراحل.\n2. اجعل لكل مرحلة معيار قبول قابلًا للقياس.";
const llm = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    llmCalls.push({ headers: req.headers, body });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("message_start", { message: { id: "msg_v", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    const text = String(body.system ?? "") === "أجب بكلمة واحدة." ? "جاهز" : TASK_ANSWER;
    const parts = text.match(/[\s\S]{1,12}/g) ?? [];
    let i = 0;
    // بطيء عمدًا: تستغرق المهمة نحو ثانيتين، فيُختبر استمرار المحادثة أثناءها.
    const tick = () => {
      if (res.destroyed) return;
      if (i < parts.length) { ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: parts[i++] } }); return setTimeout(tick, 120); }
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 42 } });
      ev("message_stop", {});
      res.end();
    };
    tick();
  });
});
await new Promise((r) => llm.listen(0, "127.0.0.1", r));

// ───── QwenCloud محاكية: اتصال التحكم بأحداث الوثائق، والجواب من طرف WebRTC في المتصفح ─────
const qwen = { conns: [], answer: null };
const qhttp = http.createServer((req, res) => { res.writeHead(404); res.end(); });
const wss = new WebSocketServer({ noServer: true });
qhttp.on("upgrade", (req, sock, head) => {
  if (!req.url?.startsWith("/api-ws/v1/live")) return sock.destroy();
  wss.handleUpgrade(req, sock, head, (ws) => {
    const conn = { url: req.url, headers: req.headers, ws, got: [], closed: false };
    qwen.conns.push(conn);
    const send = (ev) => ws.readyState === 1 && ws.send(JSON.stringify({ event_id: `evt_${Math.random().toString(16).slice(2)}`, ...ev }));
    conn.send = send;
    ws.on("close", () => { conn.closed = true; });
    ws.on("message", async (data) => {
      const ev = JSON.parse(String(data));
      conn.got.push(ev);
      if (ev.type === "session.update") {
        const offer = ev.session?.transport?.sdp ?? "";
        if (offer.includes("fake-hangup")) {
          // جلسة من طلب API بلا متصفح: جواب صوري ثم إنهاء من الخدمة.
          send({ type: "session.updated", session: { transport: { type: "rtc", sdp: "v=0\r\nfake-answer" } } });
          send({ type: "session.closed", reason: "remote_hangup", session: { usage: { seconds: 3 } } });
          return ws.close();
        }
        const sdp = await qwen.answer(offer);
        send({ type: "session.updated", session: { id: "sess_mock", model: ev.session.model, delegation: { type: "client" }, transport: { type: "rtc", sdp } } });
      } else if (ev.type === "session.close") {
        send({ type: "session.closed", reason: "close_requested", session: { usage: { seconds: 12 } } });
        ws.close();
      }
    });
  });
});
await new Promise((r) => qhttp.listen(0, "127.0.0.1", r));
const QPORT = qhttp.address().port;

const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(PORT)], {
  env: {
    ...process.env, HESSARA_DB_PATH: dbPath, HESSARA_INSECURE_COOKIE: "1",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${llm.address().port}`, ANTHROPIC_API_KEY: "test-key",
    QWEN_LIVE_API_KEY: "test-live-key",
    QWEN_LIVE_URL: `ws://127.0.0.1:${QPORT}/api-ws/v1/live?model=qwen-audio-3.1-live`,
    QWEN_LIVE_MAX_SECONDS: "120", QWEN_LIVE_USER_DAILY: "2",
    NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
const waitUp = async () => { for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + "/api/models")).ok) return; } catch {} await sleep(500); } throw new Error("server did not start\n" + serverLog); };

// صفحة الطرف الآخر: تجيب على عرض المتصفح كما تفعل الخدمة، وترسل نغمة صوتًا للمساعد، وتقيس الصوت الواصل إليها.
const PEER = `<!doctype html><meta charset="utf-8"><script>
window.answer = async (offer) => {
  const pc = new RTCPeerConnection({ iceServers: [] });
  window.pc = pc;
  const ac = new AudioContext();
  const osc = ac.createOscillator(); osc.frequency.value = 520;
  const gain = ac.createGain(); gain.gain.value = 0.4;
  const dest = ac.createMediaStreamDestination();
  osc.connect(gain).connect(dest); osc.start();
  window.voiceGain = gain;
  pc.ondatachannel = (e) => { window.dc = e.channel; };
  // صوت المستخدم الواصل: يُشغَّل في عنصر صوت (يلزم Chromium ليصل إلى Web Audio) ويُقاس مستواه.
  pc.ontrack = (e) => {
    if (e.track.kind !== "audio") return;
    const el = new Audio(); el.srcObject = new MediaStream([e.track]); el.play().catch(() => {});
    window.sink = el;
    const an = ac.createAnalyser(); an.fftSize = 1024;
    ac.createMediaStreamSource(new MediaStream([e.track])).connect(an);
    window.level = () => { const b = new Float32Array(an.fftSize); an.getFloatTimeDomainData(b); let s = 0; for (const v of b) s += v * v; return Math.sqrt(s / b.length); };
  };
  await pc.setRemoteDescription({ type: "offer", sdp: offer });
  const audio = pc.getTransceivers().find((t) => t.receiver.track.kind === "audio");
  audio.direction = "sendrecv";
  await audio.sender.replaceTrack(dest.stream.getAudioTracks()[0]);
  await pc.setLocalDescription(await pc.createAnswer());
  if (pc.iceGatheringState !== "complete") await new Promise((r) => pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && r()));
  return pc.localDescription.sdp;
};
window.inbound = async () => {
  const s = await window.pc.getStats();
  let bytes = 0;
  for (const r of s.values()) if (r.type === "inbound-rtp" && r.kind === "audio") bytes = r.bytesReceived || 0;
  return { bytes, level: window.level ? window.level() : 0 };
};
// أعلى مستوى خلال مدة: النغمة متصلة، فالكتم يُعرف بانعدامه طوال المدة.
window.peak = async (ms) => { let m = 0; const end = Date.now() + ms; while (Date.now() < end) { m = Math.max(m, window.level ? window.level() : 0); await new Promise((r) => setTimeout(r, 50)); } return m; };
</script>`;

async function axe(page, label) {
  await page.addScriptTag({ content: axeSource });
  const r = await page.evaluate(async () => await window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] } }));
  const v = r.violations.map((x) => `${x.id}(${x.nodes.length}): ${x.nodes[0].target.join(" ")}`);
  check(`axe ${label}`, v.length === 0, v.join(" | "));
}

let browser;
try {
  await waitUp();
  browser = await chromium.launch({
    args: [
      "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`,
      "--autoplay-policy=no-user-gesture-required",
      // مرشحو ICE بعناوين حقيقية بدل أسماء mDNS، فيتصل الطرفان على الجهاز نفسه دون محلّل mDNS.
      "--disable-features=WebRtcHideLocalIpsWithMdns",
    ],
  });
  const peerCtx = await browser.newContext();
  const peer = await peerCtx.newPage();
  await peer.setContent(PEER);
  qwen.answer = (offer) => peer.evaluate((o) => window.answer(o), offer);

  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: "ar", permissions: ["microphone"], acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route(/\/api\/(pv|client-error)/, (r) => r.fulfill({ status: 204, body: "" }));

  // ── حماية المسار: الدخول، والموافقة، وصحة الطلب ──
  check("المسار يتطلب تسجيل الدخول (401)", (await ctx.request.post(BASE + "/api/voice/live", { data: { sdp: "v=0" } })).status() === 401);
  await ctx.request.post(BASE + "/api/auth/signup", { data: { name: "ريم", email: "reem@example.com", password: "voice-path-test-1", accept: true } });
  const noConsent = await ctx.request.post(BASE + "/api/voice/live", { data: { sdp: "v=0\r\nfake-hangup" } });
  check("المسار يرفض قبل الموافقة على الإرسال الخارجي (412)", noConsent.status() === 412 && (await noConsent.json()).code === "consent");
  check("طلب من مصدر آخر يُرفض (403)", (await ctx.request.post(BASE + "/api/voice/live", { headers: { origin: "https://evil.example" }, data: { sdp: "v=0" } })).status() === 403);

  // ── الصفحة قبل البدء ──
  await page.goto(BASE + "/voice");
  check("صفحة المحادثة الصوتية تعرض زر الميكروفون وإعداد الوكيل والنموذج",
    await page.getByRole("button", { name: "ابدأ المحادثة الصوتية" }).isVisible() && (await page.locator(".live-side select").count()) === 2);
  check("مؤشرات الحالة الأربعة ظاهرة", (await page.locator(".live-state").count()) === 4);
  const html = await (await ctx.request.get(BASE + "/voice")).text();
  check("مفتاح الخدمة لا يصل إلى صفحة المتصفح", !html.includes("test-live-key"));
  await page.locator(".live-side select").first().selectOption("planning");
  await page.locator(".live-side select").nth(1).selectOption("claude-opus-5-5");
  await page.screenshot({ path: path.join(OUT, "01-idle.png"), fullPage: true });
  await axe(page, "صفحة المحادثة الصوتية قبل البدء");

  // ── بدء الجلسة: الموافقة الخاصة بالصوت المباشر، ثم إذن الميكروفون، ثم الاتصال ──
  await page.getByRole("button", { name: "ابدأ المحادثة الصوتية" }).click();
  await page.getByRole("button", { name: "أوافق وأبدأ" }).waitFor();
  check("نافذة الموافقة تذكر QwenCloud وأن هسّارة لا تحفظ الصوت", (await page.locator("dialog[open]").innerText()).includes("QwenCloud") && (await page.locator("dialog[open]").innerText()).includes("لا تحفظ هسّارة الصوت"));
  check("لا اتصال بالخدمة قبل الموافقة", qwen.conns.length === 0);
  await page.getByRole("button", { name: "أوافق وأبدأ" }).click();
  await page.getByRole("button", { name: "اكتم الميكروفون" }).waitFor({ timeout: 30_000 });
  const conn = qwen.conns.at(-1);
  check("الاتصال بعنوان الخدمة ومعرّفها كما في الوثائق", conn.url === "/api-ws/v1/live?model=qwen-audio-3.1-live");
  check("ترويسة المصادقة تحمل المفتاح من الخادم، ومعرّف الجلسة بالصيغة الموثقة",
    conn.headers.authorization === "Bearer test-live-key" && /^sess_[0-9a-f]{32}$/.test(String(conn.headers["x-session-id"])));
  const up = conn.got.find((e) => e.type === "session.update");
  const sdp = up?.session?.transport?.sdp ?? "";
  check("إعداد الجلسة: نموذج المحادثة المزدوجة، وتفويض للتطبيق، ونقل WebRTC",
    up?.session?.model === "qwen-audio-4.0-realtime-preview" && up.session.turn_detection?.type === "duplex" && up.session.delegation?.type === "client" && up.session.transport?.type === "rtc");
  check("عرض SDP فيه أقسام الصوت والفيديو والبيانات ومرشحو ICE", /m=audio/.test(sdp) && /m=video/.test(sdp) && /m=application/.test(sdp) && /a=candidate:/.test(sdp) && /a=sendrecv/.test(sdp));
  check("تعليمات النموذج الصوتي تحمل دور الوكيل المختار وقاعدة اللغة", /وكيل التخطيط/.test(up.session.instructions) && /بالإنجليزية فأجب بالإنجليزية/.test(up.session.instructions));
  check("الجلسة الحالية تُرفض جلسة ثانية معها (409)", (await ctx.request.post(BASE + "/api/voice/live", { data: { sdp: "v=0\r\nfake-hangup" } })).status() === 409);

  // ── الصوت في الاتجاهين ──
  const a1 = await until(async () => { const s = await peer.evaluate(() => window.inbound()); return s.bytes > 2000 && s.level > 0.02 ? s : null; }, 8000);
  check("صوت الميكروفون يصل إلى الخدمة عبر WebRTC", !!a1, JSON.stringify(a1));
  check("مؤشر «يتحدث» يعمل من صوت المساعد الفعلي", !!(await until(async () => (await page.locator('.live-state[data-on="true"]', { hasText: "يتحدث" }).count()) > 0, 6000)));
  check("مؤشر «يستمع» مضاء أثناء الجلسة", (await page.locator('.live-state[data-on="true"]', { hasText: "يستمع" }).count()) === 1);

  // ── النص المتزامن: من اتصال التحكم ومن قناة البيانات، بلا تكرار، بالعربية والإنجليزية ──
  conn.send({ type: "session.input_transcript.delta", event_id: "evt_in_1", delta: "عندي خطة مشروع من ثمانية أسابيع،", start_ms: 1200, end_ms: 1200 });
  conn.send({ type: "session.input_transcript.delta", event_id: "evt_in_2", delta: " هل هي واقعية؟", start_ms: 2100, end_ms: 2100 });
  const dup = { type: "session.output_transcript.delta", event_id: "evt_out_1", delta: "Sure, let me check it.", start_ms: 3000, end_ms: 3000 };
  conn.send(dup);
  await peer.evaluate((e) => window.dc?.readyState === "open" && window.dc.send(JSON.stringify(e)), dup);
  await peer.evaluate(() => window.dc?.readyState === "open" && window.dc.send(JSON.stringify({ type: "session.output_transcript.delta", event_id: "evt_out_2", delta: " I'll ask a planning agent.", start_ms: 3400, end_ms: 3400 })));
  await page.locator(".live-turn--assistant", { hasText: "planning agent" }).waitFor({ timeout: 8000 });
  const log = await page.locator(".live-log").innerText();
  check("كلام المستخدم يظهر في فقاعة واحدة متصلة", (await page.locator(".live-turn--user").count()) === 1 && log.includes("عندي خطة مشروع من ثمانية أسابيع، هل هي واقعية؟"));
  check("الحدث الواصل من الطريقين يظهر مرة واحدة، ورسالة قناة البيانات تُعرض",
    log.split("Sure, let me check it.").length === 2 && log.includes("I'll ask a planning agent."));

  // ── تفويض مهمة: تعمل في الخلفية بوكيل التخطيط ونموذج المستخدم، والمحادثة مستمرة ──
  const llmBefore = llmCalls.length;
  conn.send({ type: "session.delegation.created", delegation_id: "dlg_1", task_id: "task_1", summary: "قيّم واقعية خطة مشروع من ثمانية أسابيع",
    context: { summary: "", messages: [{ seq: 1, role: "user", content: "عندي خطة مشروع من ثمانية أسابيع، هل هي واقعية؟" }] } });
  await page.locator('.live-task[data-status="running"]').waitFor({ timeout: 5000 });
  check("المهمة تظهر قيد التنفيذ ومؤشر «يحلّل» مضاء", (await page.locator('.live-state[data-on="true"]', { hasText: "يحلّل" }).count()) === 1);
  check("تقدّم لا يُنطق يُرسل إلى الخدمة فور التفويض", !!(await until(() => conn.got.some((e) => e.type === "session.thinking.append" && e.delegation_id === "dlg_1"), 3000)));
  conn.send({ type: "session.output_transcript.delta", event_id: "evt_out_3", delta: "أثناء ذلك، ما الموعد النهائي؟", start_ms: 9000, end_ms: 9000 });
  await page.locator(".live-turn--assistant", { hasText: "الموعد النهائي" }).waitFor({ timeout: 4000 });
  check("المحادثة تستمر أثناء تنفيذ المهمة", (await page.locator('.live-task[data-status="running"]').count()) === 1);
  check("كلام المساعد بعد فجوة طويلة يبدأ فقاعة جديدة", (await page.locator(".live-turn--assistant").count()) === 2);
  await page.screenshot({ path: path.join(OUT, "02-live-task.png"), fullPage: true });
  await axe(page, "الجلسة مفتوحة ومهمة قيد التنفيذ");
  await page.locator('.live-task[data-status="done"]').waitFor({ timeout: 20_000 });
  const commentary = conn.got.find((e) => e.type === "session.commentary.append");
  check("النتيجة تُرسل ليقرأها المساعد صوتيًا", commentary?.delegation_id === "dlg_1" && commentary.content.startsWith("الخلاصة: الخطة قابلة للتنفيذ"));
  const taskCall = llmCalls.slice(llmBefore).find((c) => String(c.body.system ?? "").includes("فوّضها المساعد الصوتي"));
  check("المهمة نُفذت بنموذج المستخدم وتعليمات وكيل التخطيط وسياق المحادثة",
    !!taskCall && taskCall.body.model.includes("opus") && String(taskCall.body.system).includes("معرّف الوكيل: planning") && JSON.stringify(taskCall.body.messages).includes("سياق المحادثة الصوتية"));
  check("لوحة المهام تعرض النموذج والنتيجة كاملة", (await page.locator(".live-task").innerText()).includes("Claude Opus 5.5"));
  await page.locator(".live-task-result summary").click();
  check("النتيجة الكاملة منسّقة", await page.locator(".live-task-result .prose ol").isVisible());

  // ── ترتيب الحوار بخط زمن الجلسة: رد يصل مبكرًا من قناة البيانات لا يتقدّم على سؤال سبقه ووصل متأخرًا من الخادم ──
  await peer.evaluate(() => window.dc.send(JSON.stringify({ type: "session.output_transcript.delta", event_id: "evt_out_9", delta: "Final answer.", start_ms: 20_000, end_ms: 20_000 })));
  await page.locator(".live-turn--assistant", { hasText: "Final answer." }).waitFor({ timeout: 4000 });
  conn.send({ type: "session.input_transcript.delta", event_id: "evt_in_9", delta: "سؤال أخير", start_ms: 19_000, end_ms: 19_000 });
  await page.locator(".live-turn--user", { hasText: "سؤال أخير" }).waitFor({ timeout: 4000 });
  const order = await page.locator(".live-turn").allInnerTexts();
  check("الفقاعات مرتبة بخط زمن الجلسة لا بلحظة الوصول", order.findIndex((x) => x.includes("سؤال أخير")) === order.findIndex((x) => x.includes("Final answer.")) - 1);

  // ── الكتم: لا يخرج صوت من الجهاز، ثم يعود ──
  const before = await peer.evaluate(() => window.peak(800));
  await page.getByRole("button", { name: "اكتم الميكروفون" }).click();
  await sleep(600);
  const mutedPeak = await peer.evaluate(() => window.peak(1500));
  check("الكتم يوقف صوت الميكروفون الواصل إلى الخدمة", before > 0.02 && mutedPeak < 0.002, `قبل ${before.toFixed(3)}، أثناء الكتم ${mutedPeak.toFixed(4)}`);
  check("زر الكتم يعلن حالته", (await page.getByRole("button", { name: "ألغِ كتم الميكروفون" }).getAttribute("aria-pressed")) === "true"
    && (await page.locator(".live-state", { hasText: "الميكروفون مكتوم" }).count()) === 1);
  await page.screenshot({ path: path.join(OUT, "03-muted.png") });
  await page.getByRole("button", { name: "ألغِ كتم الميكروفون" }).click();
  const unmuted = await until(async () => (await peer.evaluate(() => window.level())) > 0.02, 5000);
  check("إلغاء الكتم يعيد الصوت", !!unmuted);

  // ── الإنهاء: الخادم يرسل session.close، ويُطلق الميكروفون ──
  await page.getByRole("button", { name: "إنهاء الجلسة" }).click();
  await page.getByText("أنهيت الجلسة.").waitFor({ timeout: 8000 });
  check("الإنهاء يرسل session.close إلى الخدمة", !!(await until(() => conn.got.some((e) => e.type === "session.close"), 5000)));
  check("اتصال التحكم يُغلق بعد الإنهاء", !!(await until(() => conn.closed, 5000)));
  check("زر البدء يعود لجلسة جديدة", await page.getByRole("button", { name: "ابدأ المحادثة الصوتية" }).isEnabled());
  const dl = page.waitForEvent("download");
  await page.getByRole("button", { name: "نزّل النص" }).click();
  const file = await (await dl).path();
  const txt = fs.readFileSync(file, "utf8");
  check("تنزيل النص يحوي المحادثة ونتيجة المهمة", txt.includes("هل هي واقعية؟") && txt.includes("Sure, let me check it.") && txt.includes("معيار قبول"));
  await page.screenshot({ path: path.join(OUT, "04-ended.png"), fullPage: true });

  // ── الحد اليومي (2 في هذا الاختبار): جلسة ثانية تُنهيها الخدمة، ثم الثالثة تُرفض ──
  const second = await ctx.request.post(BASE + "/api/voice/live", { data: { sdp: "v=0\r\nfake-hangup" } });
  const lines = (await second.text()).trim().split("\n").map((l) => JSON.parse(l));
  check("بث الجلسة أسطر JSON: الجواب ثم الإغلاق بسبب الخدمة والمدة المحسوبة",
    lines[0]?.t === "answer" && lines.at(-1)?.t === "closed" && lines.at(-1).reason === "remote_hangup" && lines.at(-1).seconds === 3);
  const third = await ctx.request.post(BASE + "/api/voice/live", { data: { sdp: "v=0\r\nfake-hangup" } });
  check("بعد بلوغ الحد اليومي تُرفض الجلسة برسالة صريحة (429)", third.status() === 429 && (await third.text()).includes("بلغت حد الجلسات الصوتية لليوم"));
  check("عرض SDP غير صالح يُرفض (400)", (await ctx.request.post(BASE + "/api/voice/live", { data: { sdp: "hello" } })).status() === 400);
  check("وكيل غير معروف يُرفض (400)", (await ctx.request.post(BASE + "/api/voice/live", { data: { sdp: "v=0", agentId: "nope" } })).status() === 400);
  check("النموذج التجريبي لا يُقبل لتنفيذ المهام (400)", (await ctx.request.post(BASE + "/api/voice/live", { data: { sdp: "v=0", modelId: "demo" } })).status() === 400);

  // ── التنقل والإنجليزية والهاتف ──
  await page.goto(BASE + "/home");
  check("لوحة المستخدم تعرض بداية «محادثة صوتية مباشرة»", await page.locator('.chips a[href="/voice"]').isVisible());
  await ctx.addCookies([{ name: "hs_lang", value: "en", url: BASE }]);
  await page.goto(BASE + "/voice");
  check("الصفحة بالإنجليزية", await page.getByRole("button", { name: "Start the voice conversation" }).isVisible() && (await page.locator("html").getAttribute("dir")) === "ltr");
  await page.screenshot({ path: path.join(OUT, "05-en.png"), fullPage: true });
  await ctx.addCookies([{ name: "hs_lang", value: "ar", url: BASE }]);
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: "ar", storageState: await ctx.storageState() });
  const pp = await phone.newPage();
  await pp.goto(BASE + "/voice");
  const overflow = await pp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("الهاتف: لا تمرير أفقي، وزر الميكروفون ظاهر", overflow <= 0 && await pp.getByRole("button", { name: "ابدأ المحادثة الصوتية" }).isVisible(), `overflow=${overflow}`);
  await pp.screenshot({ path: path.join(OUT, "06-phone.png"), fullPage: true });
  await phone.close();

  check("لا أخطاء JavaScript في المتصفح", errors.length === 0, errors.slice(0, 3).join(" | "));
  check("لا يظهر المفتاح في سجل الخادم", !serverLog.includes("test-live-key"));
} catch (e) {
  check("تنفيذ السكربت", false, String(e.stack || e).slice(0, 900));
  console.log(serverLog.slice(-3000));
} finally {
  await browser?.close();
  server.kill();
  llm.close();
  for (const c of qwen.conns) c.ws.terminate();
  qhttp.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} نجح`);
  process.exit(failed.length ? 1 : 0);
}
