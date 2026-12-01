// المحادثة الصوتية المباشرة: Qwen-Audio-3.1-Live من QwenCloud (الوثائق والمصادر في docs/VOICE-LIVE.md).
// الصوت يمرّ مباشرة بين المتصفح و QwenCloud عبر WebRTC؛ وهذه الوحدة تمسك اتصال التحكم بالمفتاح على الخادم:
// ترسل إعداد الجلسة مع عرض SDP، وتعيد الجواب، وتنقل النصوص المتزامنة، وتنفّذ المهام التي يفوّضها النموذج الصوتي
// (وضع client) بالتوازي، وتغلق الجلسة عند طلب المستخدم أو بلوغ المدة القصوى. لا يُحفظ صوت ولا نص هنا.
import { randomBytes } from "node:crypto";
import type { Lang } from "../i18n.ts";

const env = (k: string) => process.env[k]?.trim() || undefined;
const num = (k: string, d: number, min: number, max: number) => {
  const n = Number(env(k));
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.floor(n))) : d;
};

/** عنوان الدليل الرسمي (سنغافورة). صفحة النموذج تذكر عنوانًا آخر بمعرّف مساحة عمل؛ كلاهما يُضبط بالمتغير نفسه. */
export const DEFAULT_LIVE_URL = "wss://ap-southeast-1.maas.qwencloudapi.com/api-ws/v1/live?model=qwen-audio-3.1-live";
/** النموذج الذي يتكلم: المحادثة المزدوجة تشترطه بحسب الوثائق. */
export const DEFAULT_SESSION_MODEL = "qwen-audio-4.0-realtime-preview";
/** الصوت الافتراضي بحسب الوثائق. */
export const DEFAULT_VOICE = "yunshu";
export const VOICES = ["yunshu", "xiaoman", "wanfeng", "qingyou", "poxiao", "maiya", "wulong", "xuesong"] as const;
/** مدة الدالة على Vercel 300 ثانية؛ يبقى هامش لإعداد الجلسة وإغلاقها. */
export const HARD_MAX_SECONDS = 280;

export type LiveConfig = {
  url: string; key: string; sessionModel: string; voice: string;
  maxSeconds: number; userDaily: number; platformDaily: number;
};

/**
 * المحادثة المزدوجة (يستمع وهو يتكلم، ويُقاطَع) تشترط الوثائق لها نموذج 4.0 مع turn_detection.type = "duplex".
 * مع النموذج الآخر (qwen-audio-3.1-realtime-flash، والعربية موثقة له) لا يُطلب هذا النوع، ويبقى الافتراضي للخدمة.
 */
export const isDuplex = (sessionModel: string) => /^qwen-audio-4\.0-/.test(sessionModel);

/** الإعداد كاملًا أو null: دون المفتاح لا تظهر المحادثة الصوتية، ويبقى الإملاء الصوتي والكتابة. */
export function liveConfig(): LiveConfig | null {
  const key = env("QWEN_LIVE_API_KEY");
  if (!key) return null;
  const voice = env("QWEN_LIVE_VOICE") ?? DEFAULT_VOICE;
  return {
    url: env("QWEN_LIVE_URL") ?? DEFAULT_LIVE_URL,
    key,
    sessionModel: env("QWEN_LIVE_SESSION_MODEL") ?? DEFAULT_SESSION_MODEL,
    voice,
    maxSeconds: num("QWEN_LIVE_MAX_SECONDS", 180, 30, HARD_MAX_SECONDS),
    userDaily: num("QWEN_LIVE_USER_DAILY", 5, 1, 500),
    platformDaily: num("QWEN_LIVE_PLATFORM_DAILY", 40, 1, 10_000),
  };
}

/** ما يصل إلى المتصفح: اسم الخادم (يُذكر في نص الموافقة) وحدود الجلسة. لا مفتاح ولا عنوان كامل. */
export function livePublic(): { host: string; maxSeconds: number; userDaily: number; duplex: boolean } | null {
  const c = liveConfig();
  if (!c) return null;
  try {
    return { host: new URL(c.url).host, maxSeconds: c.maxSeconds, userDaily: c.userDaily, duplex: isDuplex(c.sessionModel) };
  } catch {
    return null;
  }
}

