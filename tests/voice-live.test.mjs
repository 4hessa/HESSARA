// المحادثة الصوتية المباشرة (Qwen-Audio-3.1-Live): طبقة التحكم مقابل اتصال محاكٍ يتبع أحداث الوثائق الرسمية
// (docs/VOICE-LIVE.md). هذه الاختبارات لا تتصل بـ QwenCloud؛ تثبت أننا نرسل ما تطلبه الوثائق ونفهم ما تعيده.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const KEYS = ["QWEN_LIVE_API_KEY", "QWEN_LIVE_URL", "QWEN_LIVE_SESSION_MODEL", "QWEN_LIVE_VOICE", "QWEN_LIVE_MAX_SECONDS", "QWEN_LIVE_USER_DAILY", "QWEN_LIVE_PLATFORM_DAILY"];
for (const k of KEYS) delete process.env[k];
const V = await import("../lib/voice/live.ts");

const cfg = { url: "wss://example.test/api-ws/v1/live?model=qwen-audio-3.1-live", key: "sk-test", sessionModel: "qwen-audio-4.0-realtime-preview", voice: "yunshu", maxSeconds: 30, userDaily: 5, platformDaily: 40 };

// اتصال محاكٍ: يفتح فورًا، ويسجّل ما يُرسل، ويتيح للاختبار أن يرسل أحداث الخادم.
function fakeSocket(onSend) {
  return class FakeWS {
    constructor(url, init) {
      this.url = url; this.init = init; this.readyState = 0; this.sent = []; this.listeners = {};
      FakeWS.last = this;
      queueMicrotask(() => { this.readyState = 1; this.fire("open", {}); });
    }
    addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
    fire(t, e) { for (const fn of this.listeners[t] ?? []) fn(e); }
    send(d) { const ev = JSON.parse(d); this.sent.push(ev); onSend?.(this, ev); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.fire("close", {}); }
    server(ev) { this.fire("message", { data: JSON.stringify(ev) }); }
  };
}
const answer = (s) => s.server({ type: "session.updated", event_id: "evt_u", session: { id: "sess_1", model: cfg.sessionModel, delegation: { type: "client" }, transport: { type: "rtc", sdp: "v=0 answer" } } });

test("الإعداد يتطلب المفتاح، وقيمه الافتراضية من الوثائق، ولا يصل إلى المتصفح إلا اسم الخادم والحدود", () => {
  try {
    assert.equal(V.liveConfig(), null);
    assert.equal(V.livePublic(), null);
    process.env.QWEN_LIVE_API_KEY = "sk-secret";
    process.env.QWEN_LIVE_MAX_SECONDS = "900";
    const c = V.liveConfig();
    assert.equal(c.url, "wss://ap-southeast-1.maas.qwencloudapi.com/api-ws/v1/live?model=qwen-audio-3.1-live");
    assert.equal(c.sessionModel, "qwen-audio-4.0-realtime-preview");
    assert.equal(c.voice, "yunshu");
    assert.equal(c.maxSeconds, 280, "لا تتجاوز مدة الدالة على Vercel");
    assert.deepEqual(V.livePublic(), { host: "ap-southeast-1.maas.qwencloudapi.com", maxSeconds: 280, userDaily: 5, duplex: true });
    assert.ok(!JSON.stringify(V.livePublic()).includes("sk-secret"));
  } finally {
    for (const k of KEYS) delete process.env[k];
  }
});

test("المحادثة المزدوجة تُطلب مع نموذج 4.0 وحده، كما تشترط الوثائق", () => {
  const base = { ...cfg, sessionModel: "qwen-audio-4.0-realtime-preview" };
  assert.deepEqual(V.sessionUpdate(base, "v=0", "i").session.turn_detection, { type: "duplex" });
  const flash = V.sessionUpdate({ ...base, sessionModel: "qwen-audio-3.1-realtime-flash" }, "v=0", "i").session;
  assert.equal("turn_detection" in flash, false);
  assert.equal(flash.model, "qwen-audio-3.1-realtime-flash");
  assert.deepEqual(flash.transport, { type: "rtc", sdp: "v=0" });
});

