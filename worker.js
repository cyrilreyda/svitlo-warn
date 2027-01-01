/**
 * Svitlo warn worker — графіки відключень світла ДТЕК для однієї черги в Telegram-каналі
 * https://github.com/cyrilreyda/svitlo-warn — опис та інструкція з налаштування в README.md
 *   1) закріплений пост: картинка графіка + текст на сьогодні/завтра + посилання в календар;
 *      редагується лише коли графік реально змінився (без сповіщень);
 *   2) попередження за 30 хв до відключення (+ коли має з'явитися світло);
 *   2a) за 30 хв до кінця відключення — "світло має повернутись за 30 хв", лише якщо Світлобот підтвердив,
 *       що світло зникло (не тоді, коли графіки не діють, і не для відключення, що за графіком триває
 *       до 24:00 — його часто продовжують на наступну добу);
 *   3) публікація графіка на завтра, щойно він з'являється, і повідомлення про зміни;
 *      зміни графіка на сьогодні — теж окремим постом; пости з графіком — з картинкою черги;
 *   3a) якщо відключення з'явилося в графіку запізно (вже триває) — одразу повідомлення;
 *   4) повідомлення про скасування / перенесення відключення, про яке вже попередили;
 *   5) нічні повідомлення (23:00–07:00) надходять без звуку;
 *   6) контроль джерела даних: сповіщення адміну в особисті, якщо дані застаріли або зникли;
 *   7) календар-підписка з усіма відключеннями: <адреса воркера>/calendar (iPhone, Google);
 *   8) доповнення постів Світлобота: "світло зникло" → коли очікувати світло за графіком,
 *      "світло з'явилося" → наступне відключення (через вебхук, одразу після публікації);
 *   9) якщо світло зникло НЕ за графіком — до появи світла бот не публікує попереджень і змін
 *      графіка на сьогодні (графік на завтра — публікує), у закріпленому пості — позначка;
 *  11) щодня після 00:00 — підсумки минулої доби (без звуку): скільки мало не бути світла за графіком
 *      і скільки його не було насправді за постами Світлобота.
 *  10) аварійні / екстрені відключення: бот стежить за публічним каналом-джерелом, пропонує адміну
 *      в особистих повідомленнях увімкнути/вимкнути аварійний режим (кнопки), або команди /avariyni, /grafiky.
 *
 * Cron Triggers: щохвилини (основний) і кожні 5 хв — рядок як у CONFIG.MONITOR_CRON (перевірка каналу-джерела).
 * Вебхук: allowed_updates = ["channel_post","message","callback_query"].
 *
 * Джерела (CONFIG.SOURCES):
 *   основне — https://github.com/uapowerguardkit/outage-data-ua (data/<REGION>.json, оновлюється ~кожні 5 хв)
 *   резервне (лише Київ) — текстові пости з графіком у каналі https://t.me/esvitlo_kyiv_ua; читається, лише якщо
 *   основне не оновлювалося довше за SOURCE_FALLBACK_MINUTES, не завантажилося або не має графіка на сьогодні,
 *   і використовується для тих днів, де в каналі новіший і відмінний графік
 *
 * Змінні середовища (Settings → Variables and Secrets):
 *   QUEUE       — черга, напр. 18.1 (за замовчуванням CONFIG.QUEUE_LABEL)
 *   REGION      — kyiv, kyiv-region, dnipro або odesa (за замовчуванням CONFIG.REGION)
 *   PUBLIC_URL  — адреса цього воркера, напр. https://svitlo-warn.<акаунт>.workers.dev (для посилань у календар)
 *   EMERGENCY_SOURCE — (необов'язково) канал новин про аварійні відключення; порожнє значення — не стежити
 *   SCHEDULE_CHANNEL — (необов'язково) резервний канал з текстовим графіком; '-' — вимкнути
 *   BOT_TOKEN   — секрет, токен бота від @BotFather
 *   CHANNEL_ID  — @username каналу або числовий id (-100…)
 *   WEBHOOK_SECRET — секрет для вебхука Telegram (латиниця, цифри, _ і -), див. setWebhook
 *   TICK_KEY    — (необов'язково) ключ для ручного/зовнішнього запуску: GET /tick?key=…
 *                 (якщо не задано — використовується WEBHOOK_SECRET)
 *   ADMIN_CHAT_ID — (необов'язково) ваш особистий Telegram id для службових сповіщень;
 *                   спершу натисніть Start у чаті з ботом
 * Прив'язка (Bindings):
 *   DB          — база D1 (таблиці створюються автоматично)
 *   ECOFLOW     — (необов'язково) Service binding на воркер svitlo-ecoflow.js, для команди /ecoflow
 * Cron Trigger:  * * * * *   (щохвилини)
 * Права бота в каналі: публікація, редагування (потрібне для закріплення) повідомлень.
 */

