"use client";
// المحادثة الصوتية المباشرة (Qwen-Audio-3.1-Live). الصوت يمرّ مباشرة بين المتصفح و QwenCloud عبر WebRTC كما في
// المثال الرسمي (docs/VOICE-LIVE.md): مستقبِل صوت sendrecv، ومستقبِل فيديو، وقناة بيانات، وعرض SDP كامل بعد جمع ICE.
// التحكم على خادم هسّارة: يُرسل العرض إلى /api/voice/live، ويُقرأ منه الجواب والنصوص المتزامنة وتقدّم المهام أسطر JSON.
// الكتم محلي: يتوقف مسار الميكروفون فلا يخرج من الجهاز صوت. والإنهاء بقطع الطلب، فيغلق الخادم الجلسة.
// لا يحفظ الخادم صوتًا ولا نصًا؛ النص هنا في ذاكرة الصفحة فقط، ويُنزَّل ملفًا بطلب المستخدم.
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { LiveOut } from "@/lib/voice/live";
import { api, useApp } from "./app";
import type { PublicUser } from "@/lib/auth";
import { Dialog } from "./Dialog";
import { Icon } from "./Icon";
import { Markdown } from "./Markdown";

type Phase = "idle" | "starting" | "connecting" | "live" | "ended";
type Who = "user" | "assistant";
type Turn = { key: string; who: Who; text: string; at: number; end: number };
type Task = { id: string; status: "running" | "done" | "failed"; summary: string; result?: string; model?: string; error?: string; started: number; ended?: number };
export type LiveAgent = { id: string; name: string; icon: string };

type Session = {
  dead: boolean; done: boolean; audioStarted: boolean;
  ctx?: AudioContext; mic?: MediaStream; track?: MediaStreamTrack; pc?: RTCPeerConnection; sender?: RTCRtpSender;
  channels: RTCDataChannel[]; ctl?: AbortController; userAn?: AnalyserNode; botAn?: AnalyserNode;
  timers: ReturnType<typeof setTimeout>[];
};

const LIVE_ACK = "hs_live_ack";
const acked = () => { try { return localStorage.getItem(LIVE_ACK) === "1"; } catch { return false; } };
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
/** دقة النص المتزامن (كلمة أو جملة) غير محددة في الوثائق؛ تُضاف مسافة بعد علامة نهاية إن لم تبدأ القطعة بمسافة. */
const join = (a: string, b: string) => (/[.!?؟…:;،,]$/.test(a) && !/^\s/.test(b) ? `${a} ${b}` : a + b);

class UiError extends Error {}

/** ينتظر اكتمال جمع ICE كما في المثال الرسمي، بمهلة. */
function iceComplete(pc: RTCPeerConnection, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const timer = setTimeout(() => { pc.removeEventListener("icegatheringstatechange", check); reject(new Error("ice")); }, ms);
    function check() {
      if (pc.iceGatheringState !== "complete") return;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    }
    pc.addEventListener("icegatheringstatechange", check);
  });
}

function analyser(ctx: AudioContext, stream: MediaStream): AnalyserNode {
  const a = ctx.createAnalyser();
  a.fftSize = 512;
  a.smoothingTimeConstant = 0.72;
  ctx.createMediaStreamSource(stream).connect(a);
  return a;
}

/** شدة الصوت (جذر متوسط المربعات) من بيانات الزمن. */
function rms(a: AnalyserNode | undefined, buf: Uint8Array<ArrayBuffer>): number {
  if (!a) return 0;
  a.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
  return Math.sqrt(sum / buf.length);
}

/**
 * الموجة خلايا ثنائية (مضاءة أو مطفأة) حول خط أوسط: صوت المستخدم يصعد، وصوت المساعد ينزل. التردد المنخفض في المنتصف
 * والعالي عند الطرفين، فالرسمة متناظرة ولا تتأثر باتجاه الصفحة. اللون حبر الصفحة نفسه في الوضعين الفاتح والداكن.
 */