test("تعليمات النموذج الصوتي: الدور، والعربية مع اتباع المستخدم في الإنجليزية، والتفويض دون اختلاق نتائج", () => {
  const ar = V.frontInstructions({ name: "وكيل البرمجة", scope: "مراجعة الشفرة" }, "ar");
  assert.match(ar, /وكيل البرمجة/);
  assert.match(ar, /بالإنجليزية فأجب بالإنجليزية/);
  assert.match(ar, /فوّضه إلى التطبيق/);
  assert.match(ar, /لا تخترع/);
  const en = V.frontInstructions(undefined, "en");
  assert.match(en, /general technical consultant/);
  assert.match(en, /speaks Arabic, reply in Arabic/);
});

test("الاتصال وإعداد الجلسة كما في الوثائق، ثم الجواب والنصوص المتزامنة، وتنتهي الجلسة بـ session.closed", async () => {
  const out = [];
  const WS = fakeSocket((s, ev) => {
    if (ev.type === "session.update") {
      answer(s);
      s.server({ type: "session.input_transcript.delta", event_id: "evt_in1", delta: "مرحبًا", start_ms: 900, end_ms: 900 });
      s.server({ type: "session.output_transcript.delta", event_id: "evt_out1", delta: "أهلًا بك", start_ms: 2000, end_ms: 2000 });
      s.server({ type: "session.usage.updated", event_id: "evt_use", usage: { seconds: 5 } });
      s.server({ type: "session.closed", event_id: "evt_c", reason: "remote_hangup", session: { id: "sess_1" } });
    }
  });
  await V.runLiveSession({ cfg, sdp: "v=0 offer", instructions: "inst", lang: "ar", signal: new AbortController().signal, emit: (e) => out.push(e), runTask: async () => ({ spoken: "", result: "" }), WS });
  const s = WS.last;
  assert.equal(s.url, cfg.url);
  assert.equal(s.init.headers.Authorization, "Bearer sk-test");
  assert.match(s.init.headers["X-Session-Id"], /^sess_[0-9a-f]{32}$/);
  const up = s.sent.find((e) => e.type === "session.update");
  assert.ok(up.event_id);
  assert.deepEqual(up.session, {
    model: "qwen-audio-4.0-realtime-preview", modalities: ["text", "audio"], turn_detection: { type: "duplex" },
    delegation: { type: "client" }, instructions: "inst", voice: "yunshu", transport: { type: "rtc", sdp: "v=0 offer" },
  });
  assert.deepEqual(out.map((e) => e.t), ["answer", "in", "out", "usage", "closed"]);
  assert.equal(out[0].sdp, "v=0 answer");
  assert.deepEqual(out[1], { t: "in", id: "evt_in1", delta: "مرحبًا", ms: 900 });
  assert.equal(out.at(-1).reason, "remote_hangup");
  assert.equal(out.at(-1).seconds, 5);
});