// Черга, регіон і адресу воркера краще задавати змінними QUEUE, REGION, PUBLIC_URL (див. applyEnv):
// тоді нову версію коду можна вставляти без правок.
const CONFIG = {
  // Джерела графіка в порядку пріоритету (див. loadBestSchedule).
  // base — репозиторій outage-data-ua: дані <base>/data/<REGION>.json, картинка <base>/images/<REGION>/gpv-<черга через дефіс>-emergency.png
  // channel — публічний Telegram-канал з текстовими постами графіка (без картинки); regions — для яких регіонів
  SOURCES: [
    { name: 'uapowerguardkit', base: 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main' },
    { name: '@esvitlo_kyiv_ua', channel: 'esvitlo_kyiv_ua', regions: ['kyiv'] },
  ],
  REGION: 'kyiv',              // kyiv | kyiv-region | dnipro | odesa
  SOURCE_FALLBACK_MINUTES: 20, // джерело вважається таким, що не оновлюється, якщо lastUpdated старіший за стільки хвилин
  PUBLIC_URL: '',              // адреса цього воркера (для посилань у календар); задається змінною PUBLIC_URL
  QUEUE: 'GPV18.1',            // черга у форматі джерела; виводиться з QUEUE_LABEL
  QUEUE_LABEL: '18.1',         // черга; задається змінною QUEUE
  WARN_MINUTES: 30,            // за скільки хвилин попереджати в каналі
  RETURN_WARN_MINUTES: 30,     // за скільки хвилин до кінця відключення писати, що світло скоро повернеться (0 — не писати)
  CALENDAR_ALARM_MINUTES: 30,  // нагадування в календарі (.ics і підписка)
  CALENDAR_HISTORY_DAYS: 14,   // скільки днів минулих відключень лишати в календарі-підписці
  TREAT_MAYBE_AS_OFF: false,   // чи вважати "можливо відключення" відключенням
  POST_TOMORROW: true,         // публікувати графік на завтра окремим постом
  PINNED_POST: true,           // вести закріплений пост
  IMAGE_REFRESH_MINUTES: 10,   // повторно оновити картинку після зміни (кеш GitHub)
  QUIET_FROM_HOUR: 23,         // з цієї години повідомлення без звуку…
  QUIET_TO_HOUR: 7,            // …до цієї
  STALE_MINUTES: 60,           // дані вважаються застарілими, якщо джерело не оновлювалось стільки хвилин
  ALERT_AFTER_MINUTES: 20,     // сповіщати адміна, якщо проблема триває довше
  // Доповнення постів Світлобота рядком 🗓:
  //   'auto' — лише якщо Світлобот сам не написав про графік (або діє аварійний режим);
  //   true — завжди; false — ніколи. Режими "не за графіком" працюють за будь-якого значення.
  SVITLOBOT_AUGMENT: 'auto',
  DAILY_STATS: false,          // підсумки доби після півночі; тимчасово вимкнено: пристрій Світлобота не передає дані (true — увімкнути)
  UNSCHEDULED_MAX_HOURS: 24,   // режим "не за графіком" скидається сам, якщо Світлобот так і не повідомив про світло
  EMERGENCY_SOURCE: 'esvitlo_kyiv_ua', // публічний канал з новинами про аварійні/екстрені відключення ('' — не стежити)
  MONITOR_CRON: '*/5 * * * *', // рекомендований другий Cron Trigger (будь-який, крім щохвилинного) — перевірка каналу-джерела
  EMERGENCY_REMIND_HOURS: 12,  // нагадати адміну, якщо аварійний режим діє довше
  TZ: 'Europe/Kyiv',
};

const WEEKDAYS = ['неділя', 'понеділок', 'вівторок', 'середа', 'четвер', "п'ятниця", 'субота'];
const MONTHS = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня',
  'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];

// Стан кожного слоту (1 година) → дві півгодини: true = світла немає
const HALVES = {
  yes: [false, false],
  no: [true, true],
  first: [true, false],
  second: [false, true],
  maybe: [true, true],
  mfirst: [true, false],
  msecond: [false, true],
};
const MAYBE_STATES = new Set(['maybe', 'mfirst', 'msecond']);

// ---------- час ----------
// Форматери створюються один раз: створення Intl.DateTimeFormat — найдорожча операція для CPU

const FMT_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: CONFIG.TZ, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const FMT_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: CONFIG.TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const FMT_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: CONFIG.TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function tzOffsetMs(utcMs) {
  const p = {};
  for (const x of FMT_PARTS.formatToParts(new Date(utcMs))) p[x.type] = x.value;
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utcMs;
}

// Місцевий час (дата + хвилини від півночі) → UTC мс. Коректно й у дні переходу на літній/зимовий час.
function kyivWallToUtc(y, m, d, minutes) {
  const guess = Date.UTC(y, m - 1, d, 0, minutes);
  return guess - tzOffsetMs(guess - tzOffsetMs(guess));
}

function kyivDate(utcMs) {
  const [y, m, d] = FMT_DATE.format(new Date(utcMs)).split('-').map(Number);
  return { y, m, d };
}

const dateId = ({ y, m, d }) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function addDays({ y, m, d }, n) {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const fmtTime = (utcMs) => FMT_TIME.format(new Date(utcMs));

// Нічні години: повідомлення без звуку
function isQuiet(utcMs) {
  const h = Number(fmtTime(utcMs).slice(0, 2));
  const { QUIET_FROM_HOUR: from, QUIET_TO_HOUR: to } = CONFIG;
  return from > to ? h >= from || h < to : h >= from && h < to;
}

function fmtDayUk({ y, m, d }, capitalize = true) {
  const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const s = `${wd}, ${d} ${MONTHS[m - 1]}`;
  return capitalize ? s[0].toUpperCase() + s.slice(1) : s;
}

function fmtStamp(utcMs) {
  const { m, d } = kyivDate(utcMs);
  return `${String(d).padStart(2, '0')}.${String(m).padStart(2, '0')} о ${fmtTime(utcMs)}`;
}

function fmtDuration(ms) {
  const mins = Math.round(ms / 60000);
  const h = Math.floor(mins / 60), mm = mins % 60;
  return [h ? `${h} год` : '', mm ? `${mm} хв` : ''].filter(Boolean).join(' ') || '0 хв';
}

const isSameKyivDay = (a, b) => dateId(kyivDate(a)) === dateId(kyivDate(b));
const endLabel = (o) => (fmtTime(o.end) === '00:00' ? '24:00' : fmtTime(o.end));

// ---------- розбір графіка ----------

// Повертає дні з графіком черги: [{ id: '2026-10-07', date, slots, halves: [...] }]
export function parseDays(json) {
  const data = json?.fact?.data;
  if (!data || Array.isArray(data)) return []; // джерело іноді віддає порожній масив
  const days = [];

  for (const dayKey of Object.keys(data).sort((a, b) => a - b)) {
    const slots = data[dayKey]?.[CONFIG.QUEUE];
    if (!slots) continue;
    // ключ дня = північ за Києвом (unix-секунди); беремо дату з середини дня
    const date = kyivDate(Number(dayKey) * 1000 + 12 * 3600 * 1000);
    const next = addDays(date, 1);
    const midnight = kyivWallToUtc(date.y, date.m, date.d, 0);
    const regularDay = kyivWallToUtc(next.y, next.m, next.d, 0) - midnight === 86400000;
    // звичайний день: просто додаємо по 30 хв; день переходу часу: точний розрахунок
    const at = (min) => (regularDay ? midnight + min * 60000 : kyivWallToUtc(date.y, date.m, date.d, min));
    const halves = [];
    for (let h = 1; h <= 24; h++) {
      const state = slots[String(h)];
      const pair = HALVES[state] || [false, false];
      const maybe = MAYBE_STATES.has(state);
      for (let i = 0; i < 2; i++) {
        const startMin = (h - 1) * 60 + i * 30;
        halves.push({
          start: at(startMin),
          end: at(startMin + 30),
          off: pair[i] && (!maybe || CONFIG.TREAT_MAYBE_AS_OFF),
          maybe: maybe && pair[i],
        });
      }
    }
    days.push({ id: dateId(date), date, slots, halves });
  }
  return days;
}

// Склеює суміжні півгодини без світла в інтервали (і через північ)
export function mergeOutages(halves) {
  const outages = [];
  for (const h of halves) {
    if (!h.off) continue;
    const last = outages[outages.length - 1];
    if (last && last.end === h.start) {
      last.end = h.end;
      last.maybe = last.maybe || h.maybe;
    } else {
      outages.push({ start: h.start, end: h.end, maybe: h.maybe });
    }
  }
  return outages;
}

export const buildOutages = (json) => mergeOutages(parseDays(json).flatMap((d) => d.halves));

// Підпис графіка дня — щоб помітити зміни
const daySignature = (day) =>
  Array.from({ length: 24 }, (_, i) => day.slots[String(i + 1)] ?? '-').join(',');

// ---------- календар ----------

const calLink = (o) => `<a href="${CONFIG.PUBLIC_URL}/g/${o.start}-${o.end}">Google</a>`;
const subscribeLine = () =>
  `📅 <a href="${CONFIG.PUBLIC_URL}/calendar">Підписатися на календар відключень</a> (iPhone, Google)`;

const icsDate = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const eventTitle = (maybe = false) =>
  `💡 ${maybe ? 'Можливе відключення' : 'Відключення'} світла (черга ${CONFIG.QUEUE_LABEL})`;
const eventDetails = () => 'За графіком ДТЕК. Графік може змінитися — актуальна інформація в Telegram-каналі.';
const icsEsc = (s) => s.replace(/[\\,;]/g, (c) => '\\' + c).replace(/\n/g, '\\n');

// Рядки iCalendar не довші за 75 байт (RFC 5545), не розриваючи символи
const ENC = new TextEncoder();
function icsFold(line) {
  if (ENC.encode(line).length <= 75) return line;
  const out = [];
  let cur = '', bytes = 0, limit = 75;
  for (const ch of line) {
    const b = ENC.encode(ch).length;
    if (bytes + b > limit) { out.push(cur); cur = ''; bytes = 0; limit = 74; }
    cur += ch; bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

function vevent({ start, end, maybe = false, updated = Date.now() }) {
  return [
    'BEGIN:VEVENT',
    `UID:${start}-${CONFIG.QUEUE}@svitlo-warn`,
    `DTSTAMP:${icsDate(updated)}`,
    `LAST-MODIFIED:${icsDate(updated)}`,
    `SEQUENCE:${Math.floor(updated / 60000) % 1000000000}`,
    `DTSTART:${icsDate(start)}`,
    `DTEND:${icsDate(end)}`,
    `SUMMARY:${icsEsc(eventTitle(maybe))}`,
    `DESCRIPTION:${icsEsc(eventDetails())}`,
    'TRANSP:TRANSPARENT',
    'BEGIN:VALARM', 'ACTION:DISPLAY',
    `DESCRIPTION:${icsEsc(`Через ${CONFIG.CALENDAR_ALARM_MINUTES} хв відключення світла`)}`,
    `TRIGGER:-PT${CONFIG.CALENDAR_ALARM_MINUTES}M`,
    'END:VALARM',
    'END:VEVENT',
  ];
}

function vcalendar(events, extra = []) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//svitlo-warn//UA', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    ...extra,
    ...events.flatMap(vevent),
    'END:VCALENDAR', '',
  ].map(icsFold).join('\r\n');
}

// Одне відключення (старі посилання "iPhone" у вже опублікованих постах)
const icsFile = (start, end) => vcalendar([{ start, end }]);

// Календар-підписка з усіма відключеннями
const icsFeed = (rows) => vcalendar(
  rows.map((r) => ({ start: r.start_ms, end: r.end_ms, maybe: !!r.maybe, updated: r.updated_ms })),
  [
    `X-WR-CALNAME:${icsEsc(`Відключення світла · черга ${CONFIG.QUEUE_LABEL}`)}`,
    `X-WR-TIMEZONE:${CONFIG.TZ}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
  ],
);

function googleCalendarUrl(start, end) {
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: eventTitle(),
    dates: `${icsDate(start)}/${icsDate(end)}`,
    details: eventDetails(),
    ctz: CONFIG.TZ,
  });
  return `https://calendar.google.com/calendar/render?${q}`;
}

// Сторінка підписки на календар
function calendarPage() {
  const host = CONFIG.PUBLIC_URL.replace(/^https?:\/\//, '');
  const feedHttps = `${CONFIG.PUBLIC_URL}/calendar.ics`;
  const webcal = `webcal://${host}/calendar.ics`;
  const google = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}`;
  const q = CONFIG.QUEUE_LABEL;
  return `<!doctype html><html lang="uk"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Календар відключень · черга ${q}</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--text:#1d2026;--muted:#5d6470;--accent:#1f6feb;--line:#e3e6eb}
@media (prefers-color-scheme:dark){:root{--bg:#14161a;--card:#1d2026;--text:#e8eaee;--muted:#9aa1ad;--accent:#4c8dff;--line:#2c3038}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:560px;margin:0 auto;padding:24px 16px 40px}h1{font-size:1.4rem;margin:0 0 4px}p{margin:8px 0}
.muted{color:var(--muted);font-size:.92rem}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;margin-top:16px}
h2{font-size:1.1rem;margin:0 0 6px}.btn{display:block;text-align:center;background:var(--accent);color:#fff;text-decoration:none;font-weight:600;padding:12px;border-radius:10px;margin:12px 0 8px}
.btn.alt{background:transparent;color:var(--accent);border:1px solid var(--accent)}
code{display:block;word-break:break-all;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:8px;font-size:.85rem}
ul{padding-left:20px;margin:8px 0}li{margin:4px 0}
</style></head><body><main>
<h1>Календар відключень світла</h1>
<p class="muted">Черга ${q}. Усі відключення за графіком ДТЕК автоматично з'являються у вашому календарі й оновлюються, якщо графік змінюється.</p>

<section class="card">
<h2>iPhone, iPad, Mac</h2>
<a class="btn" href="${webcal}">Підписатися в Календарі</a>
<ul class="muted">
<li>Під час підписки переконайтеся, що вимкнено «Видалити нагадування» (Remove Alerts) — тоді календар нагадає за ${CONFIG.CALENDAR_ALARM_MINUTES} хв до відключення.</li>
<li>Якщо кнопка нічого не робить у Telegram, відкрийте сторінку в Safari.</li>
<li>Оновлення: iPhone перевіряє календар сам; частоту можна змінити в Параметри → Календар → Облікові записи → Отримання нових даних.</li>
</ul>
</section>

<section class="card">
<h2>Google Календар</h2>
<p><b>Варіант 1. Підписка на всі відключення</b></p>
<a class="btn" href="${google}">Додати в Google Календар</a>
<ul class="muted">
<li>Відкривайте на комп'ютері або в браузері: у мобільному застосунку Google підписку додати не можна, але після додавання вона з'явиться й на телефоні.</li>
<li>Google оновлює підписки рідко — інколи раз на кілька годин або на добу. Зміни графіка того ж дня можуть не встигнути.</li>
</ul>
<p><b>Варіант 2. Окремі відключення</b></p>
<p class="muted">У закріпленому пості каналу біля кожного відключення є посилання «Google» — воно додає одну подію. Час точний на момент додавання, але якщо графік зміниться, подію треба оновити вручну.</p>
<p class="muted">Нагадування: Google використовує ваше стандартне сповіщення (зазвичай за 30 хв); змінити його можна в налаштуваннях Google Календаря.</p>
</section>

<section class="card">
<h2>Інший календар</h2>
<p class="muted">Додайте календар за адресою (підписка за URL):</p>
<code>${feedHttps}</code>
</section>
</main></body></html>`;
}

// ---------- тексти ----------

// Кінець рівно о півночі — "24:00" того ж дня; інакше, якщо наступного дня, — з позначкою
const untilLabel = (o) => (isSameKyivDay(o.start, o.end - 1) ? endLabel(o) : `${fmtTime(o.end)} (наступного дня)`);

function warnText(o, nowMs) {
  const until = untilLabel(o);
  // якщо відключення з'явилося в графіку пізно — пишемо реальний залишок часу
  const mins = Math.max(1, Math.min(CONFIG.WARN_MINUTES, Math.round((o.start - nowMs) / 60000)));
  return [
    `⚠️ <b>Через ${mins} хв, о ${fmtTime(o.start)}, за графіком можливе відключення світла.</b>`,
    `💡 Світло має з'явитися о ${until}.`,
    `Черга ${CONFIG.QUEUE_LABEL}`,
  ].join('\n');
}

function lateText(o) {
  const until = untilLabel(o);
  return [
    `⚠️ <b>За оновленим графіком відключення вже триває</b> (з ${fmtTime(o.start)}).`,
    `💡 Світло має з'явитися о ${until}.`,
    `Черга ${CONFIG.QUEUE_LABEL}`,
  ].join('\n');
}

function returnSoonText(o, nowMs) {
  const mins = Math.max(1, Math.round((o.end - nowMs) / 60000));
  return `За поточним графіком світло має повернутись за ${mins} хв.`;
}

function updateText(o) {
  return [
    `🔄 <b>Графік змінився.</b>`,
    `💡 Світло тепер має з'явитися о ${fmtTime(o.end)}.`,
    `Черга ${CONFIG.QUEUE_LABEL}`,
  ].join('\n');
}

function cancelText(row, nowMs) {
  if (nowMs < row.start_ms) {
    return [
      `✅ <b>Відключення о ${fmtTime(row.start_ms)} скасовано.</b>`,
      'За оновленим графіком світло має бути.',
      `Черга ${CONFIG.QUEUE_LABEL}`,
    ].join('\n');
  }
  return [
    '✅ <b>Відключення скасовано за оновленим графіком.</b>',
    "💡 Світло мають увімкнути найближчим часом.",
    `Черга ${CONFIG.QUEUE_LABEL}`,
  ].join('\n');
}

function movedText(row, o) {
  return [
    `🔄 <b>Відключення о ${fmtTime(row.start_ms)} перенесено.</b>`,
    `Новий час: ${fmtTime(o.start)} – ${endLabel(o)}. Попередимо за ${CONFIG.WARN_MINUTES} хв.`,
    `Черга ${CONFIG.QUEUE_LABEL}`,
  ].join('\n');
}

function changedText(o) {
  return [
    '🔄 <b>Графік змінився.</b>',
    `⚠️ Відключення: ${fmtTime(o.start)} – ${endLabel(o)}.`,
    `💡 Світло має з'явитися о ${endLabel(o)}.`,
    `Черга ${CONFIG.QUEUE_LABEL}`,
  ].join('\n');
}

// Рядки з відключеннями дня + посилання в календар
function dayLines(day) {
  const outages = mergeOutages(day.halves);
  if (!outages.length) return ['✅ Відключень не заплановано.'];
  let total = 0;
  const lines = outages.map((o) => {
    total += o.end - o.start;
    return `🔴 <b>${fmtTime(o.start)} – ${endLabel(o)}</b>${o.maybe ? ' (можливо)' : ''} · 📅 ${calLink(o)}`;
  });
  lines.push(`Без світла: ${fmtDuration(total)}`);
  return lines;
}

function tomorrowText(day, isUpdate, mode = null) {
  const note = mode === 'emergency'
    ? '⚠️ Зараз діють аварійні відключення. Графік почне діяти, щойно їх скасують.'
    : null;
  return dayPostText(day, isUpdate ? '🔄 <b>Оновлено графік відключень на завтра</b>' : '📅 <b>Графік відключень на завтра</b>', note);
}

// Актуальний графік на сьогодні (команда /today): минулі відключення закреслені
function todayNowText(day, nowMs) {
  const list = mergeOutages(day.halves);
  let total = 0;
  const lines = list.map((o) => {
    total += o.end - o.start;
    if (o.end <= nowMs) return `▫️ <s>${fmtTime(o.start)} – ${endLabel(o)}</s> (минуло)`;
    const label = o.start <= nowMs ? `зараз – ${endLabel(o)}` : `${fmtTime(o.start)} – ${endLabel(o)}`;
    return `🔴 <b>${label}</b>${o.maybe ? ' (можливо)' : ''} · 📅 ${calLink(o)}`;
  });
  return [
    `📅 <b>Актуальний графік відключень на сьогодні</b> (станом на ${fmtTime(nowMs)})`,
    `<b>${fmtDayUk(day.date)}</b> · черга ${CONFIG.QUEUE_LABEL}`,
    '',
    ...(lines.length ? lines : ['✅ Відключень не заплановано.']),
    ...(lines.length ? [`Усього без світла: ${fmtDuration(total)}`] : []),
    '',
    subscribeLine(),
  ].join('\n');
}

// Графік на сьогодні змінився (у т. ч. заднім числом): що було і що стало
function todayChangedText(day, oldOutages, nowMs) {
  const span = (o) => `${fmtTime(o.start)}–${endLabel(o)}`;
  const now = mergeOutages(day.halves);
  let total = 0;
  const lines = now.map((o) => {
    total += o.end - o.start;
    if (o.end <= nowMs) return `▫️ <s>${fmtTime(o.start)} – ${endLabel(o)}</s> (минуло)`;
    const label = o.start <= nowMs ? `зараз – ${endLabel(o)}` : `${fmtTime(o.start)} – ${endLabel(o)}`;
    return `🔴 <b>${label}</b>${o.maybe ? ' (можливо)' : ''} · 📅 ${calLink(o)}`;
  });
  return [
    `🔄 <b>Графік відключень на сьогодні змінився</b> (о ${fmtTime(nowMs)})`,
    `<b>${fmtDayUk(day.date)}</b> · черга ${CONFIG.QUEUE_LABEL}`,
    '',
    `Було: ${oldOutages.length ? oldOutages.map(span).join(', ') : 'без відключень'}`,
    '',
    '<b>Тепер:</b>',
    ...(lines.length ? lines : ['✅ Відключень не заплановано.']),
    ...(lines.length ? [`Усього без світла: ${fmtDuration(total)}`] : []),
    '',
    subscribeLine(),
  ].join('\n');
}

function dayPostText(day, title, note = null) {
  return [
    title,
    `<b>${fmtDayUk(day.date)}</b> · черга ${CONFIG.QUEUE_LABEL}`,
    '',
    ...dayLines(day),
    ...(note ? ['', note] : []),
    '',
    subscribeLine(),
  ].join('\n');
}

const MODE_BANNER = {
  unscheduled: '⚠️ <b>Зараз відключення не за графіком.</b> Графік може не діяти, доки не з\'явиться світло.',
  emergency: '🚨 <b>У Києві діють аварійні відключення.</b> Графіки зараз не діють.',
};

const emergencyOnText = () => [
  '🚨 <b>У Києві діють аварійні відключення.</b>',
  'Графіки зараз не діють — світло можуть вимкнути без попередження.',
  'Повідомимо, щойно графіки повернуться.',
].join('\n');

function emergencyOffText(today, nowMs) {
  const rest = today ? mergeOutages(today.halves).filter((o) => o.end > nowMs) : null;
  const lines = !today ? [] : rest.length
    ? rest.map((o) => `🔴 <b>${o.start < nowMs ? `зараз – ${endLabel(o)}` : `${fmtTime(o.start)} – ${endLabel(o)}`}</b> · 📅 ${calLink(o)}`)
    : ['✅ Сьогодні відключень за графіком більше немає.'];
  return [
    '✅ <b>Аварійні відключення скасовано — знову діють графіки.</b>',
    ...(today ? ['', `<b>Далі сьогодні</b> · черга ${CONFIG.QUEUE_LABEL}`, ...lines] : []),
  ].join('\n');
}

function pinnedCaption(today, tomorrow, todayDate, tomorrowDate, changedMs, mode = null) {
  return [
    ...(mode && MODE_BANNER[mode] ? [MODE_BANNER[mode], ''] : []),
    `⚡ <b>Графік відключень · черга ${CONFIG.QUEUE_LABEL}</b>`,
    '',
    `<b>Сьогодні · ${fmtDayUk(todayDate, false)}</b>`,
    ...(today ? dayLines(today) : ['❔ Немає даних']),
    '',
    `<b>Завтра · ${fmtDayUk(tomorrowDate, false)}</b>`,
    ...(tomorrow ? dayLines(tomorrow) : ['⏳ Графік ще не опубліковано']),
    '',
    subscribeLine(),
    `🔄 Графік змінювався: ${fmtStamp(changedMs)}`,
    ...(activeSource.channel ? [`🖼 Картинка може бути застарілою: графік у тексті взято з каналу @${activeSource.channel}`] : []),
  ].join('\n');
}

// ---------- Telegram ----------

async function tg(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

async function sendToChannel(env, text, nowMs, { silent = false } = {}) {
  const data = await tg(env, 'sendMessage', {
    chat_id: env.CHANNEL_ID, text, parse_mode: 'HTML', disable_web_page_preview: true,
    disable_notification: silent || isQuiet(nowMs),
  });
  if (!data.ok) throw new Error(`Telegram: ${data.description}`);
  return data.result.message_id;
}

// Пост із графіком: картинка черги з підписом (через IMAGE_REFRESH_MINUTES картинку оновлюємо — кеш GitHub).
// Текстом, якщо графік зараз з каналу (картинки немає), підпис довший за ліміт Telegram або картинку не прийнято.
async function sendSchedulePost(env, text, nowMs) {
  const visible = text.replace(/<[^>]+>/g, '').replace(/&(lt|gt|amp|quot);/g, '_');
  if (!activeSource.base || visible.length > 1024) return sendToChannel(env, text, nowMs);
  const data = await tg(env, 'sendPhoto', {
    chat_id: env.CHANNEL_ID, photo: imageUrl(nowMs), caption: text, parse_mode: 'HTML',
    disable_notification: isQuiet(nowMs),
  });
  if (!data.ok) {
    if (isRateLimited(data)) throw new Error(`Telegram: ${data.description}`);
    console.warn(`sendPhoto: ${data.description} — пост без картинки`);
    return sendToChannel(env, text, nowMs);
  }
  const id = data.result.message_id;
  try {
    await ensureTables(env.DB);
    // попередні пости з графіком не оновлюємо: нова картинка вже не відповідала б їхньому тексту
    await env.DB.batch([
      env.DB.prepare('DELETE FROM img_refresh'),
      env.DB.prepare('INSERT INTO img_refresh (message_id, caption, refresh_at) VALUES (?, ?, ?)')
        .bind(id, text, nowMs + CONFIG.IMAGE_REFRESH_MINUTES * 60000),
    ]);
  } catch (e) {
    console.error('img_refresh:', e.message);
  }
  return id;
}

// Повторне оновлення картинки в пості з графіком (GitHub до 5 хв віддає закешовану стару картинку)
async function refreshPostImages(env, nowMs, log) {
  const { results: due = [] } = await env.DB.prepare('SELECT * FROM img_refresh WHERE refresh_at <= ?').bind(nowMs).all();
  for (const row of due) {
    if (!activeSource.base) { // графік зараз з каналу — картинка основного джерела може не відповідати тексту
      await env.DB.prepare('DELETE FROM img_refresh WHERE message_id = ?').bind(row.message_id).run();
      continue;
    }
    const r = await tg(env, 'editMessageMedia', {
      chat_id: env.CHANNEL_ID, message_id: row.message_id,
      media: { type: 'photo', media: imageUrl(nowMs), caption: row.caption, parse_mode: 'HTML' },
    });
    if (isRateLimited(r)) {
      await env.DB.prepare('UPDATE img_refresh SET refresh_at = ? WHERE message_id = ?').bind(nowMs + 60000, row.message_id).run();
      continue;
    }
    if (!r.ok && !notModified(r) && !isGone(r)) console.warn(`editMessageMedia #${row.message_id}: ${r.description}`);
    await env.DB.prepare('DELETE FROM img_refresh WHERE message_id = ?').bind(row.message_id).run();
    log.push(`post image refreshed #${row.message_id}`);
  }
}

// Службове повідомлення адміну в особисті (помилки не ламають основну роботу)
async function sendAdmin(env, text, extra = {}) {
  if (!env.ADMIN_CHAT_ID) { console.warn('ADMIN_CHAT_ID not set:', text); return; }
  try {
    const r = await tg(env, 'sendMessage', {
      chat_id: env.ADMIN_CHAT_ID, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra,
    });
    if (!r.ok) console.error(`Admin message failed: ${r.description}`);
  } catch (e) {
    console.error('Admin message failed:', e.message);
  }
}

// Картинка — з того джерела, з якого взято графік у цьому циклі (див. loadBestSchedule).
// У каналу картинки немає: новий закріплений пост бере її з основного джерела, а наявний змінює лише підпис.
let activeSource = CONFIG.SOURCES[0];
const imageUrl = (ver) =>
  `${(activeSource.base ? activeSource : CONFIG.SOURCES.find((s) => s.base)).base}/images/${CONFIG.REGION}/gpv-${CONFIG.QUEUE_LABEL.replace('.', '-')}-emergency.png?v=${ver}`;
const dataUrl = (source) => `${source.base}/data/${CONFIG.REGION}.json`;
const isGone = (d) => /message to edit not found|MESSAGE_ID_INVALID|message not found/i.test(d?.description || '');
const notModified = (d) => /message is not modified/i.test(d?.description || '');

// Новий закріплений пост (без сповіщення підписникам)
async function createPinned(env, caption, ver) {
  const sent = await tg(env, 'sendPhoto', {
    chat_id: env.CHANNEL_ID, photo: imageUrl(ver), caption, parse_mode: 'HTML', disable_notification: true,
  });
  if (!sent.ok) throw new Error(`Telegram sendPhoto: ${sent.description}`);
  const id = sent.result.message_id;
  const pin = await tg(env, 'pinChatMessage', { chat_id: env.CHANNEL_ID, message_id: id, disable_notification: true });
  if (!pin.ok) console.error(`pinChatMessage: ${pin.description}`);
  return id;
}

const isRateLimited = (d) => d?.error_code === 429;

// Оновлення картинки й підпису. Повертає: 'ok' | 'gone' | 'caption-only' | 'retry' (Telegram просить зачекати)
async function editPinned(env, messageId, caption, ver) {
  if (!activeSource.base) return editPinnedCaption(env, messageId, caption, 'ok');
  const r = await tg(env, 'editMessageMedia', {
    chat_id: env.CHANNEL_ID, message_id: messageId,
    media: { type: 'photo', media: imageUrl(ver), caption, parse_mode: 'HTML' },
  });
  if (r.ok || notModified(r)) return 'ok';
  if (isGone(r)) return 'gone';
  if (isRateLimited(r)) return 'retry';
  // картинку не вдалося підвантажити — оновлюємо хоча б текст
  console.warn(`editMessageMedia: ${r.description}`);
  return editPinnedCaption(env, messageId, caption, 'caption-only');
}

async function editPinnedCaption(env, messageId, caption, okResult) {
  const c = await tg(env, 'editMessageCaption', {
    chat_id: env.CHANNEL_ID, message_id: messageId, caption, parse_mode: 'HTML',
  });
  if (c.ok || notModified(c)) return okResult;
  if (isGone(c)) return 'gone';
  if (isRateLimited(c)) return 'retry';
  throw new Error(`Telegram editMessageCaption: ${c.description}`);
}

// ---------- основна логіка ----------

let schemaReady = false;

async function ensureTables(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS warnings (start_ms INTEGER PRIMARY KEY, end_ms INTEGER NOT NULL, sent_at INTEGER NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0)'),
    db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS svb_events (msg_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, event_ms INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS power_mode (id INTEGER PRIMARY KEY, mode TEXT NOT NULL, since_ms INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS monitor (id INTEGER PRIMARY KEY, problem TEXT NOT NULL, since_ms INTEGER NOT NULL, alerted INTEGER NOT NULL DEFAULT 0)'),
    db.prepare('CREATE TABLE IF NOT EXISTS day_posts (day TEXT PRIMARY KEY, sig TEXT NOT NULL, posted_at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS cal_events (start_ms INTEGER PRIMARY KEY, end_ms INTEGER NOT NULL, maybe INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL, updated_ms INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS return_notices (end_ms INTEGER PRIMARY KEY, sent_at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS img_refresh (message_id INTEGER PRIMARY KEY, caption TEXT NOT NULL, refresh_at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS pin_state (id INTEGER PRIMARY KEY, message_id INTEGER, sig TEXT NOT NULL, changed_ms INTEGER NOT NULL, refresh_at INTEGER, claimed_ms INTEGER NOT NULL)'),
  ]);
  // міграція зі старої версії: додаємо колонку cancelled (якщо вже є — помилку ігноруємо)
  try {
    await db.prepare('ALTER TABLE warnings ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0').run();
  } catch (_) { /* колонка вже існує */ }
  schemaReady = true;
}

async function loadSchedule(url) {
  const res = await fetch(url, { cf: { cacheTtl: 60 } });
  if (!res.ok) throw new Error(`Data fetch failed: ${res.status}`);
  const text = await res.text();
  // Економія CPU: розбираємо лише розділ "fact" (~20% файлу), без великого тижневого "preset"
  const i = text.indexOf('"fact":'), j = text.indexOf('"preset":');
  if (i > 0 && j > i) {
    try {
      const part = JSON.parse(`{${text.slice(i, j).trim().replace(/,$/, '')}}`);
      const lu = text.slice(0, i).match(/"lastUpdated"\s*:\s*"([^"]*)"/);
      return { fact: part.fact, lastUpdated: lu ? lu[1] : undefined };
    } catch (_) { /* формат змінився — розбираємо файл повністю */ }
  }
  return JSON.parse(text);
}

// ---------- резервне джерело: текстові пости з графіком у Telegram-каналі ----------
// Формат постів (напр. @esvitlo_kyiv_ua):
//   💡Графік відключення світла на завтра / Оновлений графік відключення світла на сьогодні
//   📆Субота, 05.12.2026
//   Група 18: 06:00-09:30, 14:30-20:30
// "Група N" відповідає черзі N.1 у JSON (або N.M, якщо канал пише підчергу).

const SCHED_POST = /графік\S*\s+(\S+\s+){0,2}відключен/i;
const GROUP_LINE = /Груп[аи]\s+(\d+(?:\.\d+)?)\s*[:\-–—]\s*([^\n]*)/gi;
const NO_OUTAGES = /немає|не\s+заплановано|без\s+відключень|світло\s+буде/i;

// Розбір одного поста. Повертає { id, date: {y,m,d}, intervals: [[startMin, endMin], ...] } для нашої черги або null
export function parseSchedulePost(text, postMs, queueLabel = CONFIG.QUEUE_LABEL) {
  if (!SCHED_POST.test(text)) return null;
  const dm = text.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (!dm) return null;
  const date = { y: +dm[3], m: +dm[2], d: +dm[1] };
  // захист від помилок каналу: "на завтра" з датою, що не є завтрашньою відносно часу поста (і навпаки)
  if (Number.isFinite(postMs)) {
    const postDay = dateId(kyivDate(postMs));
    const id = dateId(date);
    const head = text.slice(0, dm.index);
    if (/на\s+завтра/i.test(head) && id !== dateId(addDays(kyivDate(postMs), 1))) return null;
    if (/на\s+сьогодні/i.test(head) && id !== postDay) return null;
    if (id < postDay || id > dateId(addDays(kyivDate(postMs), 1))) return null;
  }
  let lines = 0, intervals = null;
  for (const g of text.matchAll(GROUP_LINE)) {
    lines++;
    const group = g[1];
    if (group !== queueLabel && `${group}.1` !== queueLabel) continue;
    const times = [...g[2].matchAll(/(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})/g)];
    if (!times.length && !NO_OUTAGES.test(g[2])) return null; // рядок нашої черги не розпізнано
    intervals = times.map((t) => [
      Math.floor((+t[1] * 60 + +t[2]) / 30) * 30,
      Math.ceil((+t[3] * 60 + +t[4]) / 30) * 30,
    ]);
  }
  if (lines < 2 || !intervals) return null;
  return { date, intervals };
}

// Інтервали дня → слоти у форматі JSON-джерела ("1".."24": yes/no/first/second)
function intervalsToSlots(intervals) {
  const off = new Array(48).fill(false);
  for (const [a, b] of intervals) for (let i = a / 30; i < Math.min(b / 30, 48); i++) off[i] = true;
  const slots = {};
  for (let h = 0; h < 24; h++) {
    const [x, y] = [off[2 * h], off[2 * h + 1]];
    slots[String(h + 1)] = x && y ? 'no' : x ? 'first' : y ? 'second' : 'yes';
  }
  return slots;
}

// Читає сторінки t.me/s/<канал> до початку вчорашнього дня (не більше 5) і збирає графік у форматі JSON-джерела.
// Для кожної дати береться найновіший пост. dayTimes — час поста, з якого взято кожен день.
async function loadChannelSchedule(channel, nowMs) {
  const today = kyivDate(nowMs);
  const untilMs = kyivWallToUtc(today.y, today.m, today.d, 0) - 12 * 3600000;
  const best = new Map(); // dateId → { id, postMs, parsed }
  let before = null;
  for (let page = 0; page < 5; page++) {
    const res = await fetch(`https://t.me/s/${channel}${before ? `?before=${before}` : ''}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; svitlo-warn)', 'Accept-Language': 'uk,en;q=0.8' },
    });
    if (!res.ok) throw new Error(`t.me/s/${channel}: HTTP ${res.status}`);
    const posts = parseChannelHtml(await res.text(), channel);
    if (!posts.length) {
      if (page === 0) throw new Error(`t.me/s/${channel}: жодного поста не розпізнано`);
      break;
    }
    for (const p of posts) {
      const parsed = parseSchedulePost(p.text, p.date);
      if (!parsed) continue;
      const id = dateId(parsed.date);
      const cur = best.get(id);
      if (!cur || p.id > cur.id) best.set(id, { id: p.id, postMs: p.date, parsed });
    }
    const minId = Math.min(...posts.map((p) => p.id));
    const oldest = Math.min(...posts.filter((p) => p.date).map((p) => p.date));
    if (!Number.isFinite(oldest) || oldest < untilMs || minId <= 1) break;
    before = minId;
  }
  const data = {}, dayTimes = {};
  for (const [id, { postMs, parsed }] of best) {
    if (id < dateId(today)) continue; // минулі дні не потрібні й не повинні робити канал "джерелом"
    const { y, m, d } = parsed.date;
    data[String(kyivWallToUtc(y, m, d, 0) / 1000)] = { [CONFIG.QUEUE]: intervalsToSlots(parsed.intervals) };
    dayTimes[id] = postMs;
  }
  return { json: { lastUpdated: new Date(nowMs).toISOString(), fact: { data } }, dayTimes };
}

// Кеш графіка з каналу (D1, 3 хв): t.me не смикаємо щохвилини, і менше CPU на розбір сторінок
async function loadChannelCached(env, source, nowMs) {
  const key = `chan_sched:${source.channel}:${CONFIG.QUEUE}`;
  if (env?.DB) {
    await ensureTables(env.DB);
    try {
      const c = JSON.parse((await kvGet(env.DB, key)) || 'null');
      if (c && nowMs - c.at < 3 * 60000) return c.v;
    } catch (_) { /* зіпсований кеш — читаємо заново */ }
  }
  const v = await loadChannelSchedule(source.channel, nowMs);
  if (env?.DB) await kvSet(env.DB, key, JSON.stringify({ at: nowMs, v }));
  return v;
}

// "05.12.2026 09:59" (київський час) → UTC мс
function parseKyivStamp(s) {
  const m = String(s || '').match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{1,2}):(\d{2})/);
  return m ? kyivWallToUtc(+m[3], +m[2], +m[1], +m[4] * 60 + +m[5]) : NaN;
}

const activeSources = () => CONFIG.SOURCES.filter((s) => !s.disabled && (!s.regions || s.regions.includes(CONFIG.REGION)));

async function loadSourceEntry(env, source, nowMs, todayId) {
  let json = null, loadError = null, dayTimes = null;
  try {
    if (source.channel) ({ json, dayTimes } = await loadChannelCached(env, source, nowMs));
    else json = await loadSchedule(dataUrl(source));
  } catch (e) {
    loadError = e.message;
  }
  const days = json ? parseDays(json) : [];
  const updated = Date.parse(json?.lastUpdated);
  const hasToday = days.some((d) => d.id === todayId);
  // час останньої зміни даних: у JSON — fact.update (час оновлення графіка ДТЕК), у каналі — час поста
  const stamp = parseKyivStamp(json?.fact?.update);
  const dataMs = Number.isFinite(stamp) ? stamp : Number.isFinite(updated) ? updated : 0;
  let reason = null;
  if (loadError) reason = `не завантажується (${loadError})`;
  else if (!Number.isFinite(updated)) reason = 'немає часу оновлення';
  else if (!source.channel && nowMs - updated > CONFIG.SOURCE_FALLBACK_MINUTES * 60000) reason = `не оновлювалося з ${fmtStamp(updated)}`;
  else if (!hasToday) reason = source.channel ? 'немає поста з графіком на сьогодні' : 'немає графіка на сьогодні';
  return { source, json, loadError, days, dayTimes, dataMs, updated: Number.isFinite(updated) ? updated : 0, hasToday, reason };
}

// Перше свіже JSON-джерело (оновлювалося не пізніше ніж SOURCE_FALLBACK_MINUTES тому, має графік на сьогодні)
// береться повністю, канал тоді не читається. Інакше дні збираються з усіх джерел, що завантажилися:
// кожен день — з пріоритетнішого джерела, якщо інше не має новішої І відмінної версії цього дня.
// Так застаріле основне джерело з тим самим графіком, що й у каналі, лишається основним.
// Повертає { source, json, loadError, days, reasons } — source визначає картинку (у каналу її немає).
async function loadBestSchedule(nowMs, env = null) {
  const todayId = dateId(kyivDate(nowMs));
  const tried = [];
  for (const source of activeSources()) {
    const entry = await loadSourceEntry(env, source, nowMs, todayId);
    if (!entry.reason && !source.channel) return { ...entry, reasons: tried.map((t) => `${t.source.name}: ${t.reason}`) };
    tried.push(entry);
  }
  const reasons = tried.filter((t) => t.reason).map((t) => `${t.source.name}: ${t.reason}`);
  const loaded = tried.filter((t) => t.json);
  if (!loaded.length) return { ...tried[0], loadError: reasons.join('; '), reasons };

  const byDay = new Map();
  for (const t of loaded) {
    for (const d of t.days) {
      const time = t.dayTimes?.[d.id] ?? t.dataMs;
      const cur = byDay.get(d.id);
      if (!cur || (time > cur.time && daySignature(d) !== daySignature(cur.day))) byDay.set(d.id, { day: d, time, entry: t });
    }
  }
  const picks = [...byDay.values()].sort((a, b) => (a.day.id < b.day.id ? -1 : 1));
  const days = picks.map((p) => p.day);
  // головне джерело: канал, якщо з нього взято хоч один день (тоді картинки немає), інакше джерело сьогоднішнього дня
  const fromChannel = picks.find((p) => p.entry.source.channel)?.entry;
  const main = fromChannel || byDay.get(todayId)?.entry || [...loaded].sort((a, b) => b.updated - a.updated)[0];
  const others = reasons.filter((r) => !r.startsWith(`${main.source.name}:`));
  // графік із залученням каналу, що має сьогоднішній день, вважаємо придатним (для сповіщення про перемикання)
  const reason = fromChannel && byDay.has(todayId) ? null : main.reason;
  return { ...main, days, hasToday: byDay.has(todayId), reason, reasons: others };
}

// Дні графіка з найкращого джерела; помилка, якщо жодне не завантажилося
async function loadDays(nowMs, env = null) {
  const picked = await loadBestSchedule(nowMs, env);
  if (!picked.json) throw new Error(picked.loadError);
  activeSource = picked.source; // для картинки в постах поза основним циклом (/today, вимкнення аварійного режиму)
  return picked.days;
}

// Сповіщення адміну, коли змінилося джерело, з якого береться графік
async function noteSourceSwitch(env, picked, log) {
  const prev = await kvGet(env.DB, 'data_source');
  const name = picked.source.name;
  if (prev === name) return;
  await kvSet(env.DB, 'data_source', name);
  log.push(`source: ${prev || '-'} -> ${name}`);
  if (!prev) return; // перший запуск нової версії — без сповіщення
  const isMain = picked.source === CONFIG.SOURCES[0];
  await sendAdmin(env, [
    isMain
      ? `✅ <b>svitlo-warn:</b> графік знову береться з основного джерела ${name}.`
      : `ℹ️ <b>svitlo-warn:</b> графік тепер береться з резервного джерела ${name}.`,
    ...picked.reasons,
  ].join('\n'));
}

// Повертає кількість надісланих у канал повідомлень
// quiet = true: діє режим "не за графіком" — усе відмічаємо в базі, але в канал не пишемо,
// щоб після появи світла не прийшли застарілі повідомлення.
async function handleWarnings(env, days, outages, nowMs, log, quiet = false) {
  const DB = env.DB;
  const warnMs = CONFIG.WARN_MINUTES * 60 * 1000;
  let sent = 0;

  // 1) СПОЧАТКУ: анонсоване відключення зникло з графіка — скасоване або перенесене.
  //    (раніше за попередження, щоб нове відключення не отримало два повідомлення)
  const dayIds = new Set(days.map((d) => d.id));
  const { results: active = [] } = await DB.prepare('SELECT start_ms, end_ms FROM warnings WHERE cancelled = 0 AND end_ms > ?')
    .bind(nowMs).all();
  for (const row of active) {
    if (outages.some((o) => o.start === row.start_ms)) continue;
    // немає даних на цей день (збій джерела) — висновків не робимо
    if (!dayIds.has(dateId(kyivDate(row.start_ms)))) continue;

    const claim = await DB.prepare('UPDATE warnings SET cancelled = 1 WHERE start_ms = ? AND cancelled = 0').bind(row.start_ms).run();
    if (claim.meta.changes !== 1) continue;

    // що стало замість: перекривається зі старим часом або починається не пізніше ніж за 3 год після нього
    const o = outages.find((x) => x.end > nowMs && x.start < row.end_ms && x.end > row.start_ms)
      || outages.find((x) => x.end > nowMs && x.start >= row.start_ms && x.start - row.start_ms <= 3 * 3600000);
    let text;
    if (!o) {
      text = cancelText(row, nowMs);
    } else if (o.start - nowMs > warnMs) {
      text = movedText(row, o); // звичайне попередження прийде пізніше
    } else {
      text = changedText(o);
      // нове відключення вже анонсовано цим повідомленням — окреме попередження не потрібне
      await DB.prepare('INSERT OR REPLACE INTO warnings (start_ms, end_ms, sent_at, cancelled) VALUES (?, ?, ?, 0)')
        .bind(o.start, o.end, nowMs).run();
    }
    try {
      if (quiet) { log.push(`(quiet) change for ${fmtTime(row.start_ms)}`); continue; }
      await sendToChannel(env, text, nowMs);
      sent++;
      log.push(`announced change for ${fmtTime(row.start_ms)}: ${o ? `${fmtTime(o.start)}–${fmtTime(o.end)}` : 'cancelled'}`);
    } catch (e) {
      await DB.prepare('UPDATE warnings SET cancelled = 0 WHERE start_ms = ?').bind(row.start_ms).run();
      throw e;
    }
  }

  // незавершені спроби (виконання обірвалося між "бронюванням" і надсиланням) — через 3 хв дозволяємо повтор
  await DB.prepare('DELETE FROM warnings WHERE sent_at < 0 AND -sent_at < ?').bind(nowMs - 3 * 60000).run();

  for (const o of outages) {
    // 2) попередження: від (start - N хв) до самого початку;
    // 3) запізніле: відключення з'явилося в графіку, коли вже триває (і до кінця ще > 10 хв)
    const inWarnWindow = nowMs >= o.start - warnMs && nowMs < o.start;
    const alreadyRunning = nowMs >= o.start && nowMs < o.end - 10 * 60000;
    if (inWarnWindow || alreadyRunning) {
      // Продовження вже оголошеного відключення: напр. 22:00–00:30 після півночі джерело показує
      // лише "хвіст" 00:00–00:30. Це не нове відключення — попередження не надсилаємо.
      const prev = await DB.prepare('SELECT start_ms, end_ms FROM warnings WHERE cancelled = 0 AND sent_at > 0 AND start_ms < ? AND end_ms >= ? ORDER BY start_ms DESC LIMIT 1')
        .bind(o.start, o.start).first();
      if (prev) {
        const ins = await DB.prepare('INSERT OR IGNORE INTO warnings (start_ms, end_ms, sent_at) VALUES (?, ?, ?)')
          .bind(o.start, Math.max(o.end, prev.end_ms), nowMs).run();
        if (ins.meta.changes === 1 && o.end > prev.end_ms) {
          // хвіст довший, ніж оголошували — уточнюємо час появи світла
          await DB.prepare('UPDATE warnings SET end_ms = ? WHERE start_ms = ?').bind(o.end, prev.start_ms).run();
          if (!quiet) {
            await sendToChannel(env, updateText(o), nowMs);
            sent++;
          }
          log.push(`continuation of ${fmtTime(prev.start_ms)}: end → ${fmtTime(o.end)}`);
        } else if (ins.meta.changes === 1) {
          log.push(`continuation of ${fmtTime(prev.start_ms)} (no message)`);
        }
        continue;
      }
      // атомарно "бронюємо" — захист від дублів; повторно — якщо раніше скасоване відключення повернули
      // sent_at < 0 — заброньовано, але ще не підтверджено надсилання
      let r = await DB.prepare('INSERT OR IGNORE INTO warnings (start_ms, end_ms, sent_at) VALUES (?, ?, ?)')
        .bind(o.start, o.end, -nowMs).run();
      if (r.meta.changes !== 1) {
        r = await DB.prepare('UPDATE warnings SET cancelled = 0, end_ms = ?, sent_at = ? WHERE start_ms = ? AND cancelled = 1')
          .bind(o.end, -nowMs, o.start).run();
      }
      if (r.meta.changes === 1) {
        const confirm = () => DB.prepare('UPDATE warnings SET sent_at = ? WHERE start_ms = ?').bind(nowMs, o.start).run();
        try {
          if (quiet) { await confirm(); log.push(`(quiet) warning ${fmtTime(o.start)}`); continue; }
          await sendToChannel(env, inWarnWindow ? warnText(o, nowMs) : lateText(o), nowMs);
          await confirm();
          sent++;
          log.push(`${inWarnWindow ? 'warned' : 'late notice'} ${fmtTime(o.start)}–${fmtTime(o.end)}`);
        } catch (e) {
          await DB.prepare('DELETE FROM warnings WHERE start_ms = ?').bind(o.start).run();
          throw e;
        }
        continue;
      }
    }
    // 4) змінився час повернення світла для вже анонсованого відключення
    if (nowMs < o.end) {
      const row = await DB.prepare('SELECT end_ms FROM warnings WHERE start_ms = ? AND cancelled = 0').bind(o.start).first();
      if (row && row.end_ms !== o.end) {
        await DB.prepare('UPDATE warnings SET end_ms = ? WHERE start_ms = ?').bind(o.end, o.start).run();
        if (quiet) continue;
        await sendToChannel(env, updateText(o), nowMs);
        sent++;
        log.push(`updated end → ${fmtTime(o.end)}`);
      }
    }
  }
  return sent;
}

// "Світло має повернутись за 30 хв": одне повідомлення на кожен час закінчення відключення.
// Не надсилаємо, коли графіки не діють (аварійний режим або світло зникло не за графіком — quiet),
// коли відключення за графіком закінчується о 24:00 (його часто продовжують на наступну добу),
// для коротких відключень (не довших за саме вікно) і якщо світло фактично не вимикали:
// потрібне підтвердження Світлобота — його останнє повідомлення "світло зникло" не раніше ніж за годину
// до початку відключення (для продовження з минулої доби, що починається о 00:00, — за 12 год).
async function handleReturnNotices(env, outages, nowMs, log, quiet = false) {
  const leadMs = CONFIG.RETURN_WARN_MINUTES * 60000;
  if (!leadMs) return;
  const DB = env.DB;
  for (const o of outages) {
    if (nowMs < o.start || nowMs < o.end - leadMs || nowMs >= o.end - 10 * 60000) continue;
    if (o.end - o.start <= leadMs) continue;
    if (fmtTime(o.end) === '00:00') continue;
    if (quiet) { log.push(`(quiet) return notice ${fmtTime(o.end)} skipped`); continue; }
    const since = o.start - (fmtTime(o.start) === '00:00' ? 12 : 1) * 3600000;
    const svb = await DB.prepare('SELECT kind FROM svb_events WHERE event_ms >= ? AND event_ms <= ? ORDER BY event_ms DESC LIMIT 1')
      .bind(since, nowMs).first();
    if (svb?.kind !== 'off') continue; // світло не вимикали (або вже дали)
    const claim = await DB.prepare('INSERT OR IGNORE INTO return_notices (end_ms, sent_at) VALUES (?, ?)').bind(o.end, nowMs).run();
    if (claim.meta.changes !== 1) continue;
    try {
      await sendToChannel(env, returnSoonText(o, nowMs), nowMs);
      log.push(`return notice ${fmtTime(o.end)}`);
    } catch (e) {
      await DB.prepare('DELETE FROM return_notices WHERE end_ms = ?').bind(o.end).run();
      throw e;
    }
  }
}

// ---------- контроль джерела ----------

async function handleMonitor(env, problem, nowMs, log) {
  const DB = env.DB;
  const row = await DB.prepare('SELECT * FROM monitor WHERE id = 1').first();

  if (!problem) {
    if (row) {
      await DB.prepare('DELETE FROM monitor WHERE id = 1').run();
      if (row.alerted) {
        await sendAdmin(env, '✅ <b>svitlo-warn:</b> дані графіка знову надходять, усе працює.');
        log.push('monitor: recovered');
      }
    }
    return;
  }

  if (!row) {
    await DB.prepare('INSERT OR IGNORE INTO monitor (id, problem, since_ms, alerted) VALUES (1, ?, ?, 0)')
      .bind(problem, nowMs).run();
    return;
  }
  if (row.problem !== problem) {
    await DB.prepare('UPDATE monitor SET problem = ? WHERE id = 1').bind(problem).run();
  }
  if (!row.alerted && nowMs - row.since_ms >= CONFIG.ALERT_AFTER_MINUTES * 60000) {
    const r = await DB.prepare('UPDATE monitor SET alerted = 1 WHERE id = 1 AND alerted = 0').run();
    if (r.meta.changes === 1) {
      await sendAdmin(env, [
        '⚠️ <b>svitlo-warn: проблема з даними графіка</b>',
        problem,
        `Триває з ${fmtStamp(row.since_ms)}. Попередження в каналі можуть не надходити або бути неточними.`,
      ].join('\n'));
      log.push(`monitor: alerted (${problem})`);
    }
  }
}

function detectProblem(json, loadError, days, nowMs) {
  if (loadError) return `Не вдається завантажити графік: ${loadError}`;
  const updated = Date.parse(json?.lastUpdated);
  if (Number.isFinite(updated) && nowMs - updated > CONFIG.STALE_MINUTES * 60000) {
    return `Джерело не оновлювалося з ${fmtStamp(updated)}.`;
  }
  if (!days.some((d) => d.id === dateId(kyivDate(nowMs)))) {
    return 'У джерелі немає графіка на сьогодні для нашої черги.';
  }
  return null;
}

// Відключення дня за збереженим раніше підписом графіка (щоб показати "було / стало")
function outagesFromSig(day, sig) {
  const states = sig.split(',');
  const halves = day.halves.map((h, idx) => {
    const state = states[Math.floor(idx / 2)];
    const pair = HALVES[state] || [false, false];
    const maybe = MAYBE_STATES.has(state);
    return { ...h, off: pair[idx % 2] && (!maybe || CONFIG.TREAT_MAYBE_AS_OFF), maybe: maybe && pair[idx % 2] };
  });
  return mergeOutages(halves);
}

const sameOutages = (a, b) =>
  a.length === b.length && a.every((o, i) => o.start === b[i].start && o.end === b[i].end && o.maybe === b[i].maybe);

// Пости про графік: на завтра (нова публікація / оновлення) і зміни графіка на сьогодні.
// Аварійний режим: зміни графіка на СЬОГОДНІ відкладаємо (графіки офіційно не діють).
// Режим "не за графіком" — публікуємо одразу. Графік на ЗАВТРА публікуємо завжди.
async function handleDayPosts(env, days, nowMs, log, mode = null) {
  const DB = env.DB;
  const todayId = dateId(kyivDate(nowMs));
  const tomorrowId = dateId(addDays(kyivDate(nowMs), 1));

  for (const day of days.filter((d) => d.id === todayId || d.id === tomorrowId)) {
    const isTomorrow = day.id === tomorrowId;
    if (!isTomorrow && mode === 'emergency') continue;
    const sig = daySignature(day);
    let row = await DB.prepare('SELECT sig, posted_at FROM day_posts WHERE day = ?').bind(day.id).first();
    // "~новий<попередній" — публікація розпочата, але не підтверджена (напр. виконання обірвалося).
    // Через 3 хв повторюємо: повертаємо попередню версію графіка, щоб знову побачити зміну й опублікувати її.
    if (row && row.sig.startsWith('~')) {
      if (nowMs - row.posted_at < 3 * 60000) continue;
      const prevSig = row.sig.includes('<') ? row.sig.slice(row.sig.indexOf('<') + 1) : '';
      if (prevSig) {
        await DB.prepare('UPDATE day_posts SET sig = ? WHERE day = ? AND sig = ?').bind(prevSig, day.id, row.sig).run();
        row = { sig: prevSig, posted_at: row.posted_at };
      } else {
        await DB.prepare('DELETE FROM day_posts WHERE day = ? AND sig = ?').bind(day.id, row.sig).run();
        row = null;
      }
      log.push(`day post ${day.id}: retry unconfirmed`);
    }

    if (!row) {
      const willPost = isTomorrow && CONFIG.POST_TOMORROW;
      const r = await DB.prepare('INSERT OR IGNORE INTO day_posts (day, sig, posted_at) VALUES (?, ?, ?)')
        .bind(day.id, willPost ? `~${sig}` : sig, nowMs).run();
      // сьогоднішній графік без попереднього запису лише запам'ятовуємо (напр. одразу після деплою)
      if (r.meta.changes !== 1 || !willPost) continue;
      try {
        await sendSchedulePost(env, tomorrowText(day, false, mode), nowMs);
        await DB.prepare('UPDATE day_posts SET sig = ? WHERE day = ?').bind(sig, day.id).run();
        log.push(`tomorrow posted ${day.id}`);
      } catch (e) {
        await DB.prepare('DELETE FROM day_posts WHERE day = ?').bind(day.id).run();
        throw e;
      }
    } else if (row.sig !== sig) {
      const r = await DB.prepare('UPDATE day_posts SET sig = ?, posted_at = ? WHERE day = ? AND sig = ?')
        .bind(`~${sig}<${row.sig}`, nowMs, day.id, row.sig).run();
      if (r.meta.changes !== 1) continue;
      const confirm = () => DB.prepare('UPDATE day_posts SET sig = ? WHERE day = ?').bind(sig, day.id).run();
      if (isTomorrow && !CONFIG.POST_TOMORROW) { await confirm(); continue; }
      const oldSig = row.sig;
      const oldOutages = outagesFromSig(day, oldSig);
      // змінилися лише деталі, що не впливають на відключення (напр. "можливо" при TREAT_MAYBE_AS_OFF=false)
      if (sameOutages(oldOutages, mergeOutages(day.halves))) { await confirm(); log.push(`${day.id}: signature changed, outages same`); continue; }
      try {
        await sendSchedulePost(env, isTomorrow ? tomorrowText(day, true, mode) : todayChangedText(day, oldOutages, nowMs), nowMs);
        await confirm();
        log.push(`${isTomorrow ? 'tomorrow' : 'today'} updated ${day.id}`);
      } catch (e) {
        await DB.prepare('UPDATE day_posts SET sig = ? WHERE day = ?').bind(row.sig, day.id).run();
        throw e;
      }
    }
  }
}

async function handlePinned(env, days, nowMs, log, mode = null) {
  if (!days.length) return; // збій джерела — нічого не чіпаємо
  const todayDate = kyivDate(nowMs);
  const tomorrowDate = addDays(todayDate, 1);
  const today = days.find((d) => d.id === dateId(todayDate));
  const tomorrow = days.find((d) => d.id === dateId(tomorrowDate));
  const sig = [dateId(todayDate), today ? daySignature(today) : '-', tomorrow ? daySignature(tomorrow) : '-', mode || '',
    activeSource.channel ? 'channel' : ''].join('|');
  const refreshMs = CONFIG.IMAGE_REFRESH_MINUTES * 60000;
  const caption = (changedMs) => pinnedCaption(today, tomorrow, todayDate, tomorrowDate, changedMs, mode);
  const DB = env.DB;

  let row = await DB.prepare('SELECT * FROM pin_state WHERE id = 1').first();

  // незавершене створення (збій посередині) — через 5 хв дозволяємо повторити
  if (row && !row.message_id) {
    if (nowMs - row.claimed_ms < 5 * 60000) return;
    await DB.prepare('DELETE FROM pin_state WHERE id = 1 AND message_id IS NULL').run();
    row = null;
  }

  if (!row) {
    const r = await DB.prepare('INSERT OR IGNORE INTO pin_state (id, message_id, sig, changed_ms, refresh_at, claimed_ms) VALUES (1, NULL, ?, ?, ?, ?)')
      .bind(sig, nowMs, nowMs + refreshMs, nowMs).run();
    if (r.meta.changes !== 1) return;
    try {
      const id = await createPinned(env, caption(nowMs), nowMs);
      await DB.prepare('UPDATE pin_state SET message_id = ? WHERE id = 1').bind(id).run();
      log.push(`pinned post created #${id}`);
    } catch (e) {
      await DB.prepare('DELETE FROM pin_state WHERE id = 1').run();
      throw e;
    }
    return;
  }

  const recreate = async (changedMs) => {
    const id = await createPinned(env, caption(changedMs), nowMs);
    await DB.prepare('UPDATE pin_state SET message_id = ? WHERE id = 1').bind(id).run();
    log.push(`pinned post re-created #${id}`);
  };

  if (row.sig !== sig) {
    // графік змінився: бронюємо зміну і тихо редагуємо пост
    const r = await DB.prepare('UPDATE pin_state SET sig = ?, changed_ms = ?, refresh_at = ? WHERE id = 1 AND sig = ?')
      .bind(sig, nowMs, nowMs + refreshMs, row.sig).run();
    if (r.meta.changes !== 1) return;
    try {
      const res = await editPinned(env, row.message_id, caption(nowMs), nowMs);
      if (res === 'retry') {
        // Telegram просить зачекати — повертаємо попередній стан, наступний запуск (за хвилину) повторить
        await DB.prepare('UPDATE pin_state SET sig = ?, changed_ms = ? WHERE id = 1').bind(row.sig, row.changed_ms).run();
        log.push('pinned post: rate limited, retry next minute');
        return;
      }
      if (res === 'gone') await recreate(nowMs);
      log.push(`pinned post updated (${res})`);
    } catch (e) {
      await DB.prepare('UPDATE pin_state SET sig = ?, changed_ms = ? WHERE id = 1').bind(row.sig, row.changed_ms).run();
      throw e;
    }
  } else if (row.refresh_at && nowMs >= row.refresh_at) {
    // повторне оновлення картинки через кілька хвилин після зміни (GitHub кешує зображення)
    await DB.prepare('UPDATE pin_state SET refresh_at = NULL WHERE id = 1').run();
    const res = await editPinned(env, row.message_id, caption(row.changed_ms), nowMs);
    if (res === 'gone') await recreate(row.changed_ms);
    if (res === 'caption-only' || res === 'retry') {
      await DB.prepare('UPDATE pin_state SET refresh_at = ? WHERE id = 1').bind(nowMs + 5 * 60000).run();
    }
    log.push(`pinned image refreshed (${res})`);
  }
}

// ---------- календар-підписка: синхронізація подій ----------

async function syncCalendar(env, days, nowMs, log) {
  if (!days.length) return; // збій джерела — календар не чіпаємо
  const DB = env.DB;
  const dayIds = days.map((d) => d.id);
  const placeholders = dayIds.map(() => '?').join(',');
  const { results: existing = [] } = await DB.prepare(
    `SELECT start_ms, end_ms, maybe FROM cal_events WHERE day IN (${placeholders})`
  ).bind(...dayIds).all();

  // події зберігаємо по днях (відключення через північ = дві події), щоб після зміни доби не було дублів
  const current = new Map();
  for (const d of days) {
    for (const o of mergeOutages(d.halves)) current.set(o.start, { ...o, day: d.id });
  }

  const ops = [];
  for (const row of existing) {
    const o = current.get(row.start_ms);
    if (!o) {
      ops.push(DB.prepare('DELETE FROM cal_events WHERE start_ms = ?').bind(row.start_ms));
    } else if (o.end !== row.end_ms || Number(o.maybe) !== row.maybe) {
      ops.push(DB.prepare('UPDATE cal_events SET end_ms = ?, maybe = ?, updated_ms = ? WHERE start_ms = ?')
        .bind(o.end, Number(o.maybe), nowMs, o.start));
    }
    current.delete(row.start_ms);
  }
  for (const o of current.values()) {
    ops.push(DB.prepare('INSERT OR REPLACE INTO cal_events (start_ms, end_ms, maybe, day, updated_ms) VALUES (?, ?, ?, ?, ?)')
      .bind(o.start, o.end, Number(o.maybe), o.day, nowMs));
  }
  ops.push(DB.prepare('DELETE FROM cal_events WHERE end_ms < ?').bind(nowMs - (CONFIG.CALENDAR_HISTORY_DAYS + 1) * 86400000));
  await DB.batch(ops);
  if (ops.length > 1) log.push(`calendar: ${ops.length - 1} change(s)`);
}

// ---------- режим "не за графіком" ----------

// Два незалежні режими: 'unscheduled' (id=1, з постів Світлобота) і 'emergency' (id=2, аварійні відключення)
const MODE_ID = { unscheduled: 1, emergency: 2 };
const getModes = async (DB) => {
  const { results = [] } = await DB.prepare('SELECT id, mode, since_ms FROM power_mode').all();
  return Object.fromEntries(results.map((r) => [r.mode, r]));
};
// setMode повертає true, якщо режим щойно увімкнено (а не був увімкнений раніше)
const setMode = async (DB, mode, nowMs) =>
  (await DB.prepare('INSERT OR IGNORE INTO power_mode (id, mode, since_ms) VALUES (?, ?, ?)')
    .bind(MODE_ID[mode], mode, nowMs).run()).meta.changes === 1;
const clearMode = async (DB, mode) =>
  (await DB.prepare('DELETE FROM power_mode WHERE id = ? AND mode = ?').bind(MODE_ID[mode], mode).run()).meta.changes === 1;
const effectiveMode = (modes) => (modes.emergency ? 'emergency' : modes.unscheduled ? 'unscheduled' : null);

async function currentMode(env, nowMs, log) {
  const modes = await getModes(env.DB);
  const u = modes.unscheduled;
  if (u && nowMs - u.since_ms > CONFIG.UNSCHEDULED_MAX_HOURS * 3600000) {
    await clearMode(env.DB, 'unscheduled');
    delete modes.unscheduled;
    await sendAdmin(env, `ℹ️ <b>svitlo-warn:</b> режим «не за графіком» діяв понад ${CONFIG.UNSCHEDULED_MAX_HOURS} год, а Світлобот так і не повідомив про світло. Режим скинуто.`);
    log.push('mode: unscheduled auto-cleared');
  }
  return effectiveMode(modes);
}

// ---------- аварійний режим ----------

async function enterEmergency(env, nowMs, log, by) {
  await ensureTables(env.DB);
  if (!(await setMode(env.DB, 'emergency', nowMs))) return false; // уже діє
  await sendToChannel(env, emergencyOnText(), nowMs);
  log.push(`emergency ON (${by})`);
  return true;
}

async function exitEmergency(env, nowMs, log, by) {
  await ensureTables(env.DB);
  if (!(await clearMode(env.DB, 'emergency'))) return false; // і так не діяв
  let today = null;
  try {
    const days = await loadDays(nowMs, env);
    today = days.find((d) => d.id === dateId(kyivDate(nowMs))) || null;
    // графік на сьогодні вже в цьому повідомленні — окремий пост "оновлено на сьогодні" не потрібен
    if (today) {
      await env.DB.prepare('INSERT OR REPLACE INTO day_posts (day, sig, posted_at) VALUES (?, ?, ?)')
        .bind(today.id, daySignature(today), nowMs).run();
    }
  } catch (e) {
    console.error('exitEmergency schedule:', e.message);
  }
  await (today ? sendSchedulePost : sendToChannel)(env, emergencyOffText(today, nowMs), nowMs);
  log.push(`emergency OFF (${by})`);
  return true;
}

// ---------- підсумки доби ----------

// Час події з першого рядка поста ("🔴 11:09 Світло зникло") на дату публікації;
// якщо вийшло пізніше за публікацію — подія була напередодні (пост після півночі)
function svitlobotEventTime(text, postMs) {
  const m = text.split('\n')[0].match(/(\d{1,2}):(\d{2})/);
  if (!m) return postMs;
  const d = kyivDate(postMs);
  let t = kyivWallToUtc(d.y, d.m, d.d, Number(m[1]) * 60 + Number(m[2]));
  if (t > postMs + 5 * 60000) {
    const p = addDays(d, -1);
    t = kyivWallToUtc(p.y, p.m, p.d, Number(m[1]) * 60 + Number(m[2]));
  }
  return t;
}

const sumMs = (list) => list.reduce((a, o) => a + (o.end - o.start), 0);
function overlapMs(a, b) {
  let t = 0;
  for (const x of a) for (const y of b) t += Math.max(0, Math.min(x.end, y.end) - Math.max(x.start, y.start));
  return t;
}
// Підписи інтервалів: кінець опівночі — "24:00"; обрізаний поточним моментом — "зараз"
const spans = (list, st) => list.map((o) => {
  const end = o.end >= st.midnight ? '24:00' : o.end >= st.dayEnd ? 'зараз' : fmtTime(o.end);
  return `${fmtTime(o.start)}–${end}`;
}).join(', ');

// Підсумки доби date (до untilMs). null — немає жодних даних
async function dailyStats(env, date, untilMs) {
  const DB = env.DB;
  const dayStart = kyivWallToUtc(date.y, date.m, date.d, 0);
  const next = addDays(date, 1);
  const midnight = kyivWallToUtc(next.y, next.m, next.d, 0);
  const dayEnd = Math.min(midnight, untilMs);
  const id = dateId(date);

  // за графіком — з календаря (там зберігається остаточна версія дня, зокрема зміни заднім числом)
  const { results: cal = [] } = await DB.prepare('SELECT start_ms, end_ms FROM cal_events WHERE day = ? ORDER BY start_ms').bind(id).all();
  const known = cal.length > 0 || !!(await DB.prepare('SELECT 1 FROM day_posts WHERE day = ?').bind(id).first());
  const planned = cal.map((r) => ({ start: Math.max(r.start_ms, dayStart), end: Math.min(r.end_ms, dayEnd) })).filter((o) => o.end > o.start);

  // фактично — з постів Світлобота
  const { results: ev = [] } = await DB.prepare('SELECT kind, event_ms FROM svb_events WHERE event_ms < ? AND event_ms >= ? ORDER BY event_ms, msg_id')
    .bind(dayEnd, dayStart - 3 * 86400000).all();
  const before = ev.filter((e) => e.event_ms < dayStart);
  const during = ev.filter((e) => e.event_ms >= dayStart);
  let actual = null;
  if (before.length || during.length) {
    // стан на початок доби: остання подія до півночі; якщо її немає — протилежний першій події доби
    let off = before.length ? before[before.length - 1].kind === 'off' : during[0].kind === 'on';
    let from = dayStart;
    actual = [];
    for (const e of during) {
      if (e.kind === 'off' && !off) { off = true; from = e.event_ms; }
      else if (e.kind === 'on' && off) { off = false; if (e.event_ms > from) actual.push({ start: from, end: e.event_ms }); }
    }
    if (off && dayEnd > from) actual.push({ start: from, end: dayEnd, open: true });
  }
  if (!known && !actual) return null;
  return { date, dayEnd, midnight, planned, actual };
}

function dailyStatsText(st, partial = false) {
  const p = sumMs(st.planned);
  const lines = [
    `📊 <b>${partial ? `Статистика за сьогодні (станом на ${fmtTime(st.dayEnd)})` : 'Підсумки дня'}</b> · ${fmtDayUk(st.date, false)}`,
    `Черга ${CONFIG.QUEUE_LABEL}`,
    '',
    `🗓 За графіком без світла: <b>${p ? fmtDuration(p) : '0 хв'}</b>${p ? ` (${spans(st.planned, st)})` : ''}`,
  ];
  if (!st.actual) {
    lines.push('💡 Фактично: немає даних від Світлобота');
  } else {
    const a = sumMs(st.actual);
    const both = overlapMs(st.actual, st.planned);
    lines.push(`💡 Фактично без світла: <b>${a ? fmtDuration(a) : '0 хв'}</b>${a ? ` (${spans(st.actual, st)})` : ''}`);
    if (p || a) {
      lines.push('');
      lines.push(`✅ Збіглося з графіком: ${fmtDuration(both)}`);
      if (a - both > 0) lines.push(`⚠️ Не за графіком: ${fmtDuration(a - both)}`);
      if (p - both > 0) lines.push(`🔌 За графіком, але світло було: ${fmtDuration(p - both)}`);
    }
  }
  return lines.join('\n');
}

// Після півночі (00:01–00:59) — один раз публікуємо підсумки минулої доби, без звуку
async function handleDailyStats(env, nowMs, log) {
  if (!CONFIG.DAILY_STATS) return;
  const hm = fmtTime(nowMs);
  if (hm < '00:01' || hm > '00:59') return;
  const DB = env.DB;
  const day = addDays(kyivDate(nowMs), -1);
  const key = `stats:${dateId(day)}`;
  const st0 = await kvGet(DB, key);
  if (st0 === 'done') return;
  // спершу резервний збір постів Світлобота за минулу добу (до 00:30), потім підсумки
  if (ownChannelName(env) && hm < '00:30' && (await kvGet(DB, `own_deep:${dateId(day)}`)) !== 'done') return;
  if (st0 && st0.startsWith('~') && nowMs - Number(st0.slice(1)) < 3 * 60000) return; // інша спроба ще триває

  const st = await dailyStats(env, day, Infinity);
  if (!st) { await kvSet(DB, key, 'done'); log.push(`stats ${dateId(day)}: no data`); return; }
  await kvSet(DB, key, `~${nowMs}`);
  try {
    await sendToChannel(env, dailyStatsText(st), nowMs, { silent: true });
    await kvSet(DB, key, 'done');
    log.push(`stats ${dateId(day)} posted`);
  } catch (e) {
    await DB.prepare('DELETE FROM kv WHERE k = ?').bind(key).run();
    throw e;
  }
}

// Відмітити відключення як уже оголошене, нічого не надсилаючи
const DB_claimSilently = (env, o, nowMs) =>
  env.DB.prepare('INSERT OR IGNORE INTO warnings (start_ms, end_ms, sent_at) VALUES (?, ?, ?)').bind(o.start, o.end, nowMs).run();

async function run(env, nowMs) {
  await ensureTables(env.DB);
  const log = [];

  const picked = await loadBestSchedule(nowMs, env);
  const { json, loadError, days } = picked;
  activeSource = picked.source;
  if (json && !picked.reason) await noteSourceSwitch(env, picked, log); // перемикання лише на придатне джерело
  let problem = detectProblem(json, loadError, days, nowMs);
  if (problem && json && picked.reasons.length) problem = [problem, ...picked.reasons].join('\n');
  await handleMonitor(env, problem, nowMs, log);
  if (!json) return { outages: [], log };

  const outages = mergeOutages(days.flatMap((d) => d.halves));
  let mode = await currentMode(env, nowMs, log);
  let quiet = mode !== null;

  // Світло зникло "не за графіком", а оновлений графік тепер покриває це відключення:
  // воно стало плановим — виходимо з режиму. Поточне відключення відмічаємо без повідомлення
  // (про нього скаже пост про зміну графіка: "зараз – 16:00").
  if (mode === 'unscheduled') {
    const since = (await getModes(env.DB)).unscheduled?.since_ms;
    const warnMs = CONFIG.WARN_MINUTES * 60000;
    const covering = since && outages.find((o) => since >= o.start - warnMs && since < o.end && o.end > nowMs);
    if (covering) {
      await DB_claimSilently(env, covering, nowMs);
      await clearMode(env.DB, 'unscheduled');
      log.push(`unscheduled outage now covered by schedule ${fmtTime(covering.start)}–${fmtTime(covering.end)}`);
      mode = await currentMode(env, nowMs, log);
      quiet = mode !== null;
    }
  }

  // кроки незалежні: помилка в одному (напр. Telegram просить зачекати) не блокує решту
  const step = async (name, fn) => {
    try { await fn(); } catch (e) { console.error(`[${name}]`, e.stack || e); }
  };
  await step('warnings', () => handleWarnings(env, days, outages, nowMs, log, quiet));
  await step('return notices', () => handleReturnNotices(env, outages, nowMs, log, quiet));
  await step('day posts', () => handleDayPosts(env, days, nowMs, log, mode));
  if (CONFIG.PINNED_POST) await step('pinned', () => handlePinned(env, days, nowMs, log, mode));
  await step('post images', () => refreshPostImages(env, nowMs, log));
  await step('calendar', () => syncCalendar(env, days, nowMs, log));
  await step('daily stats', () => handleDailyStats(env, nowMs, log));

  const cutoff = nowMs - 3 * 86400000;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM warnings WHERE end_ms < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM day_posts WHERE posted_at < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM svb_events WHERE event_ms < ?').bind(nowMs - 30 * 86400000),
    env.DB.prepare('DELETE FROM return_notices WHERE end_ms < ?').bind(cutoff),
  ]);
  return { outages, log };
}

// Перевірка параметрів посилання календаря: /g/<start>-<end>, /ics/<start>-<end>
function parseEventPath(path) {
  const m = path.match(/^\/(g|ics)\/(\d{13})-(\d{13})$/);
  if (!m) return null;
  const start = Number(m[2]), end = Number(m[3]);
  const now = Date.now();
  if (end <= start || end - start > 48 * 3600000) return null;
  if (Math.abs(start - now) > 30 * 86400000) return null;
  return { kind: m[1], start, end };
}

// ---------- доповнення постів Світлобота ----------

const RE_ON = /Світло\s+з\S{0,2}явилося/i;
const RE_OFF = /Світло\s+зникло/i;
const AUG_MARK = '🗓';
// Наш рядок доповнення (на відміну від рядків самого Світлобота "Очікуємо за графіком…", "Наступне планове…")
const OUR_LINE = new RegExp(`${AUG_MARK} (Очікуємо на світло|Відключення не за графіком|Наступне відключення|Наступних відключень|Сьогодні відключень|Діють аварійні)`);
// Перший рядок поста Світлобота: "🔴 08:45 Світло зникло" / "🟢 09:52 Світло з'явилося"
const SVB_FIRST = /^\D{0,8}(\d{1,2}):(\d{2})\s+Світло\s+(зникло|з\S{0,2}явилося)/i;

function svbKind(text) {
  const m = text.trim().split('\n')[0].match(SVB_FIRST);
  if (!m) return null;
  return /зникло/i.test(m[3]) ? 'off' : 'on';
}

async function recordSvbEvent(env, msgId, text, postMs) {
  const kind = svbKind(text) || (RE_OFF.test(text) ? 'off' : RE_ON.test(text) ? 'on' : null);
  if (!kind) return false;
  await env.DB.prepare('INSERT OR IGNORE INTO svb_events (msg_id, kind, event_ms) VALUES (?, ?, ?)')
    .bind(msgId, kind, svitlobotEventTime(text, postMs)).run();
  return true;
}
// Чи показав Світлобот графік сам: "Очікуємо за графіком/розкладом о 14:00", "Наступне планове: 17:30 - 21:00".
// Формулювання в Світлобота змінюються, тому головна ознака — час (ГГ:ХХ) у будь-якому рядку після першого;
// у старому форматі там лише тривалість ("Воно було 6год 13хв").
function svitlobotShowsSchedule(text) {
  const rest = text.split('\n').slice(1).join('\n');
  return /\d{1,2}:\d{2}/.test(rest) || /за\s+(графіком|розкладом)|планов/i.test(rest);
}

function fmtWhen(ms, refMs) {
  const d = dateId(kyivDate(ms)), ref = dateId(kyivDate(refMs));
  if (d === ref) return '';
  if (d === dateId(addDays(kyivDate(refMs), 1))) return 'завтра ';
  const { m, d: day } = kyivDate(ms);
  return `${day} ${MONTHS[m - 1]} `;
}

// Рядок, який дописуємо до поста: { text, unscheduled }. null — нічого не дописувати.
export function svitlobotLine(kind, eventMs, days, mode = null) {
  const res = (text, unscheduled = false) => ({ text, unscheduled });
  if (mode === 'emergency') {
    return res(kind === 'off'
      ? `${AUG_MARK} Діють аварійні відключення — час увімкнення невідомий`
      : `${AUG_MARK} Діють аварійні відключення — графіки поки не діють`);
  }
  if (!days.length) return null; // джерела немає — краще промовчати
  const outages = mergeOutages(days.flatMap((d) => d.halves));
  const warnMs = CONFIG.WARN_MINUTES * 60000;

  if (kind === 'off') {
    const o = outages.find((x) => eventMs >= x.start - warnMs && eventMs < x.end);
    if (!o) return res(`${AUG_MARK} Відключення не за графіком`, true);
    // кінець рівно о 00:00 наступного дня показуємо як 24:00 цього дня
    const when = fmtWhen(o.end - 1, eventMs);
    return res(`${AUG_MARK} Очікуємо на світло ${when}о ~${endLabel(o)}${o.maybe ? ' (можливе відключення)' : ''}`);
  }

  const next = outages.find((x) => x.start > eventMs);
  if (next) {
    return res(`${AUG_MARK} Наступне відключення: ${fmtWhen(next.start, eventMs)}${fmtTime(next.start)} - ${endLabel(next)}`);
  }
  const tomorrowKnown = days.some((d) => d.id === dateId(addDays(kyivDate(eventMs), 1)));
  return res(tomorrowKnown
    ? `${AUG_MARK} Наступних відключень за графіком немає`
    : `${AUG_MARK} Сьогодні відключень за графіком більше немає`);
}

function isOurChannel(chat, env) {
  const id = String(env.CHANNEL_ID || '');
  if (id.startsWith('@')) return (chat.username || '').toLowerCase() === id.slice(1).toLowerCase();
  return String(chat.id) === id;
}

async function handleWebhook(request, env) {
  if (!env.WEBHOOK_SECRET || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
    return new Response('Forbidden', { status: 403 });
  }
  try {
    const update = await request.json();
    if (update.message || update.callback_query) {
      await handleAdminUpdate(update, env);
      return new Response('ok');
    }
    const post = update.channel_post;
    if (!post?.text || !isOurChannel(post.chat, env)) return new Response('ok');
    await ensureTables(env.DB);
    await kvSet(env.DB, 'wh_last_post', Date.now());

    const kind = RE_OFF.test(post.text) ? 'off' : RE_ON.test(post.text) ? 'on' : null;
    if (!kind) return new Response('ok');

    // фіксуємо подію для щоденної статистики (час — з тексту поста, а не момент публікації)
    await recordSvbEvent(env, post.message_id, post.text, post.date * 1000);
    await kvSet(env.DB, 'wh_last_svb', Date.now());

    // вже доповнено нами (повторна доставка). Світлобот і сам може використовувати 🗓 — тому шукаємо саме наш рядок
    if (OUR_LINE.test(post.text)) return new Response('ok');

    if (Date.now() - post.date * 1000 > 15 * 60000) return new Response('ok'); // старі пости не доповнюємо

    const modes = await getModes(env.DB);
    const days = await loadDays(Date.now(), env);
    const line = svitlobotLine(kind, post.date * 1000, days, modes.emergency ? 'emergency' : null);

    // режим "не за графіком": вмикаємо, коли світло зникло поза графіком; вимикаємо, коли з'явилося
    if (kind === 'on') await clearMode(env.DB, 'unscheduled');
    else if (line?.unscheduled) await setMode(env.DB, 'unscheduled', post.date * 1000);
    else if (line && !modes.emergency) await clearMode(env.DB, 'unscheduled');
    if (!line) return new Response('ok');

    // Світлобот уже показав графік — не дублюємо (крім аварійного режиму: там наш рядок — уточнення)
    const augment = CONFIG.SVITLOBOT_AUGMENT;
    if (augment === false || (augment === 'auto' && !modes.emergency && svitlobotShowsSchedule(post.text))) {
      console.log(`svitlobot ${kind} #${post.message_id}: not augmented (${augment === false ? 'disabled' : 'Svitlobot already shows schedule'})`);
      return new Response('ok');
    }

    const r = await tg(env, 'editMessageText', {
      chat_id: post.chat.id,
      message_id: post.message_id,
      text: `${post.text.replace(/\s+$/, '')}\n${line.text}`,
      ...(post.entities?.length ? { entities: post.entities } : {}),
      link_preview_options: { is_disabled: true },
    });
    if (!r.ok) console.error(`Svitlobot edit failed: ${r.description}`);
    else console.log(`svitlobot ${kind} #${post.message_id}: ${line.text}`);
  } catch (e) {
    console.error('Webhook error:', e.stack || e);
  }
  // завжди 200, щоб Telegram не повторював доставку
  return new Response('ok');
}

// ---------- керування адміном (особисті повідомлення боту) ----------

const ADMIN_HELP = [
  '<b>svitlo-warn — керування</b>',
  '/today — опублікувати в канал актуальний графік на сьогодні',
  '/stats [вчора | РРРР-ММ-ДД] — статистика (лише вам, не в канал)',
  '/poststats РРРР-ММ-ДД — опублікувати підсумки за минулий день у канал (без звуку)',
  '/avariyni — увімкнути аварійний режим (пост у канал)',
  '/grafiky — вимкнути аварійний режим (пост у канал)',
  '/status — поточний стан',
  '/ecoflow — стан зарядної станції',
].join('\n');

const isAdmin = (chatOrUser, env) => env.ADMIN_CHAT_ID && String(chatOrUser?.id) === String(env.ADMIN_CHAT_ID);

async function statusText(env) {
  await ensureTables(env.DB);
  const modes = await getModes(env.DB);
  const line = (m, label) => (modes[m] ? `✅ ${label} — з ${fmtStamp(modes[m].since_ms)}` : `▫️ ${label} — ні`);
  const source = (await kvGet(env.DB, 'data_source')) || '—';
  return ['<b>Стан</b>', line('emergency', 'Аварійний режим'), line('unscheduled', 'Відключення не за графіком'),
    `📡 Джерело графіка — ${source}`].join('\n');
}

async function handleAdminUpdate(update, env) {
  const nowMs = Date.now();
  const log = [];

  if (update.message) {
    const msg = update.message;
    if (msg.chat?.type !== 'private' || !isAdmin(msg.chat, env)) return;
    const cmd = (msg.text || '').trim().split(/[\s@]/)[0].toLowerCase();
    if (cmd === '/avariyni') {
      const done = await enterEmergency(env, nowMs, log, 'command');
      await sendAdmin(env, done ? '🚨 Аварійний режим увімкнено, пост у канал опубліковано.' : 'Аварійний режим уже діє.');
    } else if (cmd === '/grafiky') {
      const done = await exitEmergency(env, nowMs, log, 'command');
      await sendAdmin(env, done ? '✅ Аварійний режим вимкнено, пост у канал опубліковано.' : 'Аварійний режим і так не діяв.');
    } else if (cmd === '/today') {
      const days = await loadDays(nowMs, env);
      const today = days.find((d) => d.id === dateId(kyivDate(nowMs)));
      if (!today) {
        await sendAdmin(env, 'У джерелі зараз немає графіка на сьогодні — нічого не опубліковано.');
      } else {
        await sendSchedulePost(env, todayNowText(today, nowMs), nowMs);
        // цю версію графіка вважаємо опублікованою — щоб не було повторного поста про зміну
        await ensureTables(env.DB);
        await env.DB.prepare('INSERT OR REPLACE INTO day_posts (day, sig, posted_at) VALUES (?, ?, ?)')
          .bind(today.id, daySignature(today), nowMs).run();
        await sendAdmin(env, '📅 Актуальний графік на сьогодні опубліковано в канал.');
      }
    } else if (cmd === '/stats' || cmd === '/poststats') {
      await ensureTables(env.DB);
      const arg = (msg.text || '').trim().split(/\s+/)[1] || '';
      const today = kyivDate(nowMs);
      let date = today;
      if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) { const [y, m, d] = arg.split('-').map(Number); date = { y, m, d }; }
      else if (/^(вчора|yesterday)$/i.test(arg)) date = addDays(today, -1);
      const isToday = dateId(date) === dateId(today);
      if (cmd === '/poststats' && isToday) {
        await sendAdmin(env, 'Вкажіть минулу дату: /poststats 2026-11-14 (за сьогодні підсумки ще не остаточні).');
      } else {
        let syncNote = '';
        try { const r = await syncOwnDay(env, nowMs, date); if (r.skipped) syncNote = `\n\nℹ️ ${r.skipped}`; }
        catch (e) { syncNote = `\n\n⚠️ Резервний збір не вдався: ${e.message}`; }
        const st = await dailyStats(env, date, isToday ? nowMs : Infinity);
        if (!st) {
          await sendAdmin(env, `Немає даних за ${dateId(date)}.${syncNote}`);
        } else if (cmd === '/poststats') {
          await sendToChannel(env, dailyStatsText(st), nowMs, { silent: true });
          await kvSet(env.DB, `stats:${dateId(date)}`, 'done');
          await sendAdmin(env, `📊 Підсумки за ${dateId(date)} опубліковано в канал (без звуку). Старий пост із підсумками, якщо він був, видаліть вручну.${syncNote}`);
        } else {
          await sendAdmin(env, dailyStatsText(st, isToday) + syncNote);
        }
      }
    } else if (cmd === '/ecoflow') {
      try {
        const res = await env.ECOFLOW.fetch('https://ecoflow.internal/report');
        await sendAdmin(env, await res.text());
      } catch (e) {
        await sendAdmin(env, 'Не вдалося отримати дані EcoFlow. Перевірте Service binding ECOFLOW.');
        console.error('EcoFlow:', e.message);
      }
    } else if (cmd === '/status') {
      await sendAdmin(env, await statusText(env));
    } else {
      await sendAdmin(env, ADMIN_HELP);
    }
    if (log.length) console.log(log.join('; '));
    return;
  }

  const cq = update.callback_query;
  if (!isAdmin(cq.from, env)) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Недоступно' });
    return;
  }
  const action = String(cq.data || '');
  let result;
  if (action === 'em:on') result = (await enterEmergency(env, nowMs, log, 'button')) ? '🚨 Аварійний режим увімкнено' : 'Аварійний режим уже діяв';
  else if (action === 'em:off') result = (await exitEmergency(env, nowMs, log, 'button')) ? '✅ Аварійний режим вимкнено' : 'Аварійний режим і так не діяв';
  else result = '🙈 Проігноровано';
  await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: result });
  if (cq.message) {
    await tg(env, 'editMessageText', {
      chat_id: cq.message.chat.id, message_id: cq.message.message_id,
      text: `${cq.message.text}\n\n→ ${result} (${fmtStamp(nowMs)})`,
      ...(cq.message.entities?.length ? { entities: cq.message.entities } : {}),
      link_preview_options: { is_disabled: true },
    });
  }
  if (log.length) console.log(log.join('; '));
}