function drawBits(canvas: HTMLCanvasElement, user: AnalyserNode | undefined, bot: AnalyserNode | undefined, freq: Uint8Array<ArrayBuffer>) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext("2d");
  if (!g) return;
  const css = getComputedStyle(canvas);
  const ink = css.color, faint = css.getPropertyValue("--hair").trim() || "rgba(127,127,127,.15)";
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const cell = 5, step = 8;
  const cols = Math.max(8, Math.floor(w / step));
  const rows = Math.max(2, Math.floor((h / 2 - step / 2) / step));
  const x0 = (w - cols * step + (step - cell)) / 2;
  const mid = h / 2;
  const bands = (a: AnalyserNode | undefined) => {
    const out = new Array<number>(cols).fill(0);
    if (!a) return out;
    a.getByteFrequencyData(freq);
    // نطاق الكلام تقريبًا (حتى نحو 4 كيلوهرتز) من الخانة الأولى.
    const hz = a.context.sampleRate / a.fftSize;
    const top = Math.max(4, Math.min(freq.length - 1, Math.round(4000 / hz)));
    for (let c = 0; c < cols; c++) {
      const d = Math.abs(c - (cols - 1) / 2) / ((cols - 1) / 2);
      const v = freq[1 + Math.round(d * (top - 1))] / 255;
      out[c] = Math.round(Math.pow(v, 1.6) * rows);
    }
    return out;
  };
  const up = bands(user), down = bands(bot);
  for (let c = 0; c < cols; c++) {
    const x = x0 + c * step;
    for (let r = 0; r < rows; r++) {
      g.fillStyle = r < up[c] ? ink : faint;
      g.fillRect(x, mid - step / 2 - (r + 1) * step + (step - cell), cell, cell);
      g.fillStyle = r < down[c] ? ink : faint;
      g.fillRect(x, mid + step / 2 + r * step, cell, cell);
    }
    g.fillStyle = ink;
    g.fillRect(x, mid - 0.5, cell, 1);
  }
}