test("المهمة المفوَّضة تعمل بالتوازي مرة واحدة: تقدّم لا يُنطق ثم نتيجة يقرؤها النموذج، والمحادثة مستمرة أثناءها", async () => {
  const out = [];
  let release;
  const calls = [];
  const WS = fakeSocket((s, ev) => {
    if (ev.type === "session.update") {
      answer(s);
      const created = { type: "session.delegation.created", event_id: "evt_d", delegation_id: "task_1", summary: "راجع خطة المشروع",
        context: { summary: "", messages: [{ role: "user", content: "عندي خطة من ثمانية أسابيع" }] } };
      s.server(created);
      s.server(created); // الحدث نفسه قد يصل مرتين
      s.server({ type: "session.output_transcript.delta", event_id: "evt_o", delta: "أعمل على ذلك الآن", start_ms: 1, end_ms: 1 });
      setTimeout(release, 20);
    }
    if (ev.type === "session.commentary.append") s.server({ type: "session.closed", event_id: "evt_c", reason: "remote_hangup", session: {} });
  });
  const runTask = (task) => { calls.push(task); return new Promise((r) => { release = () => r({ spoken: "الخطة تحتاج معايير قبول.", result: "الخطة تحتاج معايير قبول لكل مرحلة.", model: "Qwen" }); }); };
  await V.runLiveSession({ cfg, sdp: "v=0 offer", instructions: "i", lang: "ar", signal: new AbortController().signal, emit: (e) => out.push(e), runTask, WS });
  assert.equal(calls.length, 1, "مهمة واحدة رغم تكرار الحدث");
  assert.equal(calls[0].summary, "راجع خطة المشروع");
  assert.match(calls[0].context, /user: عندي خطة من ثمانية أسابيع/);
  const sent = WS.last.sent;
  const thinking = sent.find((e) => e.type === "session.thinking.append");
  const commentary = sent.find((e) => e.type === "session.commentary.append");
  assert.equal(thinking.delegation_id, "task_1");
  assert.deepEqual([commentary.delegation_id, commentary.content], ["task_1", "الخطة تحتاج معايير قبول."]);
  assert.ok(sent.indexOf(thinking) < sent.indexOf(commentary));
  const ts = out.map((e) => e.t);
  assert.ok(ts.indexOf("out") < ts.lastIndexOf("task"), "نص النموذج وصل أثناء تنفيذ المهمة");
  assert.deepEqual(out.filter((e) => e.t === "task").map((e) => e.status), ["running", "done"]);
  assert.equal(out.find((e) => e.status === "done").result, "الخطة تحتاج معايير قبول لكل مرحلة.");
});

test("فشل المهمة يُقال للمستخدم صوتيًا ويظهر فشلًا، لا نتيجة مختلقة", async () => {
  const out = [];
  const WS = fakeSocket((s, ev) => {
    if (ev.type === "session.update") { answer(s); s.server({ type: "session.delegation.created", event_id: "e", delegation_id: "t2", summary: "x" }); }
    if (ev.type === "session.commentary.append") s.server({ type: "session.closed", event_id: "c", reason: "remote_hangup", session: {} });
  });
  await V.runLiveSession({ cfg, sdp: "v=0 o", instructions: "i", lang: "ar", signal: new AbortController().signal, emit: (e) => out.push(e), runTask: async () => { throw new Error("لا يوجد نموذج متاح"); }, WS });
  assert.equal(WS.last.sent.find((e) => e.type === "session.commentary.append").content, "تعذر إكمال المهمة: لا يوجد نموذج متاح");
  assert.deepEqual(out.find((e) => e.t === "task" && e.status === "failed"), { t: "task", id: "t2", status: "failed", error: "لا يوجد نموذج متاح" });
});

test("بلوغ المدة القصوى من تقرير الاستهلاك يغلق الجلسة، وإنهاء المستخدم يرسل session.close", async () => {
  const out = [];
  const WS = fakeSocket((s, ev) => {
    if (ev.type === "session.update") { answer(s); s.server({ type: "session.usage.updated", event_id: "u", usage: { seconds: 30 } }); }
    if (ev.type === "session.close") s.server({ type: "session.closed", event_id: "c", reason: "close_requested", session: {} });
  });
  await V.runLiveSession({ cfg, sdp: "v=0 o", instructions: "i", lang: "en", signal: new AbortController().signal, emit: (e) => out.push(e), runTask: async () => ({}), WS });
  assert.ok(WS.last.sent.some((e) => e.type === "session.close"));
  assert.deepEqual(out.filter((e) => e.t === "limit"), [{ t: "limit", seconds: 30 }]);

  const ctl = new AbortController();
  const WS2 = fakeSocket((s, ev) => {
    if (ev.type === "session.update") { answer(s); setTimeout(() => ctl.abort(), 10); }
    if (ev.type === "session.close") s.server({ type: "session.closed", event_id: "c", reason: "close_requested", session: {} });
  });
  const out2 = [];
  await V.runLiveSession({ cfg, sdp: "v=0 o", instructions: "i", lang: "en", signal: ctl.signal, emit: (e) => out2.push(e), runTask: async () => ({}), WS: WS2 });
  assert.ok(WS2.last.sent.some((e) => e.type === "session.close"));
  assert.equal(out2.at(-1).t, "closed");
});