// ---------- стеження за каналом-джерелом ----------

const decodeHtml = (s) => s
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');

// Пости з публічної сторінки t.me/s/<канал>: [{ id, text }]
export function parseChannelHtml(html, channel) {
  const posts = [];
  const want = String(channel).toLowerCase();
  const parts = html.split('data-post="');
  for (let i = 1; i < parts.length; i++) {
    const head = parts[i].match(/^([^"\/]+)\/(\d+)"/);
    if (!head || head[1].toLowerCase() !== want) continue;
    const id = Number(head[2]);
    // власний текст поста має клас js-message_text; цитата поста, на який відповіли, — js-message_reply_text
    const m = parts[i].match(/<div class="tgme_widget_message_text[^"]*\bjs-message_text\b[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    const dt = parts[i].match(/<time[^>]*datetime="([^"]+)"/);
    if (id && m) posts.push({ id, text: decodeHtml(m[1]).trim(), date: dt ? Date.parse(dt[1]) : null });
  }
  return posts;
}

const L = '[а-яіїєґ\'’ʼ]'; // українська літера (для меж слів)
const KYIV_CITY = new RegExp(`(у|в)\\s+києві|м\\.\\s?київ|місті\\s+києві|столиц|по\\s+києву|київ(?!${L})`, 'i');
const OTHER_REGION = /област|київщин/i;
const EMERG = /(екстрен\S*|аварійн\S*)\s+(відключен|знеструмлен)|графік\S*\s+(\S+\s+){0,4}не\s+діють/i;
const GAV = /(^|[^А-ЯІЇЄҐа-яіїєґ])ГАВ([^А-ЯІЇЄҐа-яіїєґ]|$)/; // "графіки аварійних відключень", лише великими
// Явне скасування аварійних/екстрених відключень
const CANCEL_VERB = '(скасова\\S*|скасува\\S*|завершен\\S*|завершил\\S*|закінчил\\S*|припинен\\S*|припинил\\S*|відмінен\\S*|відмінил\\S*)';
const EMERG_END = new RegExp(
  `${CANCEL_VERB}[^.!\\n]{0,40}(екстрен|аварійн)` +
  `|(екстрен|аварійн)\\S*\\s+(відключен|знеструмлен)\\S*[^.!\\n]{0,40}${CANCEL_VERB}` +
  '|поверн\\S*\\s+(до\\s+)?графік|повертаються\\s+графік' +
  '|знову\\s+(діють|застосовуються)\\s+графік|графік\\S*\\s+(\\S+\\s+){0,4}знову\\s+діють', 'i');
// Непрямі ознаки, що графіки знову діють: канал публікує графік на сьогодні або пише "будуть діяти графіки".
// Заперечення ("графіки НЕ діють") не підходить: слово "не" перед дієсловом виключене.
const SCHED_VERB = '(будуть\\s+діяти|діятимуть|почнуть\\s+діяти|діють|застосовуватимуться|будуть\\s+застосовуватися)';
const SCHEDULES_BACK = new RegExp(
  'графік\\S*\\s+відключен\\S*\\s+(світла\\s+)?на\\s+сьогодні' +
  `|(?<!не\\s)${SCHED_VERB}\\s+(\\S+\\s+){0,2}графік` +
  `|графік\\S*\\s+(?:(?!не\\s)\\S+\\s+){0,4}${SCHED_VERB}`, 'i');
const NOT_FACT = /не\s+прогноз|не\s+плану|можлив|ймовірн|може\s+бути|можуть\s+бути/i;

// 'on' | 'off' | null — лише підказка адміну, рішення за ним
export function classifyPost(text) {
  const t = text.replace(/[’ʼ`]/g, "'").replace(/\s+/g, ' ');
  const aboutKyiv = KYIV_CITY.test(t) || !OTHER_REGION.test(t); // без згадки регіону — канал про Київ
  if (!aboutKyiv) return null;
  if (EMERG_END.test(t)) return 'off';                                   // явне скасування
  if ((EMERG.test(t) || GAV.test(t)) && !NOT_FACT.test(t)) return 'on';  // початок аварійних
  if (SCHEDULES_BACK.test(t)) return 'off';                              // непрямі ознаки повернення графіків
  return null;
}

const kvGet = async (DB, k) => (await DB.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first())?.v ?? null;
const kvSet = (DB, k, v) => DB.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').bind(k, String(v)).run();

// Короткий відбиток тексту (djb2)
function textHash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

async function fetchSourcePosts() {
  const ch = CONFIG.EMERGENCY_SOURCE;
  const res = await fetch(`https://t.me/s/${ch}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; svitlo-warn)', 'Accept-Language': 'uk,en;q=0.8' },
  });
  if (!res.ok) throw new Error(`t.me/s/${ch}: HTTP ${res.status}`);
  const html = await res.text();
  const posts = parseChannelHtml(html, ch);
  if (!posts.length) throw new Error(`t.me/s/${ch}: жодного поста не розпізнано (${html.length} байт)`);
  return posts;
}

async function monitorChannel(env, nowMs) {
  if (!CONFIG.EMERGENCY_SOURCE) return { log: [] }; // стеження за каналом вимкнено
  await ensureTables(env.DB);
  const DB = env.DB;
  const ch = CONFIG.EMERGENCY_SOURCE;
  const log = [];
  await kvSet(DB, 'src_last_run', nowMs);

  // нагадування, якщо аварійний режим діє дуже довго
  const modes = await getModes(DB);
  const em = modes.emergency;
  if (em && nowMs - em.since_ms > CONFIG.EMERGENCY_REMIND_HOURS * 3600000 && (await kvGet(DB, 'em_reminded')) !== String(em.since_ms)) {
    await kvSet(DB, 'em_reminded', em.since_ms);
    await sendAdmin(env, `⏰ Аварійний режим діє з ${fmtStamp(em.since_ms)}. Він ще актуальний?`, {
      reply_markup: { inline_keyboard: [[{ text: '✅ Вимкнути — графіки діють', callback_data: 'em:off' }, { text: 'Ще діє', callback_data: 'em:ignore' }]] },
    });
  }

  let posts;
  try {
    posts = await fetchSourcePosts();
  } catch (e) {
    // кілька збоїв поспіль — повідомляємо адміна (один раз)
    const fails = (Number(await kvGet(DB, 'src_fails')) || 0) + 1;
    await kvSet(DB, 'src_fails', fails);
    if (fails === 3) {
      await sendAdmin(env, `⚠️ <b>svitlo-warn:</b> не вдається перевірити канал @${ch} (3 спроби поспіль): ${e.message}. Пропозиції аварійного режиму не надходитимуть, доки це не мине.`);
    }
    throw e;
  }
  const prevFails = Number(await kvGet(DB, 'src_fails')) || 0;
  if (prevFails) {
    await kvSet(DB, 'src_fails', 0);
    if (prevFails >= 3) await sendAdmin(env, `✅ <b>svitlo-warn:</b> перевірка каналу @${ch} знову працює.`);
  }

  const lastSeen = Number(await kvGet(DB, 'src_last_id')) || 0;
  const maxId = Math.max(...posts.map((p) => p.id));
  // відбитки текстів останніх постів — щоб помітити, якщо канал відредагував уже прочитаний пост
  let seen = {};
  try { seen = JSON.parse((await kvGet(DB, 'src_seen')) || '{}'); } catch (_) { seen = {}; }
  const nextSeen = {};
  for (const p of [...posts].sort((a, b) => b.id - a.id).slice(0, 40)) nextSeen[p.id] = textHash(p.text);
  await kvSet(DB, 'src_last_id', Math.max(maxId, lastSeen));
  await kvSet(DB, 'src_seen', JSON.stringify(nextSeen));
  if (!lastSeen) return { log: [`monitor: initialized at #${maxId}`] }; // перший запуск — історію не розбираємо

  const isEdited = (p) => p.id <= lastSeen && seen[p.id] !== undefined && seen[p.id] !== nextSeen[p.id];
  const fresh = posts.filter((x) => x.id > lastSeen || isEdited(x)).sort((a, b) => a.id - b.id);
  const edited = fresh.filter(isEdited).map((p) => p.id);
  log.push(`monitor ok: ${posts.length} posts, last #${maxId}, new ${fresh.length - edited.length}${edited.length ? `, edited #${edited.join(', #')}` : ''}`);
  for (const p of fresh) {
    const kind = classifyPost(p.text);
    if (!kind) continue;
    // пропонуємо лише те, що змінює поточний стан
    if ((kind === 'on') === !!em) continue;
    const excerpt = p.text.length > 600 ? `${p.text.slice(0, 600)}…` : p.text;
    const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await sendAdmin(env, [
      kind === 'on' ? '🔎 <b>Схоже, у Києві почалися аварійні/екстрені відключення</b>' : '🔎 <b>Схоже, аварійні відключення скасовано — графіки знову діють</b>',
      '',
      `<blockquote>${esc(excerpt)}</blockquote>`,
      `<a href="https://t.me/${ch}/${p.id}">Відкрити пост</a>${isEdited(p) ? ' (пост відредаговано)' : ''}`,
      '',
      kind === 'on' ? 'Увімкнути аварійний режим у каналі?' : 'Вимкнути аварійний режим (графіки знову діють)?',
    ].join('\n'), {
      reply_markup: { inline_keyboard: [[
        kind === 'on'
          ? { text: '🚨 Увімкнути', callback_data: 'em:on' }
          : { text: '✅ Вимкнути', callback_data: 'em:off' },
        { text: 'Ігнорувати', callback_data: 'em:ignore' },
      ]] },
    });
    log.push(`monitor: suggested ${kind} from #${p.id}`);
    break; // одна пропозиція за перевірку — наступні пости того ж змісту не дублюємо
  }
  return { log };
}

// ---------- резервний збір постів Світлобота з публічної сторінки нашого каналу ----------
// Не залежить від вебхука: якщо Telegram не доставив пост (або вебхук зламався), статистика однаково повна.

const ownChannelName = (env) => (String(env.CHANNEL_ID || '').startsWith('@') ? env.CHANNEL_ID.slice(1) : null);

// Читає сторінки t.me/s/<канал> від найновіших, доки не дійде до untilMs або maxPages
async function syncOwnChannel(env, nowMs, { untilMs = 0, maxPages = 1 } = {}) {
  const name = ownChannelName(env);
  if (!name) return { skipped: 'канал приватний (CHANNEL_ID числовий) — резервний збір недоступний' };
  await ensureTables(env.DB);
  let before = null, pages = 0, found = 0, oldest = null;
  while (pages < maxPages) {
    const res = await fetch(`https://t.me/s/${name}${before ? `?before=${before}` : ''}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; svitlo-warn)', 'Accept-Language': 'uk,en;q=0.8' },
    });
    if (!res.ok) throw new Error(`t.me/s/${name}: HTTP ${res.status}`);
    const posts = parseChannelHtml(await res.text(), name);
    pages++;
    if (!posts.length) break;
    const ops = [];
    for (const p of posts) {
      if (!p.date || !svbKind(p.text)) continue;
      ops.push(env.DB.prepare('INSERT OR IGNORE INTO svb_events (msg_id, kind, event_ms) VALUES (?, ?, ?)')
        .bind(p.id, svbKind(p.text), svitlobotEventTime(p.text, p.date)));
    }
    if (ops.length) await env.DB.batch(ops);
    found += ops.length;
    const minId = Math.min(...posts.map((p) => p.id));
    oldest = Math.min(...posts.filter((p) => p.date).map((p) => p.date));
    if (!Number.isFinite(oldest) || oldest < untilMs || minId <= 1) break;
    before = minId;
  }
  await kvSet(env.DB, 'own_sync_at', nowMs);
  return { pages, found, oldest: Number.isFinite(oldest) ? fmtStamp(oldest) : null };
}

// Глибока синхронізація доби date (з запасом 12 год до її початку, щоб знати стан на 00:00)
async function syncOwnDay(env, nowMs, date, maxPages = 6) {
  const dayStart = kyivWallToUtc(date.y, date.m, date.d, 0);
  return syncOwnChannel(env, nowMs, { untilMs: dayStart - 12 * 3600000, maxPages });
}

// Завдання "раз на 5 хвилин": канал новин + резервний збір постів Світлобота
async function monitorJob(env, nowMs) {
  const log = [];
  if (CONFIG.EMERGENCY_SOURCE) {
    try { log.push(...((await monitorChannel(env, nowMs))?.log || [])); } catch (e) { console.error('[monitor]', e.stack || e); }
  }
  try {
    await ensureTables(env.DB);
    const hm = fmtTime(nowMs);
    const yesterday = addDays(kyivDate(nowMs), -1);
    const deepKey = `own_deep:${dateId(yesterday)}`;
    if (CONFIG.DAILY_STATS && hm < '00:30' && (await kvGet(env.DB, deepKey)) !== 'done') {
      // після півночі — повністю добираємо минулу добу перед підсумками
      const r = await syncOwnDay(env, nowMs, yesterday);
      await kvSet(env.DB, deepKey, 'done');
      log.push(`own sync (deep ${dateId(yesterday)}): ${JSON.stringify(r)}`);
    } else {
      const r = await syncOwnChannel(env, nowMs, { maxPages: 1 });
      log.push(`own sync: ${JSON.stringify(r)}`);
    }
  } catch (e) {
    console.error('[own sync]', e.stack || e);
  }
  return { log };
}

// Налаштування зі змінних середовища (Settings → Variables and Secrets) мають перевагу над CONFIG
function applyEnv(env, origin = null) {
  const v = (k) => (typeof env[k] === 'string' ? env[k].trim() : '');
  if (v('QUEUE')) CONFIG.QUEUE_LABEL = v('QUEUE').replace(/^GPV/i, '');
  if (v('REGION')) CONFIG.REGION = v('REGION').toLowerCase();
  if (typeof env.EMERGENCY_SOURCE === 'string') { // '-' або 'none' — не стежити
    const ch = v('EMERGENCY_SOURCE').replace(/^@/, '');
    CONFIG.EMERGENCY_SOURCE = /^(-|none|off)?$/i.test(ch) ? '' : ch;
  }
  if (typeof env.SCHEDULE_CHANNEL === 'string') { // резервний канал з графіком; '-' або 'none' — вимкнути
    const ch = v('SCHEDULE_CHANNEL').replace(/^@/, '');
    const src = CONFIG.SOURCES.find((s) => s.channel !== undefined);
    if (src && /^(-|none|off)?$/i.test(ch)) src.disabled = true;
    else if (src) Object.assign(src, { name: `@${ch}`, channel: ch, regions: null, disabled: false });
  }
  if (v('PUBLIC_URL')) CONFIG.PUBLIC_URL = v('PUBLIC_URL');
  else if (!CONFIG.PUBLIC_URL && origin) CONFIG.PUBLIC_URL = origin; // запасний варіант, лише для HTTP-запитів
  CONFIG.PUBLIC_URL = CONFIG.PUBLIC_URL.replace(/\/+$/, '');
  CONFIG.QUEUE = `GPV${CONFIG.QUEUE_LABEL}`;
}

export default {
  async scheduled(event, env, ctx) {
    applyEnv(env);
    if (!CONFIG.PUBLIC_URL) console.warn('PUBLIC_URL не задано: посилання на календар у постах не працюватимуть');
    // основний тригер — щохвилинний ("* * * * *" або "*/1 * * * *"); будь-який інший — перевірка каналу-джерела
    const everyMinute = /^(\*|\*\/1|0\/1)\s+\*\s+\*\s+\*\s+\*$/.test(String(event.cron || '').trim());
    let job = everyMinute ? run : monitorJob;
    if (!everyMinute) {
      await ensureTables(env.DB);
      await kvSet(env.DB, 'src_dedicated_run', event.scheduledTime);
    } else if (new Date(event.scheduledTime).getUTCMinutes() % 5 === 2) {
      // резерв: якщо окремий тригер перевірки каналу не спрацьовує > 6 хв, перевіряємо канал у цю хвилину
      await ensureTables(env.DB);
      const dedicated = Number(await kvGet(env.DB, 'src_dedicated_run')) || 0;
      if (event.scheduledTime - dedicated > 6 * 60000) job = monitorJob;
    }
    ctx.waitUntil(job(env, event.scheduledTime).then(
      (r) => r.log.length && console.log(r.log.join('; ')),
      (e) => console.error(e.stack || e),
    ));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    applyEnv(env, url.origin);

    // вебхук Telegram (пости Світлобота)
    if (url.pathname === '/tg-webhook' && request.method === 'POST') return handleWebhook(request, env);

    // ручний запуск одного циклу (резерв, якщо Cron Triggers не спрацьовують; можна викликати зовнішнім планувальником)
    if (url.pathname === '/tick') {
      const key = env.TICK_KEY || env.WEBHOOK_SECRET;
      if (!key || url.searchParams.get('key') !== key) return new Response('Forbidden', { status: 403 });
      const now = Date.now();
      const minute = new Date(now).getUTCMinutes();
      try {
        // кожна 5-та хвилина (як резервна перевірка) — канал-джерело, інакше — основна робота
        const doMonitor = minute % 5 === 2;
        const result = doMonitor ? await monitorJob(env, now) : await run(env, now);
        return new Response(JSON.stringify({ ok: true, job: doMonitor ? 'monitor' : 'run', log: result?.log || [] }, null, 2),
          { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
    }

    // діагностика стеження за каналом-джерелом (нічого не надсилає)
    if (url.pathname === '/monitor') {
      const body = { source: CONFIG.EMERGENCY_SOURCE, monitorCron: CONFIG.MONITOR_CRON };
      try {
        await ensureTables(env.DB);
        const lastRun = Number(await kvGet(env.DB, 'src_last_run')) || 0;
        body.lastMonitorRun = lastRun ? fmtStamp(lastRun) : 'ще жодного разу — зачекайте до 5 хв';
        const dedicated = Number(await kvGet(env.DB, 'src_dedicated_run')) || 0;
        body.monitorTrigger = dedicated && Date.now() - dedicated < 6 * 60000
          ? 'окремий Cron Trigger'
          : 'резервна перевірка через основний тригер (окремий тригер не спрацьовує)';
        body.lastCheckedPostId = Number(await kvGet(env.DB, 'src_last_id')) || null;
        body.failsInARow = Number(await kvGet(env.DB, 'src_fails')) || 0;
        body.modes = Object.keys(await getModes(env.DB));
        const { results: dp = [] } = await env.DB.prepare('SELECT day, sig, posted_at FROM day_posts ORDER BY day DESC LIMIT 3').all();
        const ev = await env.DB.prepare('SELECT COUNT(*) AS n, MAX(event_ms) AS last FROM svb_events WHERE event_ms > ?').bind(Date.now() - 86400000).first();
        const ts = async (k) => { const v = Number(await kvGet(env.DB, k)) || 0; return v ? fmtStamp(v) : 'ніколи'; };
        body.svitlobot = {
          eventsLast24h: ev?.n || 0,
          lastEvent: ev?.last ? fmtStamp(ev.last) : null,
          webhookLastChannelPost: await ts('wh_last_post'),
          webhookLastSvitlobotPost: await ts('wh_last_svb'),
          backupSyncLast: await ts('own_sync_at'),
          backupSource: ownChannelName(env) ? `t.me/s/${ownChannelName(env)}` : 'недоступний (приватний канал)',
        };
        body.dayPosts = dp.map((r) => ({
          day: r.day,
          state: r.sig.startsWith('~') ? 'публікація не підтверджена' : 'опубліковано / відомо',
          at: fmtStamp(r.posted_at),
        }));
        const posts = await fetchSourcePosts();
        body.fetched = 'ok';
        body.posts = posts.sort((a, b) => b.id - a.id).slice(0, 10).map((p) => ({
          id: p.id, verdict: classifyPost(p.text), text: p.text.slice(0, 140),
        }));
      } catch (e) {
        body.fetched = `error: ${e.message}`;
      }
      return new Response(JSON.stringify(body, null, 2), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    }

    // календар-підписка та сторінка з інструкцією
    if (url.pathname === '/calendar.ics') {
      await ensureTables(env.DB);
      const { results = [] } = await env.DB.prepare('SELECT * FROM cal_events WHERE end_ms > ? ORDER BY start_ms')
        .bind(Date.now() - CONFIG.CALENDAR_HISTORY_DAYS * 86400000).all();
      return new Response(icsFeed(results), {
        headers: {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': 'inline; filename="svitlo.ics"',
          'Cache-Control': 'public, max-age=300',
        },
      });
    }
    if (url.pathname === '/calendar') {
      return new Response(calendarPage(), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    // посилання "додати в календар" для однієї події
    if (url.pathname !== '/') {
      const ev = parseEventPath(url.pathname);
      if (!ev) return new Response('Not found', { status: 404 });
      if (ev.kind === 'g') return Response.redirect(googleCalendarUrl(ev.start, ev.end), 302);
      return new Response(icsFile(ev.start, ev.end), {
        headers: {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': `inline; filename="svitlo-${kyivDate(ev.start).d}-${fmtTime(ev.start).replace(':', '')}.ics"`,
        },
      });
    }

    // діагностика: розібраний графік (нічого не надсилає)
    try {
      const now = Date.now();
      const picked = await loadBestSchedule(now, env);
      if (!picked.json) throw new Error(picked.loadError);
      const { days } = picked;
      activeSource = picked.source;
      const outages = mergeOutages(days.flatMap((d) => d.halves));
      const todayDate = kyivDate(now), tomorrowDate = addDays(todayDate, 1);
      const today = days.find((d) => d.id === dateId(todayDate));
      const tomorrow = days.find((d) => d.id === dateId(tomorrowDate));
      const body = {
        queue: CONFIG.QUEUE,
        source: picked.source.name,
        sourceUpdated: picked.updated ? fmtStamp(picked.updated) : null,
        skippedSources: picked.reasons,
        now: fmtTime(now),
        upcoming: outages.filter((o) => o.end > now).map((o) => ({
          from: fmtTime(o.start), to: endLabel(o),
          warnAt: fmtTime(o.start - CONFIG.WARN_MINUTES * 60000), maybe: o.maybe,
        })),
        pinnedCaption: pinnedCaption(today, tomorrow, todayDate, tomorrowDate, now).replace(/<[^>]+>/g, ''),
      };
      return new Response(JSON.stringify(body, null, 2), {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    } catch (e) {
      return new Response('Error: ' + e.message, { status: 500 });
    }
  },
};