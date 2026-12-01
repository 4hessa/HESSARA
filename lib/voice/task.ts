// تنفيذ مهمة فوّضها النموذج الصوتي (وضع client): وكيل هسّارة الذي اختاره المستخدم، بنموذج لغوي حقيقي،
// وتعليمات الوكيل نفسها في الاستشارة المكتوبة. تُحسب المهمة من الحد اليومي لاستدعاءات النماذج.
import { systemPrompt } from "../consult.ts";
import type { Lang } from "../i18n.ts";
import { firstLlm, resolveModel, syncChecks } from "../providers/index.ts";
import { ProviderError } from "../providers/types.ts";
import { countUse, quotaExhausted, quotaFor, quotaMessage } from "../usage.ts";
import type { LiveTask, LiveTaskResult } from "./live.ts";

/** مهلة المهمة: النموذج الصوتي يواصل الحديث أثناءها، لكن لا ينتظر المستخدم بلا نهاية. */
export const TASK_TIMEOUT_MS = 60_000;
/** ما يُرسل ليُنطق: النتيجة كاملة تُعرض في لوحة المهام، والمنطوق مختصر منها. */
const SPOKEN_MAX = 1200;

const VOICE_NOTE = {
  ar: "\n\nهذه مهمة فوّضها المساعد الصوتي في محادثة مباشرة. ابدأ بخلاصة في جملتين أو ثلاث تصلح لأن تُقرأ بصوت، ثم التفاصيل الضرورية فقط، بلا جداول.",
  en: "\n\nThis task was delegated by the voice assistant during a live conversation. Start with a two- or three-sentence summary that works when read aloud, then only the necessary details, without tables.",
};

export async function runVoiceTask(opts: {
  user: { id: string; email: string; pref_model: string | null };
  agentId: string | null; modelId: string | null; lang: Lang;
}, task: LiveTask): Promise<LiveTaskResult> {
  const { lang } = opts;
  const quota = await quotaFor(opts.user);
  if (quotaExhausted(quota)) throw new Error(quotaMessage(quota, lang));
  await syncChecks();
  const chosen = opts.modelId ? resolveModel(opts.modelId) : null;
  const model = chosen && chosen.def.adapter !== "demo" ? chosen : firstLlm(opts.user.pref_model);
  if (!model) throw new Error(lang === "ar" ? "لا يوجد الآن نموذج لغوي حقيقي متاح لتنفيذ المهمة." : "No real language model is available to run the task right now.");

  const prompt = lang === "ar"
    ? `المهمة: ${task.summary || "(بلا ملخص)"}${task.context ? `\n\nسياق المحادثة الصوتية:\n${task.context}` : ""}`
    : `Task: ${task.summary || "(no summary)"}${task.context ? `\n\nVoice conversation context:\n${task.context}` : ""}`;
  let text = "";
  try {
    for await (const chunk of model.adapter.stream({
      model: model.apiModel,
      system: systemPrompt(opts.agentId, lang) + VOICE_NOTE[lang],
      messages: [{ role: "user", content: prompt }],
      signal: AbortSignal.any([task.signal, AbortSignal.timeout(TASK_TIMEOUT_MS)]),
    })) text += chunk;
  } catch (e) {
    if (e instanceof ProviderError) throw new Error(e.text(lang));
    if (task.signal.aborted) throw new Error(lang === "ar" ? "انتهت الجلسة قبل اكتمال المهمة." : "The session ended before the task finished.");
    throw new Error(lang === "ar" ? "لم تكتمل المهمة في الوقت المحدد." : "The task did not finish in time.");
  }
  text = text.trim();
  if (!text) throw new Error(lang === "ar" ? "أعاد النموذج ردًا فارغًا." : "The model returned an empty reply.");
  await countUse(opts.user.id).catch(() => {});
  const spoken = text.length > SPOKEN_MAX ? `${text.slice(0, SPOKEN_MAX)}…` : text;
  return { spoken, result: text, model: model.def.name };
}