test("إنهاء الجلسة قبل فتح الاتصال لا يرسل إعداد الجلسة، فلا تبدأ مدة محسوبة", async () => {
  class SlowWS {
    constructor() { this.readyState = 0; this.sent = []; this.listeners = {}; SlowWS.last = this; setTimeout(() => { this.readyState = 1; this.fire("open", {}); }, 40); }
    addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
    fire(t, e) { for (const fn of this.listeners[t] ?? []) fn(e); }
    send(d) { this.sent.push(JSON.parse(d)); }
    close() { this.readyState = 3; }
  }
  const ctl = new AbortController();
  const out = [];
  setTimeout(() => ctl.abort(), 5);
  await V.runLiveSession({ cfg, sdp: "v=0 o", instructions: "i", lang: "ar", signal: ctl.signal, emit: (e) => out.push(e), runTask: async () => ({}), WS: SlowWS });
  assert.deepEqual(SlowWS.last.sent, []);
  assert.deepEqual(out, [{ t: "closed", reason: "close_requested", seconds: null }]);
});

test("أخطاء الخدمة: إعداد مرفوض، وجواب بلا SDP، واتصال يُرفض قبل الفتح", async () => {
  const out = [];
  const WS = fakeSocket((s, ev) => {
    if (ev.type === "session.update") s.server({ type: "error", event_id: "e", error: { type: "invalid_request_error", code: "invalid_session_configuration", message: "Invalid session configuration" } });
    if (ev.type === "session.close") s.server({ type: "session.closed", event_id: "c", reason: "close_requested", session: {} });
  });
  await V.runLiveSession({ cfg, sdp: "v=0 o", instructions: "i", lang: "ar", signal: new AbortController().signal, emit: (e) => out.push(e), runTask: async () => ({}), WS });
  assert.match(out.find((e) => e.t === "error").message, /invalid_session_configuration/);
  assert.equal(out.at(-1).t, "closed");

  const out2 = [];
  const WS2 = fakeSocket((s, ev) => {
    if (ev.type === "session.update") s.server({ type: "session.updated", event_id: "u", session: { delegation: { type: "client" } } });
    if (ev.type === "session.close") s.server({ type: "session.closed", event_id: "c", reason: "close_requested", session: {} });
  });
  await V.runLiveSession({ cfg, sdp: "v=0 o", instructions: "i", lang: "ar", signal: new AbortController().signal, emit: (e) => out2.push(e), runTask: async () => ({}), WS: WS2 });
  assert.match(out2.find((e) => e.t === "error").message, /SDP/);

  // اتصال حقيقي بـ WebSocket المدمج في Node: الترويستان تصلان، والخادم يرفض الترقية
  const seen = {};
  const srv = http.createServer();
  srv.on("upgrade", (req, sock) => { seen.auth = req.headers.authorization; seen.sid = req.headers["x-session-id"]; seen.url = req.url; sock.destroy(); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const out3 = [];
  try {
    await V.runLiveSession({ cfg: { ...cfg, url: `ws://127.0.0.1:${srv.address().port}/api-ws/v1/live?model=qwen-audio-3.1-live` }, sdp: "v=0 o", instructions: "i", lang: "ar", signal: new AbortController().signal, emit: (e) => out3.push(e), runTask: async () => ({}) });
  } finally { srv.close(); }
  assert.equal(seen.auth, "Bearer sk-test");
  assert.match(seen.sid, /^sess_[0-9a-f]{32}$/);
  assert.equal(seen.url, "/api-ws/v1/live?model=qwen-audio-3.1-live");
  assert.match(out3.find((e) => e.t === "error").message, /تعذر الاتصال بخدمة الصوت المباشر/);
  assert.equal(out3.at(-1).t, "closed");
});
