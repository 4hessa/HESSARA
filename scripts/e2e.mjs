// اختبار شامل للمسار الرئيسي + الاستجابة + الإتاحة (axe) + فحوص أمان أساسية.
// التشغيل: npm run build && npm run e2e   (يشغّل خادمًا مؤقتًا بقاعدة بيانات مؤقتة)
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium, firefox, webkit } = require("playwright");
const { INSIGHTS } = await import("../content/insights.ts");
// E2E_BROWSER=webkit|firefox يشغّل الاختبار نفسه على محرك Safari أو Firefox (الافتراضي Chromium).
const ENGINE = process.env.E2E_BROWSER || "chromium";
const ENGINES = { chromium, firefox, webkit };
if (!ENGINES[ENGINE]) throw new Error(`E2E_BROWSER غير معروف: ${ENGINE}`);

const PORT = 4317;
const BASE = `http://localhost:${PORT}`;
const OUT = path.resolve("test-output", ENGINE === "chromium" ? "" : ENGINE);
fs.mkdirSync(OUT, { recursive: true });
const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hessara-")), "e2e.db");
// E2E_DB=pglite يشغّل الاختبار نفسه على مسار Postgres (محرك PGlite داخل العملية).
const dbEnv = process.env.E2E_DB === "pglite" ? { HESSARA_PGLITE: "1" } : { HESSARA_DB_PATH: dbPath };
const axeSource = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const results = [];
// رسائل في وحدة تحكم المتصفح لا تدل على خلل في الموقع:
// - 401/404/412: طلبات يتعمّد الاختبار أن تُرفض.
// - Safari لا يعرف المفتاح interactive-widget في وسم viewport فيتجاهله (المفتاح يفيد Chrome على أندرويد).
// - طلبات بيانات الصفحات (?_rsc=) التي تُلغى حين ينتقل الاختبار سريعًا إلى صفحة أخرى: Safari يسمّي الإلغاء
//   «access control checks»، و Firefox يجعل Next.js يعلن أنه سينتقل انتقالًا عاديًا بدلها.
// - Firefox: «Error in input stream» بلا مكدّس حين يقطع الانتقالُ قراءةَ بيانات صفحة (يظهر نادرًا ويتوقف على التوقيت).
const benign = (e) => /401|404|412|Failed to load resource|Viewport argument key "interactive-widget"|[?&]_rsc=\S+ due to access control checks|Failed to fetch RSC payload for \S+ Falling back to browser navigation|^TypeError: Error in input stream \[[^\]]*\] TypeError: Error in input stream <? *$/.test(e);
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`); };

// خدمة محاكية لتحويل الكلام إلى نص (واجهة audio/transcriptions): تسجّل ما وصلها وتعيد نصًّا ثابتًا.
const sttHits = [];
const sttServer = http.createServer((req, res) => {
  const parts = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    const body = Buffer.concat(parts).toString("latin1");
    const field = (name) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(body)?.[1];
    sttHits.push({ url: req.url, auth: req.headers.authorization, model: field("model"), language: field("language"), file: /name="file"; filename="([^"]+)"/.exec(body)?.[1] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text: "سؤال من التسجيل الصوتي" }));
  });
});
await new Promise((r) => sttServer.listen(0, "127.0.0.1", r));
const STT_URL = `http://127.0.0.1:${sttServer.address().port}/v1`;

const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(PORT)], {
  env: { ...process.env, ...dbEnv, HESSARA_INSECURE_COOKIE: "1", HESSARA_DEMO_DELAY_MS: ENGINE === "chromium" ? "15" : "45", HESSARA_ADMIN_EMAILS: "sara@example.com",
    WHISPER_API_KEY: "stt-key", WHISPER_BASE_URL: STT_URL, WHISPER_MODEL: "whisper-test", NODE_OPTIONS: "--disable-warning=ExperimentalWarning" },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
const waitUp = async () => { for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + "/api/models")).ok) return; } catch {} await new Promise((r) => setTimeout(r, 500)); } throw new Error("server did not start\n" + serverLog); };

async function axe(page, label) {
  await page.addScriptTag({ content: axeSource });
  // التباين يُقاس على الصفحة بعد استقرارها: تُنتظر الحركات المنتهية (كظهور تنبيه عائم) قبل الفحص، بحد ثانيتين.
  // دونه قد يقيس الفحص تنبيهًا في منتصف ظهوره فيراه أقل تباينًا مما هو عليه (حدث مرة على WebKit).
  await page.evaluate(() => Promise.race([
    Promise.all(document.getAnimations().filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime)).map((a) => a.finished.catch(() => {}))),
    new Promise((r) => setTimeout(r, 2000)),
  ]));
  const r = await page.evaluate(async () => await window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] } }));
  const v = r.violations.map((x) => `${x.id}(${x.nodes.length}): ${x.nodes[0].target.join(" ")}`);
  check(`axe ${label}`, v.length === 0, v.join(" | "));
}
const noOverflow = async (page, label) => {
  const o = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(`لا تمرير أفقي: ${label}`, o <= 0, o > 0 ? `+${o}px` : "");
};
const shot = (page, name, full = false) => page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: full });

