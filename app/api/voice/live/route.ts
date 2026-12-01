// بدء جلسة صوتية مباشرة (Qwen-Audio-3.1-Live). يرسل المتصفح عرض WebRTC، ويفتح الخادم اتصال التحكم بالمفتاح،
// ثم يبث الأحداث إلى المتصفح أسطر JSON حتى تنتهي الجلسة. قطع المتصفح للطلب ينهي الجلسة. لا يُحفظ صوت ولا نص.
import { agentById } from "@/lib/catalog/agents";
import { authed, fail, rateLimit, readJson } from "@/lib/http";
import { langOf, makeT } from "@/lib/i18n";
import { allow } from "@/lib/limits";
import { resolveModel } from "@/lib/providers";
import { frontInstructions, liveConfig, runLiveSession } from "@/lib/voice/live";
import { runVoiceTask } from "@/lib/voice/task";

export const maxDuration = 300;
const DAY = 86_400_000;
const MAX_SDP = 30_000;
// جلسة واحدة مفتوحة لكل مستخدم في النسخة الواحدة من الخادم (حد إضافي فوق الحدود اليومية المشتركة).
const active = new Set<string>();

export const POST = authed(async (req, user) => {
  const lang = langOf(req);
  const t = makeT(lang);
  const cfg = liveConfig();
  if (!cfg) return fail(404, t("المحادثة الصوتية المباشرة غير مهيّأة على الخادم.", "Live voice conversation is not configured on the server."));
  if (!user.external_consent)
    return Response.json({ error: t("يلزم موافقتك على إرسال صوتك إلى خدمة خارجية.", "Your consent is needed to send your voice to an external service."), code: "consent" }, { status: 412 });

  const b = await readJson(req);
  const sdp = typeof b?.sdp === "string" ? b.sdp : "";
  if (!sdp.startsWith("v=0") || sdp.length > MAX_SDP) return fail(400, t("عرض الاتصال المباشر غير صالح.", "The media connection offer is not valid."));
  const agent = typeof b?.agentId === "string" && b.agentId ? agentById(b.agentId, lang) : undefined;
  if (b?.agentId && !agent) return fail(400, t("وكيل غير معروف.", "Unknown agent."));
  const modelId = typeof b?.modelId === "string" && b.modelId ? b.modelId : null;
  if (modelId) {
    const m = resolveModel(modelId);
    if (!m || m.def.adapter === "demo") return fail(400, t("اختر نموذجًا لغويًا حقيقيًا للمهام.", "Choose a real language model for tasks."));
  }
  if (active.has(user.id)) return fail(409, t("لديك جلسة صوتية مفتوحة. أنهِها قبل بدء أخرى.", "You already have an open voice session. End it before starting another."));

  // الحدود تُحسب بعد التحقق، فلا يستهلكها طلب مرفوض: ثلاث جلسات في الدقيقة، ثم الحدان اليوميان.
  if (!rateLimit(`voice-live:${user.id}`, 3, 60_000)) return fail(429, t("محاولات كثيرة خلال دقيقة. انتظر قليلًا.", "Too many attempts in a minute. Wait a little."));
  if (!(await allow(`voice-live-day:${user.id}`, cfg.userDaily, DAY)))
    return fail(429, t(`بلغت حد الجلسات الصوتية لليوم (${cfg.userDaily}). يمكنك الكتابة أو الإملاء الصوتي.`, `You have reached today's live voice limit (${cfg.userDaily} sessions). You can type or dictate instead.`));
  if (!(await allow("voice-live-day:all", cfg.platformDaily, DAY)))
    return fail(429, t("بلغت الجلسات الصوتية حدها اليومي على المنصة. يمكنك الكتابة أو الإملاء الصوتي.", "Live voice has reached the platform's daily limit. You can type or dictate instead."));

  active.add(user.id);
  const enc = new TextEncoder();
  // تنتهي الجلسة بأي من الطريقين: قطع المتصفح للطلب، أو إلغاء قراءة البث (مغادرة الصفحة أو انقطاع الشبكة).
  const gone = new AbortController();
  req.signal.addEventListener("abort", () => gone.abort(), { once: true });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const emit = (o: unknown) => {
        if (!open) return;
        try { controller.enqueue(enc.encode(JSON.stringify(o) + "\n")); } catch { open = false; gone.abort(); }
      };
      try {
        await runLiveSession({
          cfg, sdp, lang, emit,
          instructions: frontInstructions(agent, lang),
          signal: gone.signal,
          runTask: (task) => runVoiceTask({ user, agentId: agent?.id ?? null, modelId, lang }, task),
        });
      } finally {
        active.delete(user.id);
        open = false;
        try { controller.close(); } catch { /* أُغلق مسبقًا */ }
      }
    },
    cancel() { gone.abort(); },
  });
  return new Response(stream, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" },
  });
});