/** تعليمات النموذج الصوتي: الدور، واللغة، ومتى يفوّض المهمة إلى هسّارة. */
export function frontInstructions(agent: { name: string; scope: string } | undefined, lang: Lang): string {
  if (lang === "en")
    return [
      "You are the voice assistant of HESSARA, an academic platform for technical consultations with AI.",
      agent ? `Your role in this conversation: ${agent.name}, ${agent.scope}` : "Your role: a general technical consultant.",
      "Speak English by default. If the user speaks Arabic, reply in Arabic, and follow the user whenever they switch language.",
      "Keep spoken replies short and clear; they are heard, not read.",
      "When a request needs detailed technical analysis, a plan, a code or design review, or a comparison, delegate it to the application and keep talking with the user while it runs. Ask for any missing detail before delegating.",
      "When a task result arrives, summarise it aloud in a few sentences. Never invent task results, figures or sources.",
    ].join("\n");
  return [
    "أنت المساعد الصوتي لمنصة هسّارة، منصة أكاديمية للاستشارات التقنية بالذكاء الاصطناعي.",
    agent ? `دورك في هذه المحادثة: ${agent.name}، ${agent.scope}` : "دورك: مستشار تقني عام.",
    "تكلّم بالعربية الفصحى المبسّطة، وإن تكلّم المستخدم بالإنجليزية فأجب بالإنجليزية، واتبعه كلما بدّل اللغة.",
    "اجعل ردودك قصيرة وواضحة، فهي تُسمع ولا تُقرأ.",
    "حين يحتاج الطلب تحليلًا تقنيًا مفصلًا أو خطة أو مراجعة شفرة أو تصميم أو مقارنة، فوّضه إلى التطبيق واستمر في الحديث مع المستخدم أثناء تنفيذه. واسأل عن أي معلومة ناقصة قبل التفويض.",
    "حين تصل نتيجة المهمة لخّصها صوتيًا في جمل قليلة، ولا تخترع نتائج ولا أرقامًا ولا مصادر.",
  ].join("\n");
}

const eventId = () => `evt_${randomBytes(12).toString("hex")}`;

/** حدث session.update كما في الوثائق: محادثة مزدوجة (مع نموذجها)، وتفويض للتطبيق، ونقل WebRTC بعرض SDP من المتصفح. */
export function sessionUpdate(cfg: LiveConfig, sdp: string, instructions: string) {
  return {
    type: "session.update",
    event_id: eventId(),
    session: {
      model: cfg.sessionModel,
      modalities: ["text", "audio"],
      ...(isDuplex(cfg.sessionModel) ? { turn_detection: { type: "duplex" } } : {}),
      delegation: { type: "client" },
      instructions,
      voice: cfg.voice,
      transport: { type: "rtc", sdp },
    },
  };
}

/** ما يُرسل إلى المتصفح، سطر JSON لكل حدث. */
export type LiveOut =
  | { t: "answer"; sdp: string }
  | { t: "in" | "out"; id: string; delta: string; ms: number }
  | { t: "task"; id: string; status: "running" | "done" | "failed"; summary?: string; result?: string; model?: string; error?: string }
  | { t: "usage"; seconds: number; max: number }
  | { t: "limit"; seconds: number }
  | { t: "error"; message: string }
  | { t: "closed"; reason: string; seconds: number | null };

export type LiveTask = { id: string; summary: string; context: string; signal: AbortSignal };
export type LiveTaskResult = { spoken: string; result: string; model?: string };

/** الواجهة الدنيا من WebSocket التي نحتاجها؛ تسمح بتمرير بديل في الاختبار. */
type Socket = {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "close" | "error", fn: (e: { data?: unknown }) => void): void;
};
export type SocketCtor = new (url: string, init: { headers: Record<string, string> }) => Socket;

const MSG = {
  open: { ar: "تعذر الاتصال بخدمة الصوت المباشر. تحقق من المفتاح وعنوان الخدمة، أو أعد المحاولة بعد قليل.", en: "Could not connect to the live voice service. Check the key and the service URL, or try again shortly." },
  setup: { ar: "لم تؤكد خدمة الصوت إعداد الجلسة في الوقت المحدد.", en: "The voice service did not confirm the session settings in time." },
  noAnswer: { ar: "لم تُعِد خدمة الصوت جواب الاتصال المباشر (SDP).", en: "The voice service did not return the media connection answer (SDP)." },
  upstream: { ar: "أبلغت خدمة الصوت عن خطأ", en: "The voice service reported an error" },
  lost: { ar: "انقطع الاتصال بخدمة الصوت.", en: "The connection to the voice service was lost." },
};

