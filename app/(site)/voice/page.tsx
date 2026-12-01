import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/Icon";
import { AppPage } from "@/components/site/Page";
import { VoiceLive } from "@/components/VoiceLive";
import { agentsFor } from "@/lib/catalog/agents";
import { requireUser } from "@/lib/guard";
import { makeT } from "@/lib/i18n";
import { getLang } from "@/lib/i18n-server";
import { isAdmin } from "@/lib/usage";
import { livePublic } from "@/lib/voice/live";
import { sttPublic } from "@/lib/transcribe";

export async function generateMetadata(): Promise<Metadata> {
  const t = makeT(await getLang());
  return { title: t("المحادثة الصوتية المباشرة", "Live voice conversation") };
}

export default async function VoicePage({ searchParams }: { searchParams: Promise<{ agent?: string }> }) {
  const raw = (await searchParams).agent;
  const agent = typeof raw === "string" ? raw.slice(0, 40) : undefined;
  const user = await requireUser(agent ? `/voice?agent=${encodeURIComponent(agent)}` : "/voice");
  const lang = await getLang();
  const t = makeT(lang);
  const cfg = livePublic();
  const admin = isAdmin(user.email);
  const agents = agentsFor(lang).map((a) => ({ id: a.id, name: a.name, icon: a.icon }));
  return (
    <AppPage
      eyebrow={t("المحادثة الصوتية المباشرة", "Live voice conversation")}
      title={t("تحدّث مع هسّارة", "Talk with HESSARA")}
      copy={t("حوار صوتي في الاتجاهين: تتكلم وتقاطع متى شئت، والمساعد يفوّض التحليل المفصل إلى وكلاء هسّارة في الخلفية دون أن يتوقف الحديث.",
        "A two-way voice conversation: speak and interrupt whenever you like, while the assistant delegates detailed analysis to HESSARA agents in the background without pausing the conversation.")}
    >
      {cfg ? (
        <VoiceLive cfg={cfg} agents={agents} initialAgent={agent} admin={admin} />
      ) : (
        <div className="stack" style={{ maxWidth: "40rem", marginInline: "auto" }}>
          <div className="notice notice-warn" role="status">
            <Icon name="info" size={16} />
            <span>
              {t("المحادثة الصوتية المباشرة غير مهيّأة على الخادم بعد، فلا يمكن بدء جلسة الآن.", "Live voice conversation is not configured on the server yet, so a session cannot start now.")}
              {admin && <> {t("للمشرف: يلزم متغير البيئة", "Admin: it needs the environment variable")} <code className="ltr">QWEN_LIVE_API_KEY</code>{t("، والتفاصيل في", "; details are in")} <code className="ltr">docs/VOICE-LIVE.md</code>.</>}
            </span>
          </div>
          <p className="t-small muted">
            {sttPublic()
              ? t("إلى أن تُهيّأ، يمكنك كتابة استشارتك أو إملاؤها بزر الميكروفون في حقل الاستشارة.", "Until it is configured, you can write your consultation or dictate it with the microphone button in the consultation field.")
              : t("إلى أن تُهيّأ، يمكنك كتابة استشارتك.", "Until it is configured, you can write your consultation.")}
          </p>
          <div className="btn-row"><Link className="btn" href="/consult/new">{t("ابدأ استشارة مكتوبة", "Start a written consultation")}</Link></div>
        </div>
      )}
    </AppPage>
  );
}