let browser;
try {
  await waitUp();
  browser = await ENGINES[ENGINE].launch();
  console.log(`المحرك: ${ENGINE}`);
  {
    // في Firefox و WebKit قد يقطع تحديثُ الصفحة لنفسها (router.refresh) انتقالًا يطلبه الاختبار؛ يُعاد مرة واحدة.
    const probe = await browser.newPage();
    const proto = Object.getPrototypeOf(probe);
    const goto = proto.goto;
    proto.goto = async function (url, opts) {
      try { return await goto.call(this, url, opts); }
      catch (e) { if (/NS_BINDING_ABORTED|interrupted by another navigation|frame was detached/i.test(String(e?.message))) return goto.call(this, url, opts); throw e; }
    };
    await probe.close();
  }
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 }, locale: "ar", colorScheme: "light" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`${e.name}: ${e.message} [${new URL(page.url()).pathname}] ${(e.stack ?? "").split("\n").slice(0, 4).join(" < ")}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${m.text()} [${new URL(page.url()).pathname}]`); });

  // ── ١. الزائر: الصفحة الرئيسية بتصميم الموقع المرجعي ──
  await page.goto(BASE + "/");
  check("الصفحة الرئيسية تعرض العنوان الرئيسي", await page.getByRole("heading", { level: 1 }).innerText().then((t) => t.includes("ذكاءٌ يُرشِد")));
  check("الواجهة العربية من اليمين", await page.evaluate(() => document.documentElement.dir === "rtl" && document.documentElement.lang === "ar"));
  check("رسمة الرأس محمّلة", await page.locator(".art img").evaluate((img) => img.complete && img.naturalWidth > 0));
  check("تنبيه حالة النماذج يظهر في الرئيسية ما دام لا يعمل نموذج حقيقي", (await page.getByTestId("model-notice").innerText()).includes("لا يوجد الآن نموذج ذكاء اصطناعي حقيقي مؤكَّد العمل"));
  {
    const x = page.locator("footer").getByRole("link", { name: /@4hessa على منصة X/ });
    const [href, target, rel] = await Promise.all([x.getAttribute("href"), x.getAttribute("target"), x.getAttribute("rel")]);
    const box = await x.boundingBox();
    check("أيقونة X في التذييل تقود إلى الحساب في تبويب جديد", href === "https://x.com/4hessa" && target === "_blank" && /noopener/.test(rel ?? "") && box.width >= 24 && box.height >= 24, `${href} ${target} ${rel} ${box?.width}x${box?.height}`);
    // البريد خلف أيقونة: لا عنوان نصًّا ولا رابط mailto في الصفحة (تركيب العنوان عند الضغط يختبره tests/content.test.mjs).
    const mail = page.locator("footer").getByRole("button", { name: /راسلنا بالبريد الإلكتروني/ });
    const mbox = await mail.boundingBox();
    const html = await page.content();
    check("أيقونة البريد في التذييل لا تكشف العنوان في الصفحة", mbox.width >= 24 && mbox.height >= 24 && !/[\w.+-]+@[\w-]+\.[\w.]+/.test(await page.locator("body").innerText()) && !html.includes("mailto:"), `${mbox?.width}x${mbox?.height}`);
  }
  await shot(page, "01-landing-light-desktop", true);
  await axe(page, "الصفحة الرئيسية (فاتح)");
  await noOverflow(page, "الرئيسية/حاسب");

  // الصفحات التعريفية والمقالات بالعربية
  for (const [p, n] of [["/agents", "agents-visitor"], ["/models", "models"], ["/insights", "insights"], ["/insights/multi-agent-deliberation", "insight-article"], ["/resources", "resources"], ["/resources/security", "resource-doc"], ["/resources/how-hessara-is-built", "how-built"], ["/resources/arabic-ai-sources", "arabic-sources"], ["/about", "about"], ["/contact", "contact"], ["/privacy", "privacy"], ["/terms", "terms"], ["/help", "help"]]) {
    const r = await page.goto(BASE + p);
    check(`صفحة ${n} تعمل (200)`, r?.status() === 200);
    await noOverflow(page, `${n}/حاسب`);
    if (["agents-visitor", "insight-article", "resources", "how-built", "privacy"].includes(n)) await axe(page, `${n} (عربي)`);
    if (n === "agents-visitor") await shot(page, "01b-agents-visitor-ar", true);
    if (n === "insights") {
      // الأنواع المعروضة هي المنشورة فعلًا: «تقارير ميدانية» لا تظهر قبل أول تقرير، ولا زر تصفّح بالنوع.
      const field = INSIGHTS.some((e) => e.format === "field");
      check("رؤى: لا زر «تصفّح حسب النوع»، ولا وعد بنوع لم يُنشر فيه شيء",
        (await page.getByText("تصفّح حسب النوع").count()) === 0 && ((await page.getByText("تقارير ميدانية").count()) > 0) === field);
    }
  }
  // الصفحات المحذوفة أو المدموجة تحوّل تحويلًا دائمًا، فلا ينتهي رابط قديم بصفحة غير موجودة.
  for (const [old, to] of [["/careers", "/about"], ["/programs", "/about"], ["/platform", "/"], ["/consulting", "/agents"]]) {
    const r = await fetch(BASE + old, { redirect: "manual" });
    check(`الصفحة المحذوفة ${old} تحوّل دائمًا إلى ${to}`, r.status === 308 && r.headers.get("location") === to, `${r.status} ${r.headers.get("location")}`);
  }
  check("التذييل والقائمة بلا روابط إلى الصفحات المحذوفة", (await page.locator('footer a[href="/careers"], footer a[href="/programs"], a[href="/platform"], a[href="/consulting"]').count()) === 0);
  const nf = await page.goto(BASE + "/no-such-page");
  check("صفحة غير موجودة تعرض 404 بتصميم الموقع", nf?.status() === 404 && (await page.locator("h1").innerText()).includes("لا يقود"));

  // معاينة حية (المحرك التجريبي والمراجع القاعدي دون حساب) في الصفحة الرئيسية
  await page.goto(BASE + "/");
  await page.getByRole("button", { name: "أرسل السؤال" }).click();
  await page.getByRole("button", { name: /شغّل مراجعة/ }).click({ timeout: 20000 });
  await page.getByText("المراجع القاعدي").first().waitFor();
  check("المعاينة الحية: رد ثم مراجعة", true);

  // ── ٢. الزائر يبدأ استشارة فيُطلب منه إنشاء حساب ثم يعود إلى المسار ──
  const Q = "لدي تطبيق يعتمد على نموذج لغوي، لكن استجابته بطيئة. أريد معرفة السبب وتحسين الأداء.";
  // صفحة الدخول نفسها: الإتاحة وتحقق الحقول
  await page.goto(BASE + "/login");
  await axe(page, "تسجيل الدخول");
  await page.getByRole("button", { name: "سجّل الدخول" }).click();
  check("تحقق الحقول يعرض رسائل واضحة", await page.locator(".field-error").count() >= 2);
  // من يضغط «ابدأ استشارة» دون حساب زائر جديد في الغالب: يرى إنشاء الحساب، لا «مرحبًا بعودتك»
  await page.goto(BASE + "/");
  await page.locator(".cta").getByRole("link", { name: "ابدأ استشارة" }).click();
  await page.waitForURL(/\/login\?mode=signup&next=/);
  check("«ابدأ استشارة» يفتح للزائر إنشاء الحساب", await page.getByRole("heading", { name: "أنشئ حسابك في هسّارة" }).isVisible());
  check("لا تنبيه بنص محفوظ لزائر لم يكتب شيئًا", (await page.getByText("نص استشارتك محفوظ مؤقتًا").count()) === 0);
  await page.evaluate(() => sessionStorage.setItem("hs_draft", JSON.stringify({ text: "سؤال كتبه الزائر قبل الدخول" })));
  await page.reload();
  check("تنبيه النص المحفوظ يظهر حين يوجد نص فعلًا", await page.getByText("نص استشارتك محفوظ مؤقتًا").waitFor({ timeout: 5000 }).then(() => true, () => false));
  await page.evaluate(() => sessionStorage.removeItem("hs_draft"));
  await page.reload();
  await shot(page, "02-login-light-desktop");
  await axe(page, "إنشاء الحساب");
  await page.locator("#name").fill("أحمد");
  await page.locator("#email").fill("ahmad@example.com");
  await page.locator("#password").fill("correct-horse-9");
  await page.locator("input[name=accept]").check();
  await shot(page, "03-signup-light-desktop");
  await page.getByRole("button", { name: "أنشئ الحساب" }).click();
  await page.waitForURL(/\/consult\/new/);
  check("بعد إنشاء الحساب يعود المستخدم إلى بدء الاستشارة", true);
  await page.locator("#quick-consult").fill(Q);

  // ── ٣. الاستشارة ──
  await page.locator("form.composer").getByRole("button", { name: "أرسل" }).click();
  await page.waitForURL(/\/consult\/[\w-]{8,}$/);
  const consultUrl = page.url();
  await page.getByRole("button", { name: "أعد التوليد" }).waitFor({ timeout: 30000 });
  check("وصلت إجابة مكتملة", await page.getByText("تحليل الأسباب المحتملة").isVisible());
  check("هوية النموذج ظاهرة على الإجابة", await page.locator(".msg-meta").first().innerText().then((t) => t.includes("المحرك التجريبي")));
  check("لا تنبيه لحالة النماذج داخل استشارة بالمحرك التجريبي", (await page.getByTestId("model-notice").count()) === 0);
  await shot(page, "04-consult-light-desktop");

  // ── ٤. المراجعة النقدية ──
  await page.getByRole("button", { name: "مراجعة نقدية" }).first().click();
  await page.getByRole("button", { name: "محلل المخاطر" }).click();
  await page.getByRole("button", { name: "شغّل المراجعة" }).click();
  await page.locator(".finding").first().waitFor();
  check("المراجعة أنتجت ملاحظات وفق معايير معلنة", (await page.locator(".finding").count()) > 0);
  await shot(page, "05-consult-review-light-desktop");
  await axe(page, "مساحة الاستشارة + لوحة المراجعة");

  // ── ٥. حفظ + نموذج مفضل ──
  // سباق يُعاد عمدًا في كل تشغيل: تحديث الصفحة الذي يطلبه الحفظ يُقرأ على الخادم قبل اختيار النموذج المفضل،
  // ويُحجز ردّه حتى يُحفظ الاختيار. لقطة الحساب الأقدم هذه لا يجوز أن تمحو النموذج المفضل من الشاشة.
  const isRefresh = (url) => url.searchParams.has("_rsc");
  const prefetch = (req) => !!req.headers()["next-router-prefetch"];
  let release, rendered;
  const held = new Promise((r) => { release = r; });
  const wasRendered = new Promise((r) => { rendered = r; });
  const hold = async (route) => {
    if (prefetch(route.request())) return route.continue();
    const res = await route.fetch();
    rendered();
    await held;
    await route.fulfill({ response: res });
  };
  await page.route(isRefresh, hold);
  await page.getByRole("button", { name: "حفظ الاستشارة" }).click();
  await page.getByRole("button", { name: "إزالة من المحفوظات" }).waitFor();
  await Promise.race([wasRendered, new Promise((_, no) => setTimeout(() => no(new Error("لم يُطلب تحديث الصفحة بعد الحفظ")), 15000))]);
  await page.getByRole("button", { name: "اجعله نموذجي المفضل" }).click();
  await page.locator(".account__model").waitFor();
  const delivered = page.waitForResponse((r) => isRefresh(new URL(r.url())) && !prefetch(r.request()));
  release();
  await delivered;
  await page.unroute(isRefresh, hold);
  await page.waitForTimeout(1000);
  check("النموذج المفضل يظهر بجانب اسم المستخدم ويبقى بعد وصول لقطة أقدم من الخادم", await page.locator(".account__btn").innerText().then((t) => t.includes("أحمد") && t.includes("المحرك التجريبي")));

  // إيقاف التوليد + إعادة التوليد
  await page.locator("#ws-input").fill("خطة مشروع تخرج من ثمانية أسابيع: ما المراحل والمتطلبات والمخاطر وكيف أقسّم العمل على الفريق خلال المدة المحددة مع معايير قبول واضحة لكل مرحلة؟ " .repeat(2));
  await page.keyboard.press("Enter");
  if (ENGINE !== "chromium") {
    await page.getByRole("button", { name: "أوقف التوليد" }).waitFor();
    const box = () => page.evaluate(() => { const r = document.querySelector(".ws-compose")?.getBoundingClientRect(); const se = document.scrollingElement; return { top: Math.round(r?.top ?? -1), scroll: se.scrollHeight - innerHeight }; });
    const a = await box(); await page.waitForTimeout(250); const b = await box();
    console.log(`تشخيص ${ENGINE}: موضع حقل الكتابة أثناء البث ${a.top} ثم ${b.top}، وزيادة طول الصفحة عن الشاشة ${a.scroll} ثم ${b.scroll}`);
  }
  await page.getByRole("button", { name: "أوقف التوليد" }).click();
  await page.locator(".composer button[type=submit]").waitFor();
  check("إيقاف التوليد يعيد زر الإرسال", true);
  await page.waitForTimeout(300);
  check("إيقاف التوليد لا يعرض رسالة خطأ", (await page.locator(".ws-thread .notice-danger").count()) === 0);

  // ── ٦. العودة: اللوحة ──
  await page.goto(BASE + "/home");
  const home = await page.locator("main").innerText();
  check("اللوحة: تحية بالاسم + النموذج المفضل", home.includes("مرحبًا أحمد") && home.includes("نموذجك المفضل"));
  check("اللوحة: الاستشارة السابقة والمحفوظة موجودتان", (await page.locator("a.ws-item").count()) >= 2);
  check("اللوحة: تنبيه حالة النماذج ظاهر", await page.getByTestId("model-notice").isVisible());
  await shot(page, "06-home-light-desktop", true);
  await axe(page, "اللوحة");
  await page.goto(consultUrl);
  check("إعادة فتح الاستشارة المحفوظة", await page.getByText("تحليل الأسباب المحتملة").isVisible());

  // ── ٦ب. سبب التقييم، تقرير الطباعة، رابط المشاركة ──
  await page.getByRole("button", { name: "إجابة غير مفيدة" }).first().click();
  await page.getByRole("group", { name: "ما المشكلة في الإجابة؟" }).getByRole("button", { name: "ناقصة" }).click();
  await page.getByText("شكرًا، سُجّل السبب.").waitFor();
  check("تقييم «غير مفيدة» مع سبب من القائمة", true);
  await page.goto(consultUrl + "/report");
  const report = await page.locator(".report").innerText();
  check("تقرير الاستشارة: السؤال والإجابة واسم النموذج والمراجعة", report.includes("تحليل الأسباب المحتملة") && report.includes("المحرك التجريبي") && report.includes("محلل المخاطر"));
  await axe(page, "تقرير الاستشارة");
  await page.goto(consultUrl);
  await page.getByRole("button", { name: "مشاركة الاستشارة برابط" }).click();
  await page.getByRole("button", { name: "أنشئ رابط المشاركة" }).click();
  await page.locator("#share-url").waitFor();
  const shareUrl = await page.locator("#share-url").inputValue();
  check("إنشاء رابط مشاركة", /\/s\/[A-Za-z0-9_-]{20,}$/.test(shareUrl), shareUrl.replace(BASE, ""));
  const anonCtx = await browser.newContext({ locale: "ar" });
  const ap = await anonCtx.newPage();
  const sharedResp = await ap.goto(shareUrl);
  // يُستبعد تذييل الموقع: فيه اسم صاحب المنصة عمدًا (ومنه «أحمد»)، والفحص هنا عن هوية صاحب الاستشارة.
  const shared = await ap.locator("main").evaluate((m) => { const c = m.cloneNode(true); c.querySelectorAll(".footer").forEach((f) => f.remove()); return c.textContent ?? ""; });
  check("رابط المشاركة يُقرأ دون حساب ولا يكشف هوية صاحبه", sharedResp.status() === 200 && shared.includes("تحليل الأسباب المحتملة") && !shared.includes("ahmad@example.com") && !shared.includes("أحمد"));
  check("رابط المشاركة لا تفهرسه محركات البحث", ((await ap.locator('meta[name="robots"]').getAttribute("content")) || "").includes("noindex"));
  await axe(ap, "رابط المشاركة");
  await page.getByRole("button", { name: "أوقف المشاركة" }).click();
  await page.getByText("أُوقفت المشاركة").waitFor();
  check("إيقاف المشاركة يعطّل الرابط فورًا (404)", (await anonCtx.request.get(shareUrl)).status() === 404);
  await anonCtx.close();
  await page.keyboard.press("Escape");

  // ── ٦ج. الأوقات بتوقيت المستخدم (الخادم يعمل بالتوقيت العالمي) ──
  {
    const riyadh = await browser.newContext({ locale: "ar", timezoneId: "Asia/Riyadh", storageState: await ctx.storageState() });
    const rp = await riyadh.newPage();
    const rErrors = [];
    rp.on("console", (m) => { if (m.type() === "error") rErrors.push(`${m.text()} [${new URL(rp.url()).pathname}]`); });
    rp.on("pageerror", (e) => rErrors.push(`${e.name}: ${e.message} [${new URL(rp.url()).pathname}] ${(e.stack ?? "").split("\n").slice(0, 4).join(" < ")}`));
    await rp.goto(BASE + "/home");
    const first = rp.locator("main time").first();
    const iso = await first.getAttribute("datetime");
    const expected = new Intl.DateTimeFormat("ar-u-nu-latn", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Riyadh" }).format(new Date(iso));
    await rp.waitForFunction((exp) => document.querySelector("main time")?.textContent === exp, expected, { timeout: 5000 }).catch(() => {});
    check("الأوقات تُعرض بتوقيت المستخدم (الرياض) لا بتوقيت الخادم", (await first.innerText()) === expected, `${await first.innerText()} / ${expected}`);
    check("ملف ارتباط المنطقة الزمنية يُحفظ", (await riyadh.cookies()).some((c) => c.name === "hs_tz" && c.value === "Asia/Riyadh"));
    const html = await (await riyadh.request.get(BASE + "/home")).text();
    check("الخادم يعرض الوقت بتوقيت المستخدم من الزيارة التالية", html.includes(expected), expected);
    for (const p of [consultUrl.replace(BASE, ""), "/lab", "/models", "/agents"]) await rp.goto(BASE + p);
    const rReal = rErrors.filter((e) => !benign(e));
    check("لا أخطاء ترطيب ولا أخطاء JavaScript بتوقيت غير التوقيت العالمي", rReal.length === 0, rReal.slice(0, 2).join(" | "));
    await riyadh.close();
  }

  // ── ٧. تذكير راحة العين ──
  await page.goto(BASE + "/home?eyetest=2");
  await page.mouse.move(200, 200); await page.mouse.down(); await page.mouse.up();
  await page.locator(".eye-rest").waitFor({ timeout: 15000 });
  await shot(page, "07-eye-rest");
  await page.getByRole("button", { name: /ذكّرني بعد ٥/ }).click();
  check("تذكير الاستراحة يظهر ويُؤجَّل", (await page.locator(".eye-rest").count()) === 0);
  await page.reload(); await page.waitForTimeout(3500);
  check("لا يتكرر التذكير بعد التحديث مباشرة", (await page.locator(".eye-rest").count()) === 0);
  await page.evaluate(() => localStorage.removeItem("hs_eye"));

  // ── ٨. المختبر ──
  await page.goto(BASE + "/lab");
  await page.locator("#lab-text").fill("انقل قاعدة البيانات إلى خادم أكبر. هذا سيحل المشكلة دائمًا وسيجعل الاستجابة أسرع بنسبة 50%.");
  await page.getByRole("radio", { name: /مدقق الأدلة/ }).click();
  await page.getByRole("button", { name: "شغّل المراجعة" }).click();
  await page.getByText("رقم أو نسبة بلا مصدر").waitFor();
  await page.locator("#lab-revised").fill("قِس أولًا زمن الاستعلامات. إن كانت قاعدة البيانات هي الاختناق فانقلها إلى خادم أكبر وقارن الوسيط قبل وبعد.");
  await page.getByRole("button", { name: "أظهر الفروق" }).click();
  await page.locator(".diff ins").first().waitFor();
  check("المختبر: مراجعة + مقارنة نسخة منقّحة", (await page.locator(".diff del").count()) > 0);
  await page.getByRole("radio", { name: /المحكّم المنظّم/ }).click();
  await page.locator("#lab-criteria").fill("وجود خطة تراجع\nذكر مصدر كل رقم");
  await page.getByRole("button", { name: "شغّل المراجعة" }).click();
  await page.locator(".verdict").nth(1).waitFor();
  check("المحكّم المنظّم يصدر حكمًا لكل معيار", (await page.locator(".verdict").count()) === 2);
  await shot(page, "08-lab-light-desktop", true);
  await axe(page, "المختبر");

  // ── ٩. الوكلاء (نموذج الإدخال المنظّم) ──
  await page.goto(BASE + "/agents");
  await shot(page, "09-agents-light-desktop", true);
  await axe(page, "الوكلاء");
  await page.goto(BASE + "/consult/new?agent=coding");
  await page.locator("#in-error").fill("TypeError: cannot read properties of undefined (reading 'map')");
  await page.getByRole("button", { name: "ابدأ الاستشارة" }).click();
  await page.waitForURL(/\/consult\/[\w-]{8,}$/);
  await page.getByRole("button", { name: "أعد التوليد" }).waitFor({ timeout: 30000 });
  check("الوكيل: إدخال منظّم وإجابة موسومة باسم الوكيل", await page.locator(".ws-thread").innerText().then((t) => t.includes("وكيل البرمجة") && t.includes("خطوات التشخيص")));

  // ── ١٠. النماذج، الميديا، الملف الشخصي ──
  await page.goto(BASE + "/models");
  check("النماذج غير المهيّأة معطّلة للمحادثة", (await page.getByRole("button", { name: "غير متاح للمحادثة" }).count()) >= 1);
  await page.getByRole("button", { name: "التفاصيل" }).nth(1).click();
  await page.locator("dialog[open]").waitFor();
  await shot(page, "10-models-detail-light-desktop");
  await axe(page, "النماذج + نافذة التفاصيل");
  await page.keyboard.press("Escape");
  await page.goto(BASE + "/media");
  await page.locator("#m-q").fill("LLM");
  const links = await page.locator("article.card a.video-thumb").evaluateAll((as) => as.map((a) => a.href));
  check("الميديا: نتائج البحث روابط مباشرة إلى يوتيوب", links.length > 3 && links.every((h) => /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(h)), `${links.length} نتيجة`);
  await page.locator("article.card").first().getByRole("button", { name: /إضافة الفيديو إلى المفضلة/ }).click();
  await page.getByText("أُضيف إلى المفضلة.").waitFor();
  check("الميديا: حفظ فيديو", true);
  await shot(page, "11-media-light-desktop"); await axe(page, "الميديا");
  await page.goto(BASE + "/profile"); await shot(page, "12-profile-light-desktop", true); await axe(page, "الملف الشخصي");
  await page.getByRole("switch", { name: /تذكير راحة العين/ }).uncheck();
  await page.getByText("حُفظ التغيير.").waitFor();
  check("تعطيل التذكير من الإعدادات", true);
  // تنزيل نسخة من كل البيانات
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "نزّل نسخة من بياناتك" }).click()]);
  const exportedRaw = fs.readFileSync(await dl.path(), "utf8");
  const exported = JSON.parse(exportedRaw);
  check("تنزيل البيانات: الحساب والاستشارات برسائلها وتقييماتها، دون كلمة المرور ورموز الجلسات",
    exported.account?.email === "ahmad@example.com" && exported.consultations?.length >= 2 &&
      exported.consultations.some((c) => c.messages.some((m) => m.role === "assistant" && m.rating === "not_helpful" && m.not_helpful_reason)) &&
      exported.reviews?.length >= 1 && !/pass_hash|token_hash|correct-horse/.test(exportedRaw),
    `${exported.consultations?.length} استشارة، ${dl.suggestedFilename()}`);
  // استبيان سهولة الاستخدام: يُعرض بعد استشارتين
  await page.goto(BASE + "/home");
  check("دعوة استبيان سهولة الاستخدام تظهر بعد استشارتين", await page.getByRole("heading", { name: "رأيك في سهولة استخدام المنصة" }).isVisible());
  await page.getByRole("link", { name: "ابدأ التقييم" }).click();
  await page.waitForURL(/\/survey$/);
  await axe(page, "استبيان سهولة الاستخدام");
  await page.getByRole("button", { name: "أرسل التقييم" }).click();
  check("الاستبيان يرفض الإرسال الناقص ويذكر العبارات الناقصة", (await page.locator("form.sus").getByRole("alert").innerText()).includes("بقيت عبارات دون إجابة"));
  const picks = [4, 2, 4, 1, 4, 2, 5, 2, 4, 3];
  for (let i = 0; i < 10; i++) await page.locator(`input[name="q${i + 1}"][value="${picks[i]}"]`).check();
  await shot(page, "12b-survey-light-desktop", true);
  await page.getByRole("button", { name: "أرسل التقييم" }).click();
  await page.waitForURL(/\/home$/);
  await page.getByText("شكرًا، سُجّل تقييمك.").waitFor();
  check("الاستبيان يُحفظ وتختفي الدعوة", (await page.getByRole("heading", { name: "رأيك في سهولة استخدام المنصة" }).count()) === 0);

  // ── ١١. لوحة المفاتيح ──
  await page.goto(BASE + "/home");
  await page.keyboard.press("Tab");
  check("رابط تخطي المحتوى أول عنصر في التنقل بلوحة المفاتيح", await page.evaluate(() => document.activeElement?.textContent?.includes("تخطَّ")));

  // ── ١٢. الوضع الداكن ──
  await ctx.addCookies([{ name: "hs_theme", value: "dark", url: BASE }]);
  for (const [p, n] of [["/home", "home"], [consultUrl.replace(BASE, ""), "consult"], ["/lab", "lab"], ["/models", "models"], ["/agents", "agents"], ["/profile", "profile"]]) {
    await page.goto(BASE + p); await shot(page, `20-${n}-dark-desktop`, n !== "consult"); await axe(page, `${n} (داكن)`);
  }

  // ── ١٣. الهاتف واللوحي ──
  for (const [w, h, label] of [[390, 844, "mobile"], [820, 1180, "tablet"]]) {
    const m = await browser.newContext({ viewport: { width: w, height: h }, locale: "ar", colorScheme: "light", storageState: await ctx.storageState(), hasTouch: true });
    await m.addCookies([{ name: "hs_theme", value: label === "mobile" ? "light" : "dark", url: BASE }]);
    const mp = await m.newPage();
    for (const [p, n] of [["/home", "home"], [consultUrl.replace(BASE, ""), "consult"], ["/lab", "lab"], ["/models", "models"], ["/agents", "agents"], ["/media", "media"], ["/profile", "profile"], ["/consult", "consult-index"]]) {
      await mp.goto(BASE + p); await mp.waitForTimeout(150);
      await noOverflow(mp, `${n}/${label}`);
      await shot(mp, `30-${n}-${label}`);
    }
    if (label === "mobile") {
      await mp.goto(consultUrl);
      const box = await mp.locator("#ws-input").boundingBox();
      check("الهاتف: حقل الكتابة ظاهر داخل الشاشة", !!box && box.y + box.height <= h);
      await mp.getByRole("button", { name: "سجل الاستشارات" }).click();
      await mp.locator("dialog[open]").waitFor(); await shot(mp, "31-consult-history-mobile");
      await mp.keyboard.press("Escape");
      await mp.getByRole("button", { name: "مراجعة نقدية" }).first().click();
      await mp.locator("dialog[open]").waitFor(); await shot(mp, "32-consult-review-mobile");
      await axe(mp, "الاستشارة/هاتف");
      const small = await mp.evaluate(() => [...document.querySelectorAll(".nav a, .nav summary, .nav button")].map((a) => a.getBoundingClientRect()).filter((r) => r.width && (r.width < 24 || r.height < 24)).length);
      check("الهاتف: أهداف اللمس في شريط التنقل ≥ ٢٤ بكسل (WCAG 2.5.8)", small === 0);
      await mp.keyboard.press("Escape");
      await mp.locator("dialog[open]").waitFor({ state: "detached" }).catch(() => {});
      await mp.locator(".menu summary").click();
      await mp.locator(".menu__panel").waitFor();
      check("الهاتف: قائمة التنقل تُفتح وتحوي أقسام المنصة وزر اللغة", await mp.locator(".menu__panel").innerText().then((t) => t.includes("الاستشارات") && t.includes("English")));
      await shot(mp, "33-nav-menu-mobile");
    }
    await m.close();
  }
  // الزائر على الهاتف (فاتح وداكن)
  for (const scheme of ["light", "dark"]) {
    const g = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "ar", colorScheme: scheme });
    if (scheme === "dark") await g.addCookies([{ name: "hs_theme", value: "dark", url: BASE }]); // الداكن اختيار صريح لا يتبع النظام
    const gp = await g.newPage();
    await gp.goto(BASE + "/"); await noOverflow(gp, `التعريفية/هاتف/${scheme}`); await shot(gp, `40-landing-${scheme}-mobile`, true);
    if (scheme === "dark") { await axe(gp, "التعريفية (داكن، هاتف)"); await gp.setViewportSize({ width: 1366, height: 860 }); await shot(gp, "41-landing-dark-desktop", true); await gp.goto(BASE + "/login"); await shot(gp, "42-login-dark-desktop"); await axe(gp, "الدخول (داكن)"); }
    else { await gp.goto(BASE + "/login"); await noOverflow(gp, "الدخول/هاتف"); await shot(gp, "43-login-light-mobile"); }
    // تكبير النص ٢٠٠٪
    if (scheme === "light") { await gp.goto(BASE + "/"); await gp.evaluate(() => (document.documentElement.style.fontSize = "200%")); await noOverflow(gp, "التعريفية/هاتف/نص ٢٠٠٪"); }
    await g.close();
  }

  // ── اللغة الإنجليزية: زر التبديل، والمسار نفسه بالإنجليزية ──
  await page.goto(BASE + "/home");
  await page.locator(".nav__end .lang").click();
  await page.waitForFunction(() => document.documentElement.lang === "en" && document.documentElement.dir === "ltr");
  await page.locator("h1").filter({ hasText: "Welcome, أحمد" }).waitFor();
  check("زر اللغة يبدّل الواجهة إلى الإنجليزية من اليسار", true);
  check("تفضيل اللغة محفوظ في ملف ارتباط", (await ctx.cookies()).some((c) => c.name === "hs_lang" && c.value === "en"));
  await page.locator("#quick-consult").fill("My graduation project plan: eight weeks, two people. What phases and acceptance criteria should it have?");
  await page.locator("form.composer").getByRole("button", { name: "Send" }).click();
  await page.waitForURL(/\/consult\/[\w-]{8,}$/);
  await page.getByRole("button", { name: "Regenerate" }).waitFor({ timeout: 30000 });
  check("الإنجليزية: المحرك التجريبي يجيب بالإنجليزية", await page.locator(".ws-thread").innerText().then((t) => t.includes("Suggested phases") && t.includes("Demo template — not AI")));
  await page.getByRole("button", { name: "Critical review" }).first().click();
  await page.getByRole("button", { name: "Run the review" }).click();
  await page.locator(".finding, .ws-panel .notice").first().waitFor();
  check("الإنجليزية: المراجعة النقدية بالإنجليزية", await page.locator(".ws-panel").innerText().then((t) => t.includes("Rule-based reviewer") && !/[\u0600-\u06FF]{3}/.test(t.replace(/أحمد/g, ""))));
  await shot(page, "50-consult-review-en");
  await axe(page, "الاستشارة (إنجليزي)");
  for (const [p, n] of [["/", "home"], ["/models", "models"], ["/lab", "lab"], ["/agents", "agents"], ["/media", "media"], ["/profile", "profile"], ["/insights/citation-first-reasoning", "insight"], ["/resources/getting-started", "resource"]]) {
    await page.goto(BASE + p);
    await noOverflow(page, `${n}/en`);
    await shot(page, `51-${n}-en`, true);
    if (["models", "lab", "agents", "insight"].includes(n)) await axe(page, `${n} (إنجليزي)`);
  }
  const enErr = await ctx.request.post(BASE + "/api/consultations", { data: { text: "", modelId: "hessara-demo" } });
  check("الإنجليزية: رسائل أخطاء الواجهة البرمجية بالإنجليزية", (await enErr.json()).error?.startsWith("Write the consultation text"));
  await page.goto(BASE + "/profile");
  await page.locator("#p-lang").selectOption("ar");
  await page.waitForFunction(() => document.documentElement.lang === "ar" && document.documentElement.dir === "rtl");
  check("العودة إلى العربية من الملف الشخصي", true);

  // ── ١٤. فحوص أمان ──
  const anon = await fetch(BASE + "/api/consultations");
  check("أمان: الواجهة البرمجية ترفض غير المسجَّل (401)", anon.status === 401);
  const id = consultUrl.split("/").pop();
  const other = await browser.newContext();
  const or = await other.request.post(BASE + "/api/auth/signup", { data: { name: "سارة", email: "sara@example.com", password: "another-pass-77", accept: true } });
  const cross = await other.request.get(`${BASE}/api/consultations/${id}`);
  check("أمان: لا يصل مستخدم إلى استشارة مستخدم آخر (404)", or.ok() && cross.status() === 404);
  const crossPage = await other.request.get(`${BASE}/consult/${id}`);
  check("أمان: صفحة استشارة الغير غير موجودة", crossPage.status() === 404);
  const crossExport = await other.request.get(`${BASE}/api/consultations/${id}/export`);
  check("أمان: تصدير استشارة الغير مرفوض", crossExport.status() === 404);
  const crossShare = await other.request.post(`${BASE}/api/consultations/${id}/share`);
  check("أمان: لا يُنشئ أحد رابط مشاركة لاستشارة غيره", crossShare.status() === 404);
  const crossReport = await other.request.get(`${BASE}/consult/${id}/report`);
  check("أمان: تقرير استشارة الغير غير موجود", crossReport.status() === 404);
  // لوحة البداية لمستخدم جديد بلا استشارات، ثم إخفاؤها
  const op = await other.newPage();
  await op.goto(BASE + "/home");
  // تظهر بعد تحميل الصفحة في المتصفح، لأنها تقرأ التخزين المحلي أولًا.
  check("لوحة البداية تظهر لمن لم يبدأ استشارة", await op.locator(".first-steps").waitFor({ timeout: 10000 }).then(() => true, () => false));
  await op.locator(".first-steps button").click();
  await op.reload();
  check("لوحة البداية تختفي بعد إخفائها", (await op.locator(".first-steps").count()) === 0);
  // عدّاد الزيارات: متصفح عادي يُحصى (والمعرّف في الرابط يُستبدل)، وأدوات الاختبار لا تُحصى
  const pv = await fetch(BASE + "/api/pv", { method: "POST", headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/140 Safari/537.36" }, body: JSON.stringify({ p: "/consult/" + id }) });
  check("عدّاد الزيارات يقبل الطلب دون أي معرّف للزائر", pv.status === 204);
  // خطأ JavaScript في متصفح زائر عادي يُحصى في سجل الأخطاء، ورسالته منقّاة
  const visitor = await browser.newContext({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36" });
  const vp = await visitor.newPage();
  // المستمع يُسجَّل بعد اكتمال تحميل الواجهة، في الدورة نفسها التي يُرسل فيها عدّاد الزيارات طلبه
  const hydrated = vp.waitForRequest((r) => r.url().endsWith("/api/pv"));
  await vp.goto(BASE + "/insights");
  await hydrated;
  const reported = vp.waitForResponse((r) => r.url().endsWith("/api/client-error"));
  await vp.addScriptTag({ content: "setTimeout(() => { const e = new Error('probe leak@example.com 987654'); e.name = 'E2EProbe'; throw e; });" });
  check("خطأ في متصفح الزائر يُرسل إلى سجل الأخطاء", (await reported).status() === 204);
  await visitor.close();
  // نموذج «تواصل معنا»: زائر دون حساب يرسل رسالة تُحفظ لصاحب المشروع
  const guest = await browser.newContext({ locale: "ar" });
  const gp = await guest.newPage();
  await gp.goto(BASE + "/contact");
  await axe(gp, "صفحة التواصل مع نموذج المراسلة");
  await gp.locator("#c-name").fill("ريم");
  await gp.locator("#c-email").fill("reem@example.com");
  await gp.locator("#c-body").fill("أود السؤال عن موعد مناقشة مشروع التخرج.");
  await gp.getByRole("button", { name: "أرسل الرسالة" }).click();
  check("نموذج التواصل: زائر دون حساب يرسل رسالة ويرى تأكيد وصولها", await gp.locator('[role="status"]', { hasText: "وصلت رسالتك" }).waitFor({ timeout: 10000 }).then(() => true, () => false));
  await guest.close();
  const contactPost = (body, headers = {}) => fetch(BASE + "/api/contact", { method: "POST", headers: { "content-type": "application/json", cookie: "hs_lang=ar", ...headers }, body: JSON.stringify(body) });
  const badMail = await contactPost({ email: "reem", body: "رسالة طويلة بما يكفي للفحص" });
  check("نموذج التواصل: بريد غير صالح يُرفض برسالة عربية واضحة", badMail.status === 400 && (await badMail.json()).error.includes("بريدًا"));
  const bot = await contactPost({ email: "bot@example.com", body: "رسالة آلية مزعجة جدًا", website: "http://spam.example" });
  check("نموذج التواصل: البرنامج الآلي يتلقى ردًّا عاديًا", bot.ok);
  const foreign = await contactPost({ email: "x@example.com", body: "رسالة من موقع آخر" }, { origin: "https://evil.example" });
  check("نموذج التواصل: الطلب من أصل آخر مرفوض (403)", foreign.status === 403);
  // الإدخال الصوتي: للمستخدم المسجَّل فقط، بموافقة صريحة، والتسجيل لا يُحفظ
  check("الإدخال الصوتي: ترويسة الأذونات تسمح بالميكروفون للموقع نفسه فقط", /microphone=\(self\)/.test((await fetch(BASE + "/")).headers.get("permissions-policy") ?? ""));
  check("الإدخال الصوتي: الطلب دون حساب مرفوض (401)", (await fetch(BASE + "/api/transcribe", { method: "POST" })).status === 401);
  const visitorCtx = await browser.newContext({ locale: "ar" });
  const visitorPage = await visitorCtx.newPage();
  await visitorPage.goto(BASE + "/");
  check("الإدخال الصوتي: لا يظهر زر الميكروفون للزائر", (await visitorPage.getByRole("button", { name: "اكتب بالصوت" }).count()) === 0);
  await visitorCtx.close();
  const vctx = await browser.newContext({ locale: "ar" });
  await vctx.addCookies([{ name: "hs_lang", value: "ar", url: BASE }]);
  await vctx.request.post(BASE + "/api/auth/signup", { data: { name: "نورة", email: "noura@example.com", password: "voice-pass-1234", accept: true } });
  const clip = { name: "voice.webm", mimeType: "audio/webm", buffer: Buffer.alloc(2048, 1) };
  const noConsent = await vctx.request.post(BASE + "/api/transcribe", { multipart: { audio: clip } });
  check("الإدخال الصوتي: دون موافقة على الإرسال الخارجي يُطلب الإذن (412)", noConsent.status() === 412 && (await noConsent.json()).code === "consent");
  const vpage = await vctx.newPage();
  await vpage.goto(BASE + "/consult/new");
  const mic = vpage.getByRole("button", { name: "اكتب بالصوت" });
  // الزر لا يظهر إلا في متصفح يدعم التسجيل؛ بعض نسخ الاختبار من WebKit و Firefox قد لا تدعمه
  const canRecord = await vpage.evaluate(() => !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined");
  if (canRecord) {
    check("الإدخال الصوتي: زر الميكروفون في حقل الاستشارة للمستخدم المسجَّل", await mic.waitFor({ timeout: 10000 }).then(() => true, () => false));
    await axe(vpage, "حقل الاستشارة مع زر الميكروفون");
    await mic.click();
    const voiceDialog = vpage.getByRole("dialog");
    const dialogText = await voiceDialog.innerText();
    check("الإدخال الصوتي: نافذة موافقة خاصة بالصوت تذكر خادم التحويل، قبل أي تسجيل",
      dialogText.includes("تحويل صوتك إلى نص") && dialogText.includes(new URL(STT_URL).host) && dialogText.includes("لا تحفظ المنصة التسجيل"));
    await voiceDialog.getByRole("button", { name: "إلغاء" }).click();
    check("الإدخال الصوتي: الإلغاء لا يمنح الموافقة", (await vctx.request.get(BASE + "/api/me").then((r) => r.json())).user.externalConsent === false);
  } else {
    await vpage.waitForTimeout(1000);
    check(`الإدخال الصوتي: متصفح لا يدعم التسجيل (${ENGINE}) لا يُعرض فيه الزر`, (await mic.count()) === 0);
  }
  if (ENGINE === "chromium") {
    // تسجيل فعلي بميكروفون محاكى (خيارات Chromium وحده)، ثم تحويل عبر الخدمة المحاكية
    const fake = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
    const fctx = await fake.newContext({ locale: "ar", storageState: await vctx.storageState() });
    const fpage = await fctx.newPage();
    await fpage.goto(BASE + "/consult/new");
    await fpage.getByRole("button", { name: "اكتب بالصوت" }).click();
    await fpage.getByRole("dialog").getByRole("button", { name: "أوافق وأسجّل" }).click();
    const stopBtn = fpage.getByRole("button", { name: "أوقف التسجيل وحوّله إلى نص" });
    await stopBtn.waitFor({ timeout: 10000 });
    await fpage.waitForTimeout(1500);
    await stopBtn.click();
    const filled = await fpage.waitForFunction(() => document.querySelector("#quick-consult")?.value.includes("سؤال من التسجيل الصوتي"), null, { timeout: 15000 }).then(() => true, () => false);
    const hit = sttHits.at(-1);
    check("الإدخال الصوتي: تسجيل فعلي يتحول إلى نص في الحقل دون إرسال تلقائي",
      filled && hit?.model === "whisper-test" && hit?.language === "ar" && hit?.auth === "Bearer stt-key" && /^voice\.(webm|ogg)$/.test(hit?.file ?? "") && fpage.url().endsWith("/consult/new"),
      `${hit?.file ?? "لا طلب"}`);
    await fctx.close();
    await fake.close();
  } else {
    await vctx.request.patch(BASE + "/api/me", { data: { externalConsent: true } });
  }
  const okClip = await vctx.request.post(BASE + "/api/transcribe", { multipart: { audio: clip } });
  check("الإدخال الصوتي: بعد الموافقة يعود النص من الخدمة", okClip.ok() && (await okClip.json()).text === "سؤال من التسجيل الصوتي" && sttHits.at(-1)?.file === "voice.webm");
  const notAudio = await vctx.request.post(BASE + "/api/transcribe", { multipart: { audio: { name: "x.txt", mimeType: "text/plain", buffer: Buffer.from("hello") } } });
  check("الإدخال الصوتي: صيغة غير صوتية مرفوضة (415)", notAudio.status() === 415);
  const tooBig = await vctx.request.post(BASE + "/api/transcribe", { multipart: { audio: { name: "big.webm", mimeType: "audio/webm", buffer: Buffer.alloc(4_100_000, 1) } } });
  check("الإدخال الصوتي: تسجيل أكبر من الحد مرفوض (413)", tooBig.status() === 413);
  // المحادثة الصوتية المباشرة غير مهيّأة في هذا الاختبار (لا QWEN_LIVE_API_KEY): الصفحة تقول ذلك وتقترح البديل،
  // والمسار يرد 404، ولا رابط لها في القائمة ولا في اللوحة. الجلسة الفعلية يغطيها scripts/e2e-voice.mjs.
  const lvp = await vctx.newPage();
  await lvp.goto(BASE + "/voice");
  const liveText = await lvp.locator("main").innerText();
  check("المحادثة الصوتية غير المهيّأة: الصفحة تقول ذلك وتقترح الكتابة أو الإملاء",
    liveText.includes("غير مهيّأة على الخادم") && liveText.includes("إملاؤها") && (await lvp.getByRole("button", { name: "ابدأ المحادثة الصوتية" }).count()) === 0);
  check("المحادثة الصوتية غير المهيّأة: اسم متغير البيئة لا يظهر لغير المشرف", !liveText.includes("QWEN_LIVE_API_KEY"));
  await axe(lvp, "المحادثة الصوتية غير المهيّأة");
  const liveOff = await vctx.request.post(BASE + "/api/voice/live", { data: { sdp: "v=0" } });
  check("المحادثة الصوتية غير المهيّأة: المسار يرد 404 برسالة واضحة", liveOff.status() === 404 && (await liveOff.json()).error.includes("غير مهيّأة"));
  await lvp.goto(BASE + "/home");
  check("المحادثة الصوتية غير المهيّأة: لا رابط لها في اللوحة ولا في القائمة", (await lvp.locator('a[href="/voice"]').count()) === 0);
  await lvp.close();
  await vctx.close();
  // صفحة الإحصاءات: لصاحب المشروع فقط
  check("إحصاءات المنصة غير موجودة لغير صاحب المشروع (404)", (await ctx.request.get(BASE + "/admin")).status() === 404);
  await op.goto(BASE + "/admin");
  const adminText = await op.locator("main").innerText();
  check("إحصاءات المنصة تظهر لصاحب المشروع بأعداد مجمّعة", /إحصاءات المنصة|Platform statistics/.test(adminText) && (await op.locator(".kpi").count()) === 9 && adminText.includes("/consult/:id"));
  check("إحصاءات المنصة لا تعرض محتوى الاستشارات", !adminText.includes("تحليل الأسباب المحتملة") && !adminText.includes("ahmad@example.com"));
  check("الإحصاءات: نتيجة استبيان سهولة الاستخدام (إجابة واحدة، 77.5)", /77\.5|٧٧٫٥/.test(adminText) && /SUS/.test(adminText));
  check("الإحصاءات: سجل الأخطاء يعرض خطأ المتصفح دون البريد والأرقام", adminText.includes("E2EProbe") && adminText.includes("probe [email] [n]") && !adminText.includes("leak@example.com"));
  const susCsv = await other.request.get(BASE + "/api/admin/sus");
  const susLines = (await susCsv.text()).trim().split("\n");
  check("الإحصاءات: تنزيل إجابات الاستبيان دون أسماء", susCsv.ok() && susLines[0].startsWith("q1,q2") && susLines.length === 2 && susLines[1].startsWith("4,2,4,1,4,2,5,2,4,3,77.5,ar,"));
  check("تنزيل إجابات الاستبيان مرفوض لغير صاحب المشروع (404)", (await ctx.request.get(BASE + "/api/admin/sus")).status() === 404);
  await shot(op, "16-admin", true);
  await axe(op, "إحصاءات المنصة");
  // سياق صاحب المشروع بلا لغة محددة، فيتبع لغة المتصفح (الإنجليزية في Firefox): الفحوص تقبل اللغتين.
  const inboxLink = (await op.locator('a[href="/admin/messages"]').innerText()).replace(/\s+/g, " ");
  check("الإحصاءات: رابط رسائل التواصل بعددها", /(رسائل التواصل|Contact messages) \([1١][،,]/.test(inboxLink), inboxLink);
  check("رسائل التواصل غير موجودة لغير صاحب المشروع (404)", (await ctx.request.get(BASE + "/admin/messages")).status() === 404);
  check("حذف رسالة تواصل مرفوض لغير صاحب المشروع (404)", (await ctx.request.delete(BASE + "/api/admin/contact/x")).status() === 404);
  await op.goto(BASE + "/admin/messages");
  const inboxText = await op.locator("main").innerText();
  check("رسائل التواصل تظهر لصاحب المشروع بالاسم والبريد والنص، دون رسالة البرنامج الآلي",
    inboxText.includes("ريم") && inboxText.includes("reem@example.com") && inboxText.includes("موعد مناقشة مشروع التخرج") && !inboxText.includes("bot@example.com"));
  await axe(op, "رسائل التواصل");
  op.once("dialog", (d) => d.accept());
  await op.locator(".inbox li").first().getByRole("button", { name: /حذف|Delete/ }).click();
  check("رسائل التواصل: صاحب المشروع يحذف رسالة", await op.locator(".inbox").waitFor({ state: "detached", timeout: 10000 }).then(() => true, () => false));
  await op.reload();
  check("رسائل التواصل: الحذف دائم بعد إعادة التحميل", (await op.locator(".inbox").count()) === 0);
  await other.close();
  const cookie = (await ctx.cookies()).find((c) => c.name === "hs_session");
  check("أمان: ملف ارتباط الجلسة HttpOnly و SameSite=Lax", !!cookie && cookie.httpOnly && cookie.sameSite === "Lax");
  const csrf = await fetch(BASE + "/api/me", { method: "PATCH", headers: { "content-type": "application/json", origin: "https://evil.example", cookie: `hs_session=${cookie.value}` }, body: JSON.stringify({ name: "x" }) });
  check("أمان: طلب مغيِّر من أصل آخر مرفوض (403)", csrf.status === 403);
  const redir = await fetch(BASE + "/login?next=https://evil.example", { headers: { cookie: `hs_session=${cookie.value}` }, redirect: "manual" });
  check("أمان: لا إعادة توجيه مفتوحة عبر next", !(redir.headers.get("location") || "").includes("evil"));
  const hdr = (await fetch(BASE + "/")).headers;
  check("أمان: ترويسات CSP و nosniff و X-Frame-Options", !!hdr.get("content-security-policy") && hdr.get("x-content-type-options") === "nosniff" && hdr.get("x-frame-options") === "DENY");
  const xss = await ctx.request.post(BASE + "/api/consultations", { data: { text: "<img src=x onerror=window.__xss=1> **<script>window.__xss=1</script>**", modelId: "hessara-demo" } });
  const xid = (await xss.json()).id;
  await ctx.request.post(`${BASE}/api/consultations/${xid}/messages`, { data: { text: "<img src=x onerror=window.__xss=1>" } });
  await page.goto(`${BASE}/consult/${xid}`); await page.waitForTimeout(500);
  check("أمان: المدخلات تُعرض نصًا ولا تُنفَّذ (XSS)", !(await page.evaluate(() => window.__xss)));
  const big = await ctx.request.post(BASE + "/api/consultations", { data: { text: "ا".repeat(13000), modelId: "hessara-demo" } });
  check("أمان: حد حجم الرسالة مطبَّق", big.status() === 400);
  const huge = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.co", password: "x".repeat(300000) }) });
  check("أمان: جسم طلب متضخم يُرفض قبل المصادقة", huge.status === 400 || huge.status === 401);
  const rv = await ctx.request.post(BASE + "/api/reviews", { data: { text: "a\n".repeat(9000), mode: "technical" } });
  const t0 = Date.now();
  const rvd = await ctx.request.post(`${BASE}/api/reviews/${(await rv.json()).id}/revise`, { data: { revised: "b\n".repeat(9000) } });
  check("أمان: مقارنة مدخلين كثيري الأسطر محدودة الزمن والذاكرة", rvd.ok() && Date.now() - t0 < 3000, `${Date.now() - t0}ms`);
  // إخفاقات الدخول تُحسب لكل بريد ولا تقفل الخدمة على غيره
  const tryLogin = (email, password) => fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  let st = 0;
  for (let i = 0; i < 11; i++) st = (await tryLogin("victim@example.com", "wrong-" + i)).status;
  const otherOk = await tryLogin("ahmad@example.com", "correct-horse-9");
  check("أمان: التخمين يُوقف لكل بريد (429) دون قفل دخول الآخرين", st === 429 && otherOk.status === 200, `${st}/${otherOk.status}`);
  let dst = 0;
  for (let i = 0; i < 6; i++) dst = (await ctx.request.delete(BASE + "/api/me", { data: { password: "guess-" + i } })).status();
  check("أمان: تخمين كلمة المرور عبر حذف الحساب محدود (429)", dst === 429, String(dst));
  const anonModels = await (await fetch(BASE + "/api/models")).json();
  check("أمان: تفاصيل تهيئة الخادم محجوبة عن الزائر", anonModels.models.every((m) => m.missing.length === 0));
  const badMsg = await ctx.request.post(BASE + "/api/reviews", { data: { text: "نص للمراجعة لا يقل عن عشرين حرفًا بالتأكيد.", mode: "technical", consultationId: id, messageId: "not-mine" } });
  check("أمان: ربط مراجعة برسالة لا تخص الاستشارة مرفوض", badMsg.status() === 404);
  const bundle = fs.readdirSync(".next/static", { recursive: true }).filter((f) => String(f).endsWith(".js")).map((f) => fs.readFileSync(path.join(".next/static", String(f)), "utf8")).join("");
  check("أمان: لا أسماء مفاتيح خدمات ولا تعليمات النظام في حزمة المتصفح", !/ANTHROPIC_API_KEY|OPENAI_API_KEY|sk-ant-|أنت مستشار تقني ضمن منصة|أنت مهندس برمجيات يراجع شفرة زميل|أنت مراجع نقدي مستقل/.test(bundle));

  // حذف الحساب
  await page.goto(BASE + "/profile");
  await page.getByRole("button", { name: "احذف حسابي وبياناتي" }).click();
  await page.locator("#del-pw").fill("correct-horse-9");
  await page.getByRole("button", { name: "احذف نهائيًا" }).click();
  await page.getByText("محاولات كثيرة").waitFor(); // الحد من الفحص السابق ما زال ساريًا: الحذف محجوب حتى بكلمة المرور الصحيحة
  check("أمان: حد الحذف يسري حتى مع كلمة المرور الصحيحة أثناء النافذة", true);
  const fresh = await browser.newContext({ locale: "ar" });
  await fresh.request.post(BASE + "/api/auth/signup", { data: { name: "ليلى", email: "layla@example.com", password: "delete-me-123", accept: true } });
  const fp = await fresh.newPage();
  await fp.goto(BASE + "/profile");
  await fp.getByRole("button", { name: "احذف حسابي وبياناتي" }).click();
  await fp.locator("#del-pw").fill("delete-me-123");
  await fp.getByRole("button", { name: "احذف نهائيًا" }).click();
  await fp.waitForURL(BASE + "/");
  await fresh.close();
  const relog = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "layla@example.com", password: "delete-me-123" }) });
  check("حذف الحساب يزيل البيانات (تعذر الدخول بعده)", relog.status === 401);

  const realErrors = errors.filter((e) => !benign(e));
  check("لا أخطاء JavaScript في المتصفح", realErrors.length === 0, realErrors.slice(0, 3).join(" | "));
} catch (e) {
  check("تنفيذ السكربت", false, String(e.stack || e).slice(0, 600));
} finally {
  sttServer.close();
  await browser?.close();
  server.kill();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} نجح`);
  process.exit(failed.length ? 1 : 0);
}