/** نص سياق المهمة من حدث التفويض: الملخص ورسائل المحادثة إن وُجدت. */
export function taskContext(ev: { summary?: unknown; context?: { summary?: unknown; messages?: unknown } }): string {
  const lines: string[] = [];
  if (typeof ev.context?.summary === "string" && ev.context.summary.trim()) lines.push(ev.context.summary.trim());
  if (Array.isArray(ev.context?.messages))
    for (const m of ev.context.messages as { role?: unknown; content?: unknown }[])
      if (typeof m?.content === "string" && m.content.trim()) lines.push(`${m.role === "assistant" ? "assistant" : "user"}: ${m.content.trim()}`);
  return lines.join("\n").slice(-4000);
}

/**
 * يشغّل جلسة واحدة حتى نهايتها. لا يرمي: كل خطأ يصل إلى المتصفح حدثًا «error» ثم «closed».
 * signal: قطع المتصفح للطلب (إنهاء المستخدم الجلسة). runTask: تنفيذ مهمة مفوَّضة بوكلاء هسّارة ونماذجها.
 */
export async function runLiveSession(opts: {
  cfg: LiveConfig; sdp: string; instructions: string; lang: Lang; signal: AbortSignal;
  emit: (e: LiveOut) => void;
  runTask: (task: LiveTask) => Promise<LiveTaskResult>;
  WS?: SocketCtor;
}): Promise<void> {
  const { cfg, lang, emit } = opts;
  const tx = (m: { ar: string; en: string }) => m[lang];
  // WebSocket المدمج في Node (undici) يقبل ترويسات في وسيط غير قياسي، وبه تُرسل ترويسة المصادقة.
  const Ctor = opts.WS ?? (globalThis.WebSocket as unknown as SocketCtor);
  const tasks = new Map<string, AbortController>();
  let finished = false, closing = false, errored = false, configured = false;
  let lastSeconds: number | null = null, closeReason = "close_requested";
  // رسالة خطأ واحدة تكفي: ما يتبع الخطأ الأول (انقطاع بعد رفض الإعداد مثلًا) لا يضيف للمستخدم شيئًا.
  const fail = (message: string) => { if (!errored) { errored = true; emit({ t: "error", message }); } };

  await new Promise<void>((resolve) => {
    let ws: Socket;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const finish = (reason: string) => {
      if (finished) return;
      finished = true;
      for (const t of timers) clearTimeout(t);
      for (const c of tasks.values()) c.abort();
      emit({ t: "closed", reason, seconds: lastSeconds });
      try { ws?.close(); } catch { /* أُغلق */ }
      resolve();
    };
    const send = (type: string, payload: Record<string, unknown> = {}) => {
      if (ws?.readyState === 1) ws.send(JSON.stringify({ type, event_id: eventId(), ...payload }));
    };
    const requestClose = (reason: string) => {
      if (closing || finished) return;
      closing = true;
      closeReason = reason;
      send("session.close");
      // إن لم يصل session.closed خلال ثانيتين يُغلق الاتصال من جهتنا.
      timers.push(setTimeout(() => finish(reason), 2000));
    };
    // انقطاع الاتصال: متوقع إن طلبنا الإغلاق، وإلا فهو خطأ يُبلَّغ به المستخدم.
    const dropped = () => {
      if (finished) return;
      if (closing) return finish(closeReason);
      fail(tx(configured ? MSG.lost : MSG.open));
      finish("connection_lost");
    };

    try {
      ws = new Ctor(opts.cfg.url, { headers: { Authorization: `Bearer ${cfg.key}`, "X-Session-Id": `sess_${randomBytes(16).toString("hex")}` } });
    } catch {
      fail(tx(MSG.open));
      finish("connection_lost");
      return;
    }

    timers.push(setTimeout(() => { if (!configured) { fail(tx(MSG.setup)); finish("connection_lost"); } }, 20_000));
    if (opts.signal.aborted) { finish("close_requested"); return; }
    opts.signal.addEventListener("abort", () => requestClose("close_requested"), { once: true });

    // إن أنهى المستخدم الجلسة قبل فتح الاتصال لا تُعدّ جلسة (فلا تبدأ المدة المحسوبة)، ويُغلق الاتصال.
    ws.addEventListener("open", () => {
      if (closing || finished) return finish(closeReason);
      send("session.update", { session: sessionUpdate(cfg, opts.sdp, opts.instructions).session });
    });
    // في WebSocket خطأ الاتصال نهائي دائمًا. وWebSocket المدمج في Node 22 لا يطلق «close» بعد رفض الاتصال،
    // فيُعامل «error» نهايةً كما يُعامل «close».
    ws.addEventListener("error", dropped);
    ws.addEventListener("close", dropped);
    ws.addEventListener("message", (e) => {
      let ev: Record<string, unknown>;
      try { ev = JSON.parse(String(e.data)); } catch { return; }
      const type = String(ev.type ?? "");
      if (type === "session.updated") {
        const sdp = (ev.session as { transport?: { sdp?: unknown } } | undefined)?.transport?.sdp;
        if (configured) return;
        configured = true;
        if (typeof sdp !== "string" || !sdp) { fail(tx(MSG.noAnswer)); requestClose("connection_lost"); return; }
        emit({ t: "answer", sdp });
        // المدة القصوى للجلسة تُحسب من لحظة الإعداد؛ تُغلق الجلسة عندها ولو لم يصل تقرير الاستهلاك.
        timers.push(setTimeout(() => { if (!closing) { emit({ t: "limit", seconds: lastSeconds ?? cfg.maxSeconds }); requestClose("expired"); } }, cfg.maxSeconds * 1000));
      } else if (type === "session.input_transcript.delta" || type === "session.output_transcript.delta") {
        if (typeof ev.delta === "string" && ev.delta)
          emit({ t: type === "session.input_transcript.delta" ? "in" : "out", id: String(ev.event_id ?? ""), delta: ev.delta, ms: Number(ev.start_ms) || 0 });
      } else if (type === "session.usage.updated") {
        const s = Number((ev.usage as { seconds?: unknown } | undefined)?.seconds);
        if (Number.isFinite(s)) {
          lastSeconds = s;
          emit({ t: "usage", seconds: s, max: cfg.maxSeconds });
          if (s >= cfg.maxSeconds && !closing && !finished) { emit({ t: "limit", seconds: s }); requestClose("expired"); }
        }
      } else if (type === "session.delegation.created") {
        const id = String(ev.delegation_id ?? "");
        if (!id || tasks.has(id)) return; // قد يصل الحدث مرتين؛ المهمة تُنفَّذ مرة واحدة
        const summary = typeof ev.summary === "string" ? ev.summary : "";
        const ctl = new AbortController();
        tasks.set(id, ctl);
        emit({ t: "task", id, status: "running", summary });
        send("session.thinking.append", { delegation_id: id, content: lang === "ar" ? "يعمل وكيل هسّارة على المهمة." : "A HESSARA agent is working on the task." });
        // المهمة تعمل بالتوازي: تبقى المحادثة مستمرة، والنتيجة تُرسل حين تصل.
        opts.runTask({ id, summary, context: taskContext(ev as never), signal: ctl.signal })
          .then((r) => {
            if (finished) return;
            send("session.commentary.append", { delegation_id: id, content: r.spoken });
            emit({ t: "task", id, status: "done", result: r.result, model: r.model });
          })
          .catch((err: unknown) => {
            if (finished) return;
            const message = err instanceof Error && err.message ? err.message : lang === "ar" ? "تعذر إكمال المهمة." : "The task could not be completed.";
            send("session.commentary.append", { delegation_id: id, content: lang === "ar" ? `تعذر إكمال المهمة: ${message}` : `The task could not be completed: ${message}` });
            emit({ t: "task", id, status: "failed", error: message });
          });
      } else if (type === "error") {
        const err = ev.error as { code?: unknown; message?: unknown } | undefined;
        console.error("[voice-live]", String(err?.code ?? ""), String(err?.message ?? "").slice(0, 300));
        const message = `${tx(MSG.upstream)}${err?.code ? ` (${String(err.code)})` : ""}.`;
        // قبل الإعداد الخطأ يمنع الجلسة فيُغلقها؛ وبعده (حدث مرفوض مثلًا) تستمر الجلسة ويُعرض الخطأ للعلم.
        if (!configured) { fail(message); requestClose("connection_lost"); }
        else emit({ t: "error", message });
      } else if (type === "session.closed") {
        const s = Number(((ev.session as { usage?: { seconds?: unknown } } | undefined)?.usage ?? (ev.usage as { seconds?: unknown } | undefined))?.seconds);
        if (Number.isFinite(s)) lastSeconds = s;
        finish(typeof ev.reason === "string" ? ev.reason : closeReason);
      }
    });
  });
}