export function VoiceLive({ cfg, agents, initialAgent, admin }: {
  cfg: { host: string; maxSeconds: number; userDaily: number; duplex: boolean };
  agents: LiveAgent[]; initialAgent?: string; admin?: boolean;
}) {
  const { user, setUser, models, t, toast } = useApp();
  const taskModels = models.filter((m) => m.engine === "llm" && (m.status === "ready" || m.status === "configured"));
  const [supported, setSupported] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [agentId, setAgentId] = useState(agents.some((a) => a.id === initialAgent) ? initialAgent! : user?.prefAgent && agents.some((a) => a.id === user.prefAgent) ? user.prefAgent : "");
  const [modelId, setModelId] = useState(taskModels.some((m) => m.id === user?.prefModel) ? user!.prefModel! : "");
  const [muted, setMuted] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [endReason, setEndReason] = useState<string | null>(null);
  const [billed, setBilled] = useState<number | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [endedAt, setEndedAt] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const [hearing, setHearing] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [needsPlay, setNeedsPlay] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [consentOpen, setConsentOpen] = useState(false);
  const consentResolve = useRef<((ok: boolean) => void) | null>(null);
  const sess = useRef<Session | null>(null);
  const seen = useRef(new Set<string>());
  const mutedRef = useRef(false);
  const audioEl = useRef<HTMLAudioElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const logEl = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSupported(typeof window.RTCPeerConnection === "function" && !!navigator.mediaDevices?.getUserMedia && typeof window.AudioContext === "function");
  }, []);

  // مغادرة الصفحة أثناء الجلسة: يُغلق كل شيء ويُطلق الميكروفون.
  useEffect(() => () => { const s = sess.current; if (s) teardown(s); }, []);

  // الموجة: رسم مستمر أثناء الجلسة، وأبطأ مع تفضيل تقليل الحركة. ومنها مؤشرا «يستمع» و«يتحدث».
  const active = phase === "starting" || phase === "connecting" || phase === "live";
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const freq = new Uint8Array(new ArrayBuffer(256));
    const time = new Uint8Array(new ArrayBuffer(512));
    if (!active) { drawBits(el, undefined, undefined, freq); return; }
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let raf = 0, last = 0, heardAt = 0, spokeAt = 0, h = false, sp = false;
    const frame = (ts: number) => {
      raf = requestAnimationFrame(frame);
      if (reduced && ts - last < 250) return;
      last = ts;
      const s = sess.current;
      drawBits(el, s?.userAn, s?.botAn, freq);
      if (rms(s?.userAn, time) > 0.035) heardAt = ts;
      if (rms(s?.botAn, time) > 0.02) spokeAt = ts;
      const h2 = ts - heardAt < 400, sp2 = ts - spokeAt < 400;
      if (h2 !== h) setHearing((h = h2));
      if (sp2 !== sp) setSpeaking((sp = sp2));
    };
    raf = requestAnimationFrame(frame);
    const redraw = () => drawBits(el, sess.current?.userAn, sess.current?.botAn, freq);
    window.addEventListener("resize", redraw);
    return () => { cancelAnimationFrame(raf); window.removeEventListener("resize", redraw); setHearing(false); setSpeaking(false); };
  }, [active]);

  useEffect(() => {
    if (phase !== "live") return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [phase]);

  // النص يتبع آخر ما قيل ما دام المستخدم قريبًا من أسفله.
  useEffect(() => {
    const el = logEl.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight;
  }, [turns]);

  if (!user) return null;

  const L = {
    micDenied: t("لم يُسمح باستخدام الميكروفون. اسمح به من إعدادات المتصفح ثم أعد المحاولة.", "Microphone access was not allowed. Allow it in your browser settings and try again."),
    micMissing: t("لا يوجد ميكروفون متاح على هذا الجهاز.", "No microphone is available on this device."),
    ice: t("تعذر تجهيز الاتصال المباشر من هذا المتصفح أو هذه الشبكة.", "The media connection could not be prepared from this browser or network."),
    rtc: t("تعذر إنشاء الاتصال الصوتي المباشر مع الخدمة. قد تمنعه الشبكة أو جدار الحماية.", "The live audio connection to the service could not be established. The network or a firewall may be blocking it."),
    rtcTimeout: t("لم يكتمل الاتصال الصوتي في الوقت المحدد.", "The audio connection did not complete in time."),
    server: t("تعذر بدء الجلسة. أعد المحاولة بعد قليل.", "The session could not start. Try again shortly."),
    net: t("تعذر الاتصال بالخادم. تحقق من الشبكة ثم أعد المحاولة.", "Could not reach the server. Check your connection and try again."),
    lost: t("انقطع الاتصال بخادم هسّارة.", "The connection to the HESSARA server was lost."),
    taskEnded: t("انتهت الجلسة قبل اكتمال المهمة.", "The session ended before the task finished."),
  };

  function addDelta(who: Who, id: string, delta: string, ms: number) {
    if (!delta) return;
    if (id) { if (seen.current.has(id)) return; seen.current.add(id); }
    setTurns((prev) => {
      let last = -1;
      for (let i = prev.length - 1; i >= 0; i--) if (prev[i].who === who) { last = i; break; }
      // يتصل الكلام بفقاعة المتحدث الأخيرة ما لم تطل الفجوة. وإن تكلّم الآخر بينهما على خط زمن الجلسة (مقاطعة في
      // المحادثة المزدوجة) لا يتصل إلا بفجوة قصيرة جدًا، أي كلام متزامن، فيبقى ترتيب الحوار كما جرى.
      if (last >= 0) {
        const cur = prev[last];
        const between = prev.some((x) => x.who !== who && x.at > cur.end && x.at < ms);
        if (ms - cur.end < (between ? 700 : 2500)) {
          const next = prev.slice();
          next[last] = { ...cur, text: join(cur.text, delta), end: Math.max(cur.end, ms) };
          return next;
        }
      }
      // تُرتَّب الفقاعات بموضعها على خط الزمن لا بلحظة وصولها: الحدث يصل من طريقين قد يسبق أحدهما الآخر.
      const turn = { key: id || `${who}-${ms}-${prev.length}`, who, text: delta, at: ms, end: ms };
      const at = prev.findIndex((x) => x.at > ms);
      return at < 0 ? [...prev, turn] : [...prev.slice(0, at), turn, ...prev.slice(at)];
    });
  }

  function onTask(o: Extract<LiveOut, { t: "task" }>) {
    setTasks((prev) => {
      const i = prev.findIndex((x) => x.id === o.id);
      if (i < 0) return [...prev, { id: o.id, status: o.status, summary: o.summary ?? "", result: o.result, model: o.model, error: o.error, started: Date.now() }];
      const next = prev.slice();
      next[i] = { ...prev[i], status: o.status, result: o.result ?? prev[i].result, model: o.model ?? prev[i].model, error: o.error ?? prev[i].error, ended: o.status === "running" ? undefined : Date.now() };
      return next;
    });
    setAnnounce(o.status === "running" ? t("بدأت مهمة تحليل في الخلفية.", "An analysis task started in the background.")
      : o.status === "done" ? t("اكتملت مهمة، والنتيجة في لوحة المهام.", "A task finished; the result is in the tasks panel.")
      : t("تعذر إكمال مهمة.", "A task could not be completed."));
  }

  function teardown(s: Session) {
    s.dead = true;
    for (const x of s.timers) clearTimeout(x);
    s.ctl?.abort();
    for (const c of s.channels) { try { c.close(); } catch { /* أُغلقت */ } }
    try { s.pc?.close(); } catch { /* أُغلق */ }
    s.mic?.getTracks().forEach((track) => track.stop());
    void s.ctx?.close().catch(() => {});
    if (audioEl.current) audioEl.current.srcObject = null;
  }

  function finish(s: Session, reason: string, seconds?: number | null) {
    if (s.done) return;
    s.done = true;
    teardown(s);
    if (seconds != null) setBilled(seconds);
    setEndedAt(Date.now());
    setTasks((prev) => prev.map((x) => (x.status === "running" ? { ...x, status: "failed", error: L.taskEnded, ended: Date.now() } : x)));
    setEndReason(reason);
    setPhase("ended");
  }

  function fail(s: Session, message: string) {
    if (s.done) return;
    setError(message);
    finish(s, "error");
  }

  async function startAudio(s: Session) {
    const pc = s.pc;
    if (s.dead || s.audioStarted || !pc?.remoteDescription || pc.connectionState !== "connected" || !s.channels.some((c) => c.readyState === "open")) return;
    s.audioStarted = true;
    try {
      await s.sender!.replaceTrack(s.track!);
      if (s.dead) return;
      for (const x of s.timers) clearTimeout(x);
      s.track!.enabled = !mutedRef.current;
      setStartedAt(Date.now());
      setPhase("live");
    } catch {
      fail(s, L.rtc);
    }
  }

  function bindChannel(s: Session, ch: RTCDataChannel) {
    s.channels.push(ch);
    ch.addEventListener("open", () => void startAudio(s));
    // الأحداث نفسها تصل من الخادم أيضًا؛ يُعرض النص مرة واحدة بحسب event_id، ولا يُتصرَّف هنا في غير النص.
    ch.addEventListener("message", (e) => {
      try {
        const m = JSON.parse(String(e.data)) as { type?: string; event_id?: string; delta?: unknown; start_ms?: unknown };
        if ((m.type === "session.input_transcript.delta" || m.type === "session.output_transcript.delta") && typeof m.delta === "string")
          addDelta(m.type === "session.input_transcript.delta" ? "user" : "assistant", String(m.event_id ?? ""), m.delta, Number(m.start_ms) || 0);
      } catch { /* رسالة غير مفهومة */ }
    });
  }

  function onEvent(s: Session, o: LiveOut) {
    if (s.dead) return;
    switch (o.t) {
      case "answer":
        setPhase("connecting");
        s.timers.push(setTimeout(() => { if (!s.audioStarted) fail(s, L.rtcTimeout); }, 30_000));
        // كما في المثال الرسمي: أسطر SDP بنهاية CRLF وسطر أخير فارغ.
        s.pc!.setRemoteDescription({ type: "answer", sdp: o.sdp.trim().replace(/\r?\n/g, "\r\n") + "\r\n" })
          .then(() => startAudio(s), () => fail(s, L.rtc));
        break;
      case "in": case "out":
        addDelta(o.t === "in" ? "user" : "assistant", o.id, o.delta, o.ms);
        break;
      case "task": onTask(o); break;
      case "usage": setBilled(o.seconds); break;
      case "limit":
        setNotice(t(`بلغت الجلسة مدتها القصوى (${clock(cfg.maxSeconds)}). تُغلق الآن.`, `The session reached its maximum length (${clock(cfg.maxSeconds)}). Closing now.`));
        break;
      case "error": setError(o.message); break;
      case "closed": finish(s, o.reason, o.seconds); break;
    }
  }

  async function confirmLive(): Promise<boolean> {
    if (user!.externalConsent && acked()) return true;
    setConsentOpen(true);
    return new Promise((resolve) => { consentResolve.current = resolve; });
  }

  async function answerConsent(yes: boolean) {
    if (yes && !user!.externalConsent) {
      const r = await api<{ user: PublicUser }>("/api/me", { method: "PATCH", body: { externalConsent: true } });
      if (r.ok) setUser(r.data.user);
      else { toast(r.data.error ?? t("تعذر حفظ الموافقة.", "Could not save your consent.")); yes = false; }
    }
    if (yes) { try { localStorage.setItem(LIVE_ACK, "1"); } catch { /* يُسأل مرة أخرى في الزيارة التالية */ } }
    setConsentOpen(false);
    consentResolve.current?.(yes);
    consentResolve.current = null;
  }

  async function start() {
    if (active || consentOpen) return;
    if (!(await confirmLive())) return;
    const s: Session = { dead: false, done: false, audioStarted: false, channels: [], timers: [] };
    sess.current = s;
    seen.current = new Set();
    setTurns([]); setTasks([]); setError(null); setNotice(null); setEndReason(null); setBilled(null); setStartedAt(null); setEndedAt(null); setNeedsPlay(false);
    setPhase("starting");
    try {
      s.ctx = new AudioContext();
      try {
        // يطلب المتصفح إذن الميكروفون هنا صراحةً، بعد ضغط المستخدم وموافقته.
        s.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (e) {
        throw new UiError((e as DOMException).name === "NotFoundError" ? L.micMissing : L.micDenied);
      }
      if (s.dead) return teardown(s);
      void s.ctx.resume().catch(() => {});
      s.track = s.mic.getAudioTracks()[0];
      s.track.enabled = false; // لا يُرسل صوت قبل اكتمال الاتصال
      s.userAn = analyser(s.ctx, s.mic);

      const pc = new RTCPeerConnection({ iceServers: [] });
      s.pc = pc;
      s.sender = pc.addTransceiver("audio", { direction: "sendrecv" }).sender;
      pc.addTransceiver("video", { direction: "recvonly" });
      bindChannel(s, pc.createDataChannel("oai-events"));
      pc.addEventListener("datachannel", ({ channel }) => bindChannel(s, channel));
      pc.addEventListener("track", ({ track }) => {
        if (s.dead || track.kind !== "audio") return;
        const stream = new MediaStream([track]);
        const el = audioEl.current;
        if (el) { el.srcObject = stream; el.play().catch(() => setNeedsPlay(true)); }
        s.botAn = analyser(s.ctx!, stream);
      });
      pc.addEventListener("connectionstatechange", () => {
        if (pc.connectionState === "failed") fail(s, L.rtc);
        else void startAudio(s);
      });
      await pc.setLocalDescription(await pc.createOffer());
      try { await iceComplete(pc, 15_000); } catch { throw new UiError(L.ice); }
      const sdp = pc.localDescription?.sdp ?? "";
      if (!/^a=candidate:/m.test(sdp)) throw new UiError(L.ice);
      if (s.dead) return;

      s.ctl = new AbortController();
      let res: Response;
      try {
        res = await fetch("/api/voice/live", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ sdp, agentId: agentId || null, modelId: modelId || null }), signal: s.ctl.signal,
        });
      } catch (e) {
        if (s.dead) return;
        throw new UiError((e as Error).name === "AbortError" ? L.server : L.net);
      }
      if (!res.ok || !res.body) {
        const d = (await res.json().catch(() => ({}))) as { error?: string };
        throw new UiError(d.error ?? L.server);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try { chunk = await reader.read(); } catch { break; }
        if (chunk.done) break;
        buf += dec.decode(chunk.value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          try { onEvent(s, JSON.parse(line) as LiveOut); } catch { /* سطر غير مفهوم */ }
        }
      }
      // انتهى البث دون حدث الإغلاق: انقطع الطلب.
      if (!s.done) fail(s, L.lost);
    } catch (e) {
      if (s.done) return;
      fail(s, e instanceof UiError ? e.message : L.server);
    }
  }

  function end() {
    const s = sess.current;
    if (s && !s.done) finish(s, "close_requested");
  }

  function toggleMute() {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    const s = sess.current;
    if (s?.audioStarted && s.track) s.track.enabled = !next;
  }

  function download() {
    const name = (w: Who) => (w === "user" ? t("أنت", "You") : t("هسّارة", "HESSARA"));
    const lines = [
      t("محادثة صوتية مباشرة — هسّارة", "Live voice conversation — HESSARA"),
      new Date().toLocaleString(),
      "",
      ...turns.map((x) => `[${clock(x.at / 1000)}] ${name(x.who)}: ${x.text}`),
      ...(tasks.length ? ["", t("المهام", "Tasks"), ...tasks.map((x) => `- ${x.summary || "—"}\n${x.status === "done" ? x.result : x.error ?? ""}`)] : []),
    ];
    const blob = new Blob([lines.join("\n") + "\n"], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `hessara-voice-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // المدة من لحظة اكتمال الاتصال، وتبقى بعد الإنهاء كما انتهت.
  const elapsed = startedAt ? Math.max(0, ((phase === "live" ? now : endedAt ?? now) - startedAt) / 1000) : 0;
  const running = tasks.filter((x) => x.status === "running").length;
  const agentName = agents.find((a) => a.id === agentId)?.name ?? t("مستشار عام", "General consultant");
  const reasonText: Record<string, string> = {
    close_requested: t("أنهيت الجلسة.", "You ended the session."),
    expired: t("انتهت الجلسة ببلوغ مدتها القصوى.", "The session ended at its maximum length."),
    content: t("أنهت الخدمة الجلسة بسبب سياسة المحتوى لديها.", "The service ended the session under its content policy."),
    remote_hangup: t("أنهت خدمة الصوت الجلسة.", "The voice service ended the session."),
    connection_lost: t("انقطع الاتصال بخدمة الصوت.", "The connection to the voice service was lost."),
    error: t("توقفت الجلسة بسبب خطأ.", "The session stopped because of an error."),
  };
  const busy = phase === "starting" || phase === "connecting";
  const states = [
    { key: "listen", on: phase === "live" && !muted, pulse: hearing && !muted, label: muted && phase === "live" ? t("الميكروفون مكتوم", "Microphone muted") : t("يستمع", "Listening") },
    { key: "speak", on: speaking, pulse: speaking, label: t("يتحدث", "Speaking") },
    { key: "reason", on: running > 0, pulse: running > 0, label: t("يحلّل", "Reasoning") },
    { key: "tasks", on: tasks.length > 0, pulse: false, label: `${t("المهام", "Tasks")} ${running}/${tasks.length}` },
  ];

  if (supported === false)
    return (
      <div className="notice notice-warn" role="alert"><Icon name="alert" size={16} />
        <span>{t("هذا المتصفح لا يدعم الاتصال الصوتي المباشر (WebRTC). استخدم إصدارًا حديثًا من Chrome أو Edge أو Safari أو Firefox، أو اكتب استشارتك.", "This browser does not support live audio connections (WebRTC). Use a recent Chrome, Edge, Safari or Firefox, or write your consultation.")}</span>
      </div>
    );

  return (
    <div className={`live live--${phase}`}>
      <section className="live-stage" aria-label={t("المحادثة", "Conversation")}>
        <div className="live-viz-wrap">
          <span className="live-viz-label live-viz-label--top" aria-hidden="true">{t("أنت", "You")}</span>
          <canvas ref={canvas} className="live-viz" aria-hidden="true" />
          <span className="live-viz-label live-viz-label--bottom" aria-hidden="true">{t("هسّارة", "HESSARA")}</span>
          {phase === "live" ? (
            <button type="button" className="live-mic" aria-pressed={muted} onClick={toggleMute}
              aria-label={muted ? t("ألغِ كتم الميكروفون", "Unmute the microphone") : t("اكتم الميكروفون", "Mute the microphone")}>
              <Icon name={muted ? "micOff" : "mic"} size={26} />
            </button>
          ) : (
            <button type="button" className="live-mic" onClick={start} disabled={busy || supported === null} aria-busy={busy}
              aria-label={busy ? t("جارٍ الاتصال…", "Connecting…") : t("ابدأ المحادثة الصوتية", "Start the voice conversation")}>
              {busy ? <span className="spinner" /> : <Icon name="mic" size={26} />}
            </button>
          )}
        </div>

        <ul className="live-states" aria-label={t("حالة الجلسة", "Session state")}>
          {states.map((x) => (
            <li key={x.key} className="live-state" data-on={x.on} data-pulse={x.pulse}><span className="live-dot" aria-hidden="true" />{x.label}</li>
          ))}
        </ul>

        <div className="live-bar">
          <span className="live-time" aria-label={t("مدة الجلسة", "Session time")}>
            {clock(elapsed)}<span className="muted"> / {clock(cfg.maxSeconds)}</span>
          </span>
          <span className="live-meter" role="progressbar" aria-label={t("المدة المستهلكة من الحد الأقصى", "Time used of the maximum")}
            aria-valuemin={0} aria-valuemax={cfg.maxSeconds} aria-valuenow={Math.round(elapsed)}>
            <span style={{ inlineSize: `${Math.min(100, (elapsed / cfg.maxSeconds) * 100)}%` }} />
          </span>
          {busy && <button type="button" className="btn btn-secondary btn-sm" onClick={end}>{t("إلغاء", "Cancel")}</button>}
          {phase === "live" && (
            <button type="button" className="btn btn-sm live-end" onClick={end}><Icon name="hangup" size={18} /> {t("إنهاء الجلسة", "End session")}</button>
          )}
        </div>
        <p className="live-status" role="status" aria-live="polite">
          {phase === "idle" && (cfg.duplex
            ? t("اضغط زر الميكروفون لتبدأ. يمكنك مقاطعة المساعد في أي لحظة.", "Press the microphone to begin. You can interrupt the assistant at any moment.")
            : t("اضغط زر الميكروفون لتبدأ.", "Press the microphone to begin."))}
          {phase === "starting" && t("يُجهَّز الميكروفون والاتصال…", "Preparing the microphone and connection…")}
          {phase === "connecting" && t("يُنشأ الاتصال الصوتي المباشر…", "Establishing the live audio connection…")}
          {phase === "live" && (muted ? t("الميكروفون مكتوم؛ لا يخرج صوتك من جهازك.", "The microphone is muted; your voice does not leave your device.") : t("الجلسة مفتوحة. تكلّم متى شئت.", "The session is open. Speak whenever you like."))}
          {phase === "ended" && endReason && `${reasonText[endReason] ?? reasonText.connection_lost}${billed != null ? ` ${t(`المدة المحسوبة: ${clock(billed)}.`, `Billed time: ${clock(billed)}.`)}` : ""}`}
        </p>
        {needsPlay && phase === "live" && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => { audioEl.current?.play().then(() => setNeedsPlay(false), () => {}); }}>
            <Icon name="play" size={16} /> {t("شغّل صوت المساعد", "Play the assistant's voice")}
          </button>
        )}
        {notice && <div className="notice notice-warn"><Icon name="clock" size={16} /><span>{notice}</span></div>}
        {error && <div className="notice notice-danger" role="alert"><Icon name="alert" size={16} /><span>{error}</span></div>}
        <audio ref={audioEl} autoPlay className="sr-only" />
        <span className="sr-only" role="status" aria-live="polite">{announce}</span>
      </section>

      <aside className="live-side" aria-label={t("إعداد الجلسة والمهام", "Session settings and tasks")}>
        <section className="card">
          <h2 className="t-h4">{t("الإعداد", "Settings")}</h2>
          <label className="field">
            <span className="label">{t("الوكيل", "Agent")}</span>
            <select className="select" value={agentId} onChange={(e) => setAgentId(e.target.value)} disabled={phase !== "idle" && phase !== "ended"}>
              <option value="">{t("مستشار عام", "General consultant")}</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="label">{t("نموذج المهام", "Task model")}</span>
            <select className="select" value={modelId} onChange={(e) => setModelId(e.target.value)} disabled={phase !== "idle" && phase !== "ended"}>
              <option value="">{t("تلقائي (أول نموذج يعمل)", "Automatic (first working model)")}</option>
              {taskModels.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            <span className="hint">{t("المساعد الصوتي يحاور، ويفوّض التحليل المفصل إلى هذا الوكيل بهذا النموذج؛ تُحسب كل مهمة من حدّك اليومي.", "The voice assistant converses and delegates detailed analysis to this agent on this model; each task counts toward your daily limit.")}</span>
          </label>
          {(phase === "live" || busy) && <p className="t-caption">{t(`الإعداد مثبّت طوال هذه الجلسة (${agentName})، ويمكن تغييره بعد إنهائها.`, `Settings are fixed for this session (${agentName}) and can be changed after it ends.`)}</p>}
        </section>

        <section className="card" aria-labelledby="live-tasks-h">
          <h2 id="live-tasks-h" className="t-h4">{t("مهام الخلفية", "Background tasks")}</h2>
          {tasks.length === 0 ? (
            <p className="t-small muted">{t("حين يحتاج طلبك تحليلًا مفصلًا يفوّضه المساعد إلى وكيل هسّارة، وتظهر المهمة هنا بينما يستمر الحديث.", "When a request needs detailed analysis, the assistant delegates it to a HESSARA agent; the task appears here while the conversation continues.")}</p>
          ) : (
            <ol className="live-tasks">
              {tasks.map((x) => (
                <li key={x.id} className="live-task" data-status={x.status}>
                  <div className="live-task-head">
                    {x.status === "running" ? <span className="spinner" aria-hidden="true" /> : <Icon name={x.status === "done" ? "check" : "alert"} size={16} />}
                    <span className="live-task-title" dir="auto">{x.summary || t("مهمة", "Task")}</span>
                  </div>
                  <span className="t-caption">
                    {x.status === "running" ? t("قيد التنفيذ", "Running") : x.status === "done" ? t("اكتملت", "Done") : t("تعذرت", "Failed")}
                    {x.model && <> · <bdi>{x.model}</bdi></>}
                    {x.ended && ` · ${clock((x.ended - x.started) / 1000)}`}
                  </span>
                  {x.status === "done" && x.result && (
                    <details className="live-task-result"><summary>{t("النتيجة كاملة", "Full result")}</summary><div className="prose"><Markdown text={x.result} /></div></details>
                  )}
                  {x.status === "failed" && x.error && <p className="t-small" dir="auto">{x.error}</p>}
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className="card">
          <h2 className="t-h4">{t("الخصوصية والحدود", "Privacy and limits")}</h2>
          <ul className="list-check t-small">
            <li><span aria-hidden="true">•</span><span>{t("يُبث صوتك مباشرة إلى خدمة QwenCloud بقناة مشفّرة، ولا تحفظ هسّارة الصوت ولا النص.", "Your voice streams directly to QwenCloud over an encrypted channel; HESSARA keeps neither the audio nor the text.")}</span></li>
            <li><span aria-hidden="true">•</span><span>{t("خادم الخدمة:", "Service host:")} <bdi className="ltr">{cfg.host}</bdi></span></li>
            <li><span aria-hidden="true">•</span><span>{t("أقصى مدة للجلسة:", "Maximum session length:")} <bdi>{clock(cfg.maxSeconds)}</bdi> · {t("الحد اليومي للجلسات:", "Daily session limit:")} <bdi>{cfg.userDaily}</bdi></span></li>
            <li><span aria-hidden="true">•</span><span>{t("المهام تحليل نصي فقط، ولا ينفّذ المساعد أي إجراء خارجي.", "Tasks are text analysis only; the assistant performs no external actions.")}</span></li>
          </ul>
          {admin && <p className="t-caption">{t("للمشرف: الإعداد ومتغيرات البيئة في docs/VOICE-LIVE.md.", "Admin: setup and environment variables are in docs/VOICE-LIVE.md.")}</p>}
        </section>
      </aside>

      <section className="live-log-wrap" aria-labelledby="live-log-h">
        <div className="row-between">
          <h2 id="live-log-h" className="t-h4">{t("النص المتزامن", "Live transcript")}</h2>
          {turns.length > 0 && <button type="button" className="btn btn-ghost btn-sm" onClick={download}><Icon name="download" size={16} /> {t("نزّل النص", "Download transcript")}</button>}
        </div>
        <div ref={logEl} className="live-log" role="log" aria-live="off" tabIndex={0}>
          {turns.length === 0 ? (
            <p className="t-small muted">{phase === "live" ? t("سيظهر هنا ما تقوله وما يرد به المساعد.", "What you say and what the assistant replies will appear here.") : t("لم تبدأ محادثة بعد.", "No conversation yet.")}</p>
          ) : turns.map((x) => (
            <div key={x.key} className={`live-turn live-turn--${x.who}`}>
              <span className="live-turn-who">{x.who === "user" ? t("أنت", "You") : t("هسّارة", "HESSARA")}<span className="t-caption"> · {clock(x.at / 1000)}</span></span>
              <p dir="auto">{x.text}</p>
            </div>
          ))}
        </div>
        {phase === "ended" && (
          <p className="t-small muted">{t("النص محفوظ في هذه الصفحة فقط ويختفي عند مغادرتها.", "The transcript lives only on this page and disappears when you leave it.")} <Link className="link" href="/consult/new">{t("ابدأ استشارة مكتوبة", "Start a written consultation")}</Link></p>
        )}
      </section>

      <Dialog open={consentOpen} onClose={() => answerConsent(false)} title={t("محادثة صوتية مباشرة مع خدمة خارجية", "A live voice conversation with an external service")}>
        <div className="dialog-body">
          <p>{t("سيُبث صوتك مباشرة من متصفحك إلى خدمة QwenCloud طوال الجلسة، ويرد المساعد بصوت. لا تحفظ هسّارة الصوت ولا النص على خوادمها.", "Your voice will stream directly from your browser to the QwenCloud service for the whole session, and the assistant will reply by voice. HESSARA keeps neither the audio nor the text on its servers.")}</p>
          <ul className="list-check">
            <li><span aria-hidden="true">•</span><span>{t("حين يفوّض المساعد مهمة تحليل، يُرسل ملخص المحادثة إلى النموذج اللغوي الذي اخترته لتنفيذها.", "When the assistant delegates an analysis task, a summary of the conversation is sent to the language model you chose to run it.")}</span></li>
            <li><span aria-hidden="true">•</span><span>{t("سيطلب المتصفح إذنك باستخدام الميكروفون. يمكنك كتمه أو إنهاء الجلسة في أي لحظة.", "Your browser will ask for permission to use the microphone. You can mute it or end the session at any moment.")}</span></li>
            <li><span aria-hidden="true">•</span><span>{t("لا تذكر أسرارًا أو بيانات شخصية حساسة.", "Do not say secrets or sensitive personal data.")}</span></li>
            <li><span aria-hidden="true">•</span><span>{t("يمكنك سحب الموافقة على الإرسال الخارجي في أي وقت من الملف الشخصي.", "You can withdraw consent to external sending at any time from your profile.")}</span></li>
          </ul>
        </div>
        <div className="dialog-foot">
          <button className="btn btn-primary" onClick={() => answerConsent(true)}>{t("أوافق وأبدأ", "I agree, start")}</button>
          <button className="btn btn-secondary" onClick={() => answerConsent(false)}>{t("إلغاء", "Cancel")}</button>
        </div>
      </Dialog>
    </div>
  );
}
