// svitlo-ecoflow: стежить за світлом через EcoFlow Delta 2 і пише адміну в Telegram.
// Окремий Cloudflare Worker, запуск щохвилини. Працює поруч зі svitlo-warn і через того самого бота:
// лише надсилає повідомлення, вебхук бота не змінює і сам у канал не пише.
// Якщо задано SVITLOBOT_KEY, щохвилини сигналить Світлоботу, поки на вході станції є напруга.
//
// Змінні (Settings -> Variables and Secrets):
//   Secret  ECOFLOW_ACCESS_KEY, ECOFLOW_SECRET_KEY   ключі з developer-eu.ecoflow.com
//   Secret  BOT_TOKEN                                той самий токен, що й у svitlo-warn
//   Text    ADMIN_CHAT_ID                            той самий особистий id, що й у svitlo-warn
//   Secret  CHECK_KEY                                довгий випадковий ключ для сторінки перевірки
//   Secret  SVITLOBOT_KEY                            ключ каналу Світлобота; без нього сигнал не надсилається
//   Text    AUTO_CHARGE                              максимум потужності зарядки, Вт (200-1500); без неї зарядкою не керуємо
//   Text    ECOFLOW_SN                               серійний номер, лише якщо станцій кілька
// Прив'язки D1 (Bindings):
//   DB            окрема база цього воркера
//   SCHEDULE_DB   (необов'язково) база svitlo-warn, звідси лише читаємо графік відключень
// Команда /ecoflow: svitlo-warn звертається сюди через Service binding, див. report().

import { connect } from "cloudflare:sockets";

// ---------- Тексти й налаштування ----------

const TEXT = {
  start: (r) => `🤖 EcoFlow: стежу за світлом. Зараз ${r.grid ? "світло є" : "світла немає"}.\n${battery(r)}`,
  off: (r, at) => `🔴 EcoFlow: світла немає з ${clock(at)}\n${battery(r)}`,
  on: (r, at, dur) => `🟢 EcoFlow: світло з'явилося о ${clock(at)}${dur ? `\nНе було ${dur}` : ""}\n${battery(r)}`,
  offline: "⚪️ EcoFlow: станція не в мережі. Або зник інтернет, або вона розрядилася. Чи є світло, зараз не видно.",
  stale: "⚪️ EcoFlow: дані станції давно не змінюються, статус світла може бути хибним. Відкрийте застосунок EcoFlow на хвилину.",
  failed: (e) => `⚪️ EcoFlow: не отримую даних. ${e}`,
  restored: "⚪️ EcoFlow: зв'язок зі станцією відновлено.",
  low: (r, plan) => lines("🪫 EcoFlow: низький заряд", battery(r),
    r.minSoc > 0 && `Станція вимкне розетки на ${r.minSoc}%`, plan),
  heavy: (r, min) => `🔌 EcoFlow: велике навантаження, ${r.outWatts} Вт`
    + (min ? `\nЯкщо не зменшити, заряду вистачить приблизно на ${duration(min * MINUTE)}` : ""),
  charge: (r, now, plan) => lines(
    `🔋 EcoFlow: зараз ${r.soc}%, до ${r.maxSoc}% зарядиться приблизно за ${duration(r.toFull * MINUTE)} (о ${clock(now + r.toFull * MINUTE)})`, plan),
  notCharging: (r) => `⚠️ EcoFlow: світло є, але станція, схоже, не заряджається. На вході ${r.acIn} Вт, навантаження ${r.outWatts} Вт, заряд ${r.soc}%.`,
  autoSet: (r, plan) => `🔧 EcoFlow: потужність зарядки ${plan.watts} Вт (було ${r.chargeWatts}). ${plan.reason}. Заряд ${r.soc}%.`,
  autoManual: (r) => `🔧 EcoFlow: потужність зарядки змінено вручну, ${r.chargeWatts} Вт. До наступного відключення її не чіпаю.`,
  autoFailed: (r, watts) => `⚠️ EcoFlow: станція не прийняла потужність зарядки ${watts} Вт, лишилося ${r.chargeWatts} Вт. Перевірте в застосунку.`,
  pingFailed: (e) => `⚪️ EcoFlow: Світлобот не приймає сигнал. ${e}`,
  pingRestored: "⚪️ EcoFlow: Світлобот знову приймає сигнал.",
};

const GRID_VOLTS = 100;   // вище цієї напруги на вході вважаємо, що світло є
const CONFIRM = 2;        // скільки перевірок поспіль мають підтвердити зміну
const OFFLINE_RUNS = 5;   // хвилин без зв'язку зі станцією до попередження
const FAILED_RUNS = 10;   // хвилин помилок API до попередження
const STALE_RUNS = 20;    // хвилин незмінних даних до попередження
const LOW_LEVELS = [20, 10];  // на яких відсотках заряду попереджати
const HEAVY_WATTS = 700;      // від якого навантаження попереджати, коли світла немає
const HEAVY_REPEAT_MIN = 30;  // не повторювати це попередження частіше, хвилин
const CHARGE_AFTER_RUNS = 5;  // через скільки хвилин після появи світла прогнозувати зарядку
const CHARGE_DEFAULT_W = 1300; // якщо в AUTO_CHARGE не число
const CHARGE_LIMITS_W = [200, 1500]; // межі потужності зарядки Delta 2
const CHARGE_FAST_BELOW = 50; // нижче цього заряду, %, завжди заряджати на максимумі
const CHARGE_RESERVE_MIN = 60; // за скільки хвилин до відключення станція має бути повною
const CHARGE_LOWER_MIN = 30;  // не зменшувати потужність частіше, хвилин
const EFFICIENCY = 0.85;      // частка ємності, яка доходить до розеток
const WINDOW_MIN = 360;       // за скільки останніх хвилин відключення оцінювати фактичний розряд
const TRUST_PERCENT = 20;     // після скількох відсотків розряду повністю довіряти виміряному
const LOG_DAYS = 90;          // скільки днів зберігати щохвилинні показники
const SUMMARY_HOUR = 9;       // о котрій годині 1 числа надсилати підсумки місяця
const MINUTE = 60000;
const PING_AT_MS = 25000; // секунда хвилини для сигналу Світлоботу, щоб інтервал був рівним
const MQTT_WAIT_MS = 15000;
const TIME_ZONE = "Europe/Kiev";
const SVITLOBOT = "https://api.svitlobot.in.ua";
const ECOFLOW = "https://api-e.ecoflow.com";

// ---------- Точки входу ----------

export default {
  async scheduled(event, env) {
    await tick(env, event.scheduledTime);
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    // Таке ім'я хоста можливе лише через Service binding, з інтернету сюди не потрапити.
    if (url.hostname === "ecoflow.internal") return new Response(await report(env));

    const q = url.searchParams;
    if (!env.CHECK_KEY || q.get("key") !== env.CHECK_KEY) {
      return new Response("Not found", { status: 404 });
    }
    return new Response(await check(env, q), {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};

// ---------- Основна логіка ----------

async function tick(env, startedAt) {
  const s = await loadState(env);
  let lightSeen = false;
  try {
    const r = await readStation(env);
    // EcoFlow може віддавати старий знімок замість свіжих даних.
    r.frozen = r.online && r.messages === 0 && r.fingerprint === s.fingerprint;
    lightSeen = r.online && r.grid && !r.frozen;
    if (r.online && !r.frozen) {
      await attemptQuietly("журнал", () => writeLog(env, r, Date.now()));
      await attemptQuietly("власний прогноз", () => ownForecast(env, s, r, Date.now()));
    }
    await step(env, s, r);
    remember(s, r);
    if (r.online && !r.frozen && s.grid === r.grid) await notices(env, s, r);
  } catch (e) {
    // Сюди потрапляють збої EcoFlow і Telegram. Стан світла не змінюємо.
    console.error(e.message);
    s.failRuns = (s.failRuns ?? 0) + 1;
    if (s.failRuns === FAILED_RUNS) {
      await warn(env, s, TEXT.failed(e.message));
    }
  }
  await attemptQuietly("підсумки місяця", () => monthly(env, s, Date.now()));
  await saveState(env, s);

  if (env.SVITLOBOT_KEY && lightSeen) {
    await signal(env, s, startedAt);
    await saveState(env, s);
  }
}

async function step(env, s, r) {
  s.failRuns = 0;

  if (!r.online) {
    s.offlineRuns = (s.offlineRuns ?? 0) + 1;
    if (s.offlineRuns === OFFLINE_RUNS) await warn(env, s, TEXT.offline);
    return;
  }
  s.offlineRuns = 0;

  s.staleRuns = r.frozen ? (s.staleRuns ?? 0) + 1 : 0;
  s.fingerprint = r.fingerprint;
  if (s.staleRuns === STALE_RUNS) await warn(env, s, TEXT.stale);
  if (s.staleRuns >= STALE_RUNS) return;

  if (s.warned) {
    await telegram(env, TEXT.restored);
    s.warned = false;
  }

  if (s.grid === undefined) {
    await telegram(env, TEXT.start(r));
    s.grid = r.grid;
    return;
  }

  if (r.grid === s.grid) {
    s.pending = null;
    return;
  }
  if (r.frozen) return; // старий знімок не може підтвердити зміну

  s.pending ??= { at: Date.now(), count: 0 };
  s.pending.count += 1;
  if (s.pending.count < CONFIRM) return;

  // Якщо Telegram не відповість, стан не зміниться і спроба повториться за хвилину.
  const at = s.pending.at;
  if (r.grid) {
    await telegram(env, TEXT.on(r, at, s.offAt ? duration(at - s.offAt) : ""));
    if (s.offAt) {
      await env.DB.prepare("INSERT INTO outages (off_at, on_at) VALUES (?, ?)")
        .bind(new Date(s.offAt).toISOString(), new Date(at).toISOString()).run();
    }
    s.offAt = null;
    s.chargeRuns = 0;
  } else {
    await telegram(env, TEXT.off(r, at));
    s.offAt = at;
  }
  s.grid = r.grid;
  s.pending = null;
}

async function warn(env, s, text) {
  s.warned = true;
  try {
    await telegram(env, text);
  } catch (e) {
    console.error(e.message);
  }
}

// ---------- Додаткові сповіщення ----------

async function attemptQuietly(name, fn) {
  try {
    return await fn();
  } catch (e) {
    console.error(`${name}: ${e.message}`);
    return null;
  }
}

// Останні показники для команди /ecoflow і підсумків місяця.
function remember(s, r) {
  if (!r.online || r.frozen) return;
  const { fingerprint, messages, mqttError, frozen, sn, ...values } = r;
  s.last = { at: Date.now(), ...values };
}

// Кроки незалежні: помилка в одному не блокує решту, а позначка «надіслано» ставиться після відправки.
async function notices(env, s, r) {
  const now = Date.now();
  await attemptQuietly("низький заряд", () => lowBattery(env, s, r, now));
  await attemptQuietly("навантаження", () => heavyLoad(env, s, r, now));
  await attemptQuietly("прогноз зарядки", () => chargeForecast(env, s, r, now));
  await attemptQuietly("керування зарядкою", () => autoCharge(env, s, r, now));
}

async function lowBattery(env, s, r, now) {
  if (r.grid) {
    s.lowSent = null;
    return;
  }
  // Якщо станція налаштована вимикатися раніше нуля, попереджаємо відповідно раніше.
  const levels = LOW_LEVELS.map((level, i) => Math.max(level, r.minSoc + (i === 0 ? 10 : 5)));
  const level = levels.filter((l) => r.soc <= l).pop();
  if (level === undefined || (s.lowSent != null && s.lowSent <= level)) return;
  await telegram(env, TEXT.low(r, returnLine(await schedule(env, now))));
  s.lowSent = level;
}

async function heavyLoad(env, s, r, now) {
  if (r.grid || !(r.outWatts >= HEAVY_WATTS)) return;
  if (s.heavyAt && now - s.heavyAt < HEAVY_REPEAT_MIN * MINUTE) return;
  await telegram(env, TEXT.heavy(r, minutesAtLoad(r)));
  s.heavyAt = now;
}

// ---------- Журнал і власний прогноз ----------

// Стовпці журналу. Лічильники енергії (Вт·год) і залишок ємності (мА·год) станція накопичує сама,
// тому вони враховують і короткі стрибки навантаження між щохвилинними перевірками.
const LOG_COLUMNS = {
  grid: (r) => Number(r.grid),
  soc: (r) => r.exact.soc,
  soc_main: (r) => r.exact.main,
  soc_extra: (r) => r.exact.extra,
  load: (r) => r.outWatts,
  extra_out: (r) => r.extraOut,
  vol_main: (r) => r.exact.volMain,
  vol_extra: (r) => r.exact.volExtra,
  temp_main: (r) => r.mainTemp,
  temp_extra: (r) => r.extraTemp,
  station_min: (r) => r.remain,
  ac_out_wh: (r) => r.counters.acOut,
  dc_out_wh: (r) => r.counters.dcOut,
  ac_in_wh: (r) => r.counters.acIn,
  cap_main: (r) => r.exact.capMain,
  cap_extra: (r) => r.exact.capExtra,
  ac_in: (r) => r.acIn,
  extra_in: (r) => r.extraIn,
  charge_set: (r) => r.chargeWatts,
};

async function writeLog(env, r, now) {
  const names = Object.keys(LOG_COLUMNS);
  const values = Object.values(LOG_COLUMNS).map((get) => get(r) ?? null);
  const write = () => env.DB.batch([
    env.DB.prepare(`INSERT OR REPLACE INTO readings (at, ${names.join(", ")}) VALUES (?${", ?".repeat(names.length)})`)
      .bind(now, ...values),
    env.DB.prepare("DELETE FROM readings WHERE at < ?").bind(now - LOG_DAYS * 24 * 60 * MINUTE),
  ]);
  try {
    await write();
  } catch {
    await addLogColumns(env); // таблиця від попередньої версії
    await write();
  }
}

async function addLogColumns(env) {
  const { results } = await env.DB.prepare("PRAGMA table_info(readings)").all();
  const have = new Set(results.map((c) => c.name));
  for (const name of Object.keys(LOG_COLUMNS)) {
    if (!have.has(name)) await env.DB.prepare(`ALTER TABLE readings ADD COLUMN ${name} REAL`).run();
  }
}

// Скільки Вт·год станція насправді віддає на 1% заряду. Починаємо від ємності батарей і звичайних втрат,
// а що глибший розряд, то більше довіряємо виміряному: перші відсотки заряду станція показує неточно.
async function ownForecast(env, s, r, now) {
  delete s.whPerPercent; // залишок попередньої версії
  if (r.grid) {
    // Відключення скінчилося: його ККД трохи уточнює початковий прогноз для наступного.
    if (s.effNow) s.eff = 0.7 * (s.eff ?? EFFICIENCY) + 0.3 * s.effNow;
    s.effNow = null;
    return;
  }
  if (!r.capacityWh) return;
  const { results } = await env.DB.prepare("SELECT at, grid, soc, load FROM readings WHERE at > ? ORDER BY at")
    .bind(now - WINDOW_MIN * MINUTE).all();

  // Беремо лише безперервний відрізок поточного відключення.
  let from = results.length - 1;
  while (from > 0 && !results[from - 1].grid && results[from].at - results[from - 1].at <= 5 * MINUTE) from -= 1;
  const rows = results.slice(from);
  let wh = 0;
  for (let i = 1; i < rows.length; i += 1) {
    wh += (rows[i].load + rows[i - 1].load) / 2 * (rows[i].at - rows[i - 1].at) / (60 * MINUTE);
  }
  const used = rows[0].soc - rows.at(-1).soc;

  const full = r.capacityWh / 100;
  let eff = s.eff ?? EFFICIENCY;
  if (used >= 3 && wh > 0) {
    const measured = Math.min(0.95, Math.max(0.5, wh / used / full));
    const trust = Math.min(1, used / TRUST_PERCENT);
    eff += (measured - eff) * trust;
    if (trust === 1) s.effNow = measured;
  }

  r.whPerPercent = full * eff;
  const recent = rows.slice(-5);
  const load = recent.reduce((sum, x) => sum + x.load, 0) / recent.length;
  if (load >= 20) r.own = Math.max(1, Math.round((r.exact.soc - r.minSoc) * r.whPerPercent / load * 60));
}

// Прогноз самої станції реагує на стрибок навантаження із запізненням, тому рахуємо від ємності.
function minutesAtLoad(r) {
  if (r.whPerPercent) return Math.round(Math.max(0, r.exact.soc - r.minSoc) * r.whPerPercent / r.outWatts * 60);
  if (!r.capacityWh) return r.remain;
  const wh = r.capacityWh * Math.max(0, r.soc - r.minSoc) / 100 * EFFICIENCY;
  return Math.round(wh / r.outWatts * 60);
}

async function chargeForecast(env, s, r, now) {
  if (!r.grid) s.chargeRuns = null;
  if (s.chargeRuns == null) return;
  s.chargeRuns += 1;
  if (r.soc >= r.maxSoc - 2) {
    s.chargeRuns = null;
  } else if (s.chargeRuns >= CHARGE_AFTER_RUNS && r.toFull) {
    await telegram(env, TEXT.charge(r, now, chargePlan(r, now, await schedule(env, now))));
    s.chargeRuns = null;
  } else if (s.chargeRuns >= CHARGE_AFTER_RUNS * 3) {
    if (r.acIn - r.outWatts < 30) await telegram(env, TEXT.notCharging(r));
    s.chargeRuns = null;
  }
}

function chargePlan(r, now, plan) {
  if (plan?.emergency) return "Діє аварійний режим, графіка немає";
  if (!plan?.next) return "";
  const minutes = (plan.next.start - now) / MINUTE;
  const soc = Math.round(r.soc + (r.maxSoc - r.soc) * minutes / r.toFull);
  return `${nextLine(plan)}: ${minutes >= r.toFull
    ? "встигне зарядитися повністю" : `встигне приблизно до ${soc}%`}`;
}

// ---------- Керування потужністю зарядки ----------

function chargeMax(env) {
  const [low, high] = CHARGE_LIMITS_W;
  const value = Number(env.AUTO_CHARGE);
  return Math.min(high, Math.max(low, value >= low ? value : CHARGE_DEFAULT_W));
}

// Повільно заряджаємо, лише коли є графік і часу точно вистачає. У будь-якому сумніві максимум.
function chargeTarget(r, max, plan, now) {
  const fast = (reason) => ({ watts: max, reason });
  if (!r.grid) return fast("Світла немає, готуюся до швидкої зарядки");
  if (r.soc < CHARGE_FAST_BELOW) return fast(`Заряд нижче ${CHARGE_FAST_BELOW}%`);
  if (plan?.emergency) return fast("Діє аварійний режим");
  if (plan?.current) return fast("За графіком світла зараз не мало б бути");
  if (!plan?.next) return fast("Графіка немає");

  const { start } = plan.next;
  const hours = (start - now) / (60 * MINUTE) - CHARGE_RESERVE_MIN / 60;
  const wh = (r.maxSoc - r.soc) / 100 * (r.capacityWh || 2048) / EFFICIENCY;
  if (hours <= 0 || wh / hours >= max) return fast(`Відключення о ${clock(start)}`);
  return {
    watts: Math.max(CHARGE_LIMITS_W[0], Math.min(max, Math.ceil(wh / hours / 100) * 100)),
    reason: `До відключення о ${clock(start)} встигне зарядитися`,
  };
}

// s.auto: { watts, at, confirmed, tries, paused, sawGrid }. Станція підтверджує команду новим mppt.cfgChgWatts.
async function autoCharge(env, s, r, now) {
  if (!env.AUTO_CHARGE) {
    s.auto = null;
    return;
  }
  if (!(r.chargeWatts > 0)) return;
  const auto = (s.auto ??= {});
  if (auto.paused) {
    if (r.grid) auto.sawGrid = true;
    if (r.grid || !auto.sawGrid) return;
    s.auto = {}; // нове відключення знімає паузу
  }

  const matches = Math.abs(r.chargeWatts - s.auto.watts) <= 50;
  if (matches) {
    s.auto.confirmed = true;
    s.auto.tries = 0;
  } else if (s.auto.confirmed) {
    // Наше значення вже діяло, а тепер інше: його змінили в застосунку.
    await telegram(env, TEXT.autoManual(r));
    s.auto.paused = true;
    return;
  } else if (s.auto.tries >= 3) {
    await telegram(env, TEXT.autoFailed(r, s.auto.watts));
    s.auto.paused = true;
    return;
  }

  // Повна станція не потребує змін; після появи світла спершу надсилаємо прогноз зарядки.
  if (r.grid && (r.soc >= r.maxSoc - 1 || s.chargeRuns != null)) return;

  const target = chargeTarget(r, chargeMax(env), await schedule(env, now), now);
  const change = target.watts - r.chargeWatts;
  if (Math.abs(change) < 100) return;
  if (change < 0 && s.auto.at && now - s.auto.at < CHARGE_LOWER_MIN * MINUTE && matches) return;

  const tries = s.auto.tries ?? 0;
  s.auto = { watts: target.watts, at: now, confirmed: false, tries: tries + 1 };
  await ecoflowSet(env, {
    id: now % 1000000000, version: "1.0", sn: r.sn, moduleType: 5, operateType: "acChgCfg",
    params: { chgWatts: target.watts, chgPauseFlag: 255 }, // 255: паузу зарядки не змінювати
  });
  if (tries === 0) await telegram(env, TEXT.autoSet(r, target));
}

// ---------- Графік зі svitlo-warn ----------

async function readSchedule(env, now) {
  const [events, modes] = await env.SCHEDULE_DB.batch([
    env.SCHEDULE_DB.prepare(
      "SELECT start_ms, end_ms, maybe FROM cal_events WHERE end_ms > ? ORDER BY start_ms LIMIT 30").bind(now),
    env.SCHEDULE_DB.prepare("SELECT mode FROM power_mode"),
  ]);
  if (modes.results.some((m) => m.mode === "emergency")) return { emergency: true };

  // У базі відключення через північ розбите на дві події.
  const outages = [];
  for (const { start_ms: start, end_ms: end, maybe } of events.results) {
    const prev = outages.at(-1);
    if (prev && prev.end === start && prev.maybe === !!maybe) prev.end = end;
    else outages.push({ start, end, maybe: !!maybe });
  }
  return { current: outages.find((o) => o.start <= now), next: outages.find((o) => o.start > now) };
}

async function schedule(env, now) {
  return env.SCHEDULE_DB ? attemptQuietly("графік", () => readSchedule(env, now)) : null;
}

function returnLine(plan) {
  if (plan?.emergency) return "Діє аварійний режим, графіка немає";
  if (!plan?.current) return "";
  const at = clock(plan.current.end);
  return `За графіком світло о ${at}${at === "00:00" ? ", але графік на наступну добу може це змінити" : ""}`;
}

function nextLine(plan) {
  if (plan?.emergency) return "Діє аварійний режим, графіка немає";
  if (!plan?.next) return "";
  const { start, end, maybe } = plan.next;
  return `Наступне ${maybe ? "можливе " : ""}відключення за графіком ${clock(start)}–${clock(end)}`;
}

// ---------- Команда /ecoflow ----------

async function report(env) {
  const now = Date.now();
  const s = await loadState(env);
  const r = s.last;
  if (!r) return "EcoFlow: даних ще немає.";

  const plan = await schedule(env, now);
  const old = now - r.at > 5 * MINUTE;
  const text = lines(
    `🔋 EcoFlow, станом на ${clock(r.at)}`,
    old && `⚠️ Дані застаріли, їм уже ${duration(now - r.at)}`,
    r.grid ? "Світло є" : `Світла немає${s.offAt ? ` з ${clock(s.offAt)}, уже ${duration(now - s.offAt)}` : ""}`,
    battery(r),
    r.grid && r.toFull && r.soc < r.maxSoc - 2 && `До ${r.maxSoc}% зарядиться приблизно за ${duration(r.toFull * MINUTE)}`,
    r.grid ? nextLine(plan) : returnLine(plan),
    temperatureLine(r),
    ...healthLines(r.health),
  );
  return text.replace(/[<>&]/g, ""); // svitlo-warn надсилає текст як HTML
}

function temperatureLine(r) {
  const parts = [["станція", r.mainTemp], ["додаткова", r.extraTemp]].filter(([, t]) => t !== undefined);
  return parts.length ? `Температура: ${parts.map(([name, t]) => `${name} ${t} °C`).join(", ")}` : "";
}

// ---------- Підсумки місяця ----------

const MONTHS = ["січень", "лютий", "березень", "квітень", "травень", "червень",
  "липень", "серпень", "вересень", "жовтень", "листопад", "грудень"];

async function monthly(env, s, now) {
  s.trackedSince ??= now;
  const { month, hour } = kyivNow(now);

  // На початку місяця запам'ятовуємо стан батарей, щоб потім порівняти.
  if (s.month !== month && s.last?.health) {
    await env.DB.prepare("INSERT OR IGNORE INTO battery_log (month, json) VALUES (?, ?)")
      .bind(month, JSON.stringify(s.last.health)).run();
    if (s.month) s.summaryFor = s.month;
    s.month = month;
  }

  if (!s.summaryFor || hour < SUMMARY_HOUR) return;
  const [, end] = monthBounds(s.summaryFor);
  // Перший неповний місяць менш ніж із тижнем спостережень пропускаємо.
  if (end - s.trackedSince >= 7 * 24 * 60 * MINUTE) {
    await telegram(env, await monthSummary(env, s, s.summaryFor, now));
  }
  s.summaryFor = null;
}

async function monthSummary(env, s, month, now) {
  const [monthStart, monthEnd] = monthBounds(month);
  const from = Math.max(monthStart, s.trackedSince ?? monthStart);
  const to = Math.min(monthEnd, now);
  const iso = (ms) => new Date(ms).toISOString();
  const { results } = await env.DB.prepare("SELECT off_at, on_at FROM outages WHERE on_at > ? AND off_at < ?")
    .bind(iso(from), iso(to)).all();
  const outages = results.map((o) => [Date.parse(o.off_at), Date.parse(o.on_at)]);
  if (s.offAt && s.offAt < to) outages.push([s.offAt, now]);
  const lengths = outages.map(([a, b]) => Math.min(b, to) - Math.max(a, from));
  const total = lengths.reduce((a, b) => a + b, 0);

  const logs = await env.DB.prepare("SELECT month, json FROM battery_log WHERE month >= ? ORDER BY month LIMIT 2").bind(month).all();
  const log = Object.fromEntries(logs.results.map((l) => [l.month, JSON.parse(l.json)]));
  const before = log[month];
  const after = logs.results[1] ? log[logs.results[1].month] : s.last?.health;

  const [y, m] = month.split("-").map(Number);
  return lines(
    `📊 EcoFlow: підсумки за ${MONTHS[m - 1]} ${y}`,
    from > monthStart && `Спостереження з ${dayMonth(from)}`,
    lengths.length
      ? `Без світла: ${duration(total)} (${Math.round(total / (to - from) * 100)}% часу), відключень: ${lengths.length}`
      : "Відключень не було",
    lengths.length > 1 && `Найдовше: ${duration(Math.max(...lengths))}`,
    ...healthLines(after, before),
  );
}

function healthLines(health, before) {
  return [["main", "Станція"], ["extra", "Додаткова"]].map(([k, name]) => {
    const h = health?.[k];
    if (!h || h.cycles === undefined) return "";
    const was = before?.[k];
    const grew = was ? h.cycles - was.cycles : 0;
    const change = (now, then) => (then && then !== now ? ` (було ${then}%)` : "");
    return `${name}: циклів ${h.cycles}${grew > 0 ? ` (+${grew} за місяць)` : ""}`
      + (h.soh ? `, здоров'я ${h.soh}%${change(h.soh, was?.soh)}` : "")
      + (h.capacity ? `, ємність ${h.capacity}%${change(h.capacity, was?.capacity)}` : "");
  });
}

function kyivNow(ms) {
  const p = Object.fromEntries(FMT_PARTS.formatToParts(ms).map((x) => [x.type, x.value]));
  return { month: `${p.year}-${p.month}`, day: Number(p.day), hour: Number(p.hour) };
}

function dayMonth(ms) {
  const { month, day } = kyivNow(ms);
  return `${String(day).padStart(2, "0")}.${month.slice(5)}`;
}

function monthBounds(month) {
  const [y, m] = month.split("-").map(Number);
  // Північ за Києвом: UTC+2 взимку, UTC+3 влітку.
  const midnight = (year, index) => [2, 3].map((h) => Date.UTC(year, index, 1) - h * 60 * MINUTE)
    .find((ms) => kyivNow(ms).hour === 0);
  return [midnight(y, m - 1), midnight(y, m)];
}

// ---------- Світлобот ----------

// Надсилаємо лише «світло є». channelPingOff навмисно не використовуємо:
// він позначив би канал вимкненим, навіть якщо другий пристрій бачить світло.
async function signal(env, s, startedAt) {
  if (s.pingSkip > 0) {
    s.pingSkip -= 1;
    return;
  }
  const wait = startedAt + PING_AT_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, PING_AT_MS)));

  let error = null;
  try {
    const q = new URLSearchParams({
      channel_key: env.SVITLOBOT_KEY.trim(), device: "ef-de17a200", model: "EcoFlow Delta 2",
    });
    const res = await fetch(`${SVITLOBOT}/channelPing?${q}`, { signal: AbortSignal.timeout(15000) });
    const body = await res.text();
    if (!res.ok) error = `HTTP ${res.status}: ${body.slice(0, 150)}`;
  } catch (e) {
    error = e.message;
  }

  if (error) {
    console.error(`Світлобот: ${error}`);
    s.pingFails = (s.pingFails ?? 0) + 1;
    s.pingSkip = [0, 0, 1][s.pingFails] ?? 4; // Світлобот просить повторювати дедалі рідше
    if (s.pingFails === 3) {
      s.pingWarned = true;
      await telegram(env, TEXT.pingFailed(error)).catch((e) => console.error(e.message));
    }
    return;
  }
  s.pingFails = 0;
  s.pingAt = Date.now();
  if (s.pingWarned) {
    s.pingWarned = false;
    await telegram(env, TEXT.pingRestored).catch((e) => console.error(e.message));
  }
}

// ---------- EcoFlow ----------

async function readStation(env) {
  const devices = await ecoflow(env, "/device/list");
  const device = env.ECOFLOW_SN
    ? devices.find((d) => d.sn === env.ECOFLOW_SN.trim())
    : devices.length === 1 ? devices[0] : null;
  if (!device) {
    const found = devices.map((d) => `${d.productName ?? d.deviceName} ${d.sn}`).join(", ");
    throw new Error(`станцію не вибрано, задайте ECOFLOW_SN. Знайдено: ${found || "жодної"}`);
  }
  if (Number(device.online) !== 1) return { online: false };

  // Підписка MQTT змушує станцію надіслати свіжі дані в хмару.
  // Без неї відповідь quota/all може не оновлюватися годинами.
  let live = { values: {}, messages: 0 };
  let mqttError = null;
  try {
    live = await listen(await ecoflow(env, "/certification"), device.sn);
  } catch (e) {
    mqttError = e.message;
    console.warn(`MQTT: ${e.message}`);
  }

  const v = { ...(await ecoflow(env, "/device/quota/all", { sn: device.sn })), ...live.values };
  const millivolts = v["inv.acInVol"];
  if (millivolts === undefined) throw new Error("у відповіді немає поля inv.acInVol");

  return {
    online: true,
    grid: millivolts / 1000 > GRID_VOLTS,
    volts: Math.round(millivolts / 1000),
    ...charge(v),
    remain: forecast(v["bms_emsStatus.dsgRemainTime"]),
    toFull: forecast(v["bms_emsStatus.chgRemainTime"]),
    minSoc: v["bms_emsStatus.minDsgSoc"] ?? 0,
    maxSoc: v["bms_emsStatus.maxChargeSoc"] ?? 100,
    acIn: v["inv.inputWatts"],
    chargeWatts: v["mppt.cfgChgWatts"],
    sn: device.sn,
    mainTemp: v["bms_bmsStatus.temp"],
    counters: { acOut: v["pd.dsgPowerAC"], dcOut: v["pd.dsgPowerDC"], acIn: v["pd.chgPowerAC"] },
    outWatts: load(v),
    messages: live.messages,
    mqttError,
    fingerprint: ["inv.acInVol", "inv.invOutVol", "inv.outTemp", "pd.wattsOutSum", "pd.wattsInSum",
      "pd.soc", "bms_bmsStatus.vol", "bms_bmsStatus.f32ShowSoc", "bms_emsStatus.f32LcdShowSoc"].map((k) => v[k]).join("|"),
  };
}

// Коли прогнозу немає, станція повертає 0 або число близько 5939–5999.
function forecast(minutes) {
  return minutes > 0 && minutes < 5900 ? minutes : null;
}

function health(v, prefix) {
  const design = v[`${prefix}.designCap`];
  const full = v[`${prefix}.fullCap`];
  return {
    cycles: v[`${prefix}.cycles`],
    soh: v[`${prefix}.soh`],
    capacity: design && full ? Math.round(full / design * 100) : undefined,
  };
}

// fullCap у мА·год, номінальна напруга батарей 51,2 В.
const wattHours = (v, prefix) => (v[`${prefix}.fullCap`] ?? 0) / 1000 * 51.2;

// Поки світло є, pd.wattsOutSum містить і зарядку додаткової батареї: це не навантаження квартири.
function load(v) {
  const toExtra = v["bms_slave.inputWatts"] ?? v["bms_slave_bmsSlaveStatus_1.inputWatts"] ?? 0;
  return Math.max(0, v["pd.wattsOutSum"] - toExtra);
}

// pd.soc і bms_bmsStatus.soc описують лише батарею самої станції.
// Загальний заряд, як на екрані й у застосунку, лежить у bms_emsStatus.
function charge(v) {
  const main = v["bms_bmsStatus.f32ShowSoc"] ?? v["bms_bmsStatus.soc"] ?? v["pd.soc"];
  const slave = ["bms_slave", "bms_slave_bmsSlaveStatus_1"].find((p) => v[`${p}.soc`] !== undefined);
  let total = v["bms_emsStatus.f32LcdShowSoc"] ?? v["bms_emsStatus.lcdShowSoc"];
  const own = { capacityWh: wattHours(v, "bms_bmsStatus"), health: { main: health(v, "bms_bmsStatus") } };
  const exact = { main, volMain: v["bms_bmsStatus.vol"], capMain: v["bms_bmsStatus.remainCap"] };
  if (!slave) return { ...own, exact: { ...exact, soc: total ?? main }, soc: Math.round(total ?? main) };

  const extra = v[`${slave}.f32ShowSoc`] ?? v[`${slave}.soc`];
  if (total === undefined) {
    const mainCap = v["bms_bmsStatus.fullCap"] || 1;
    const extraCap = v["bms_bmsStatus.fullCap"] && v[`${slave}.fullCap`] || mainCap;
    total = (main * mainCap + extra * extraCap) / (mainCap + extraCap);
  }
  return {
    capacityWh: own.capacityWh && wattHours(v, slave) ? own.capacityWh + wattHours(v, slave) : 0,
    health: { ...own.health, extra: health(v, slave) },
    exact: { ...exact, soc: total, extra, volExtra: v[`${slave}.vol`], capExtra: v[`${slave}.remainCap`] },
    soc: Math.round(total), socMain: Math.round(main), socExtra: Math.round(extra),
    extraOut: v[`${slave}.outputWatts`], extraIn: v[`${slave}.inputWatts`], extraTemp: v[`${slave}.temp`],
  };
}

async function ecoflow(env, path, params = {}) {
  const query = signedText(params);
  return ecoflowCall(env, "GET", `${path}${query ? "?" + query : ""}`, query);
}

async function ecoflowSet(env, command) {
  return ecoflowCall(env, "PUT", "/device/quota", signedText(command), JSON.stringify(command));
}

// Для підпису вкладені поля записуються через крапку, усі ключі сортуються.
function signedText(object) {
  const flat = {};
  for (const [k, v] of Object.entries(object)) {
    if (v && typeof v === "object") for (const [k2, v2] of Object.entries(v)) flat[`${k}.${k2}`] = v2;
    else flat[k] = v;
  }
  return Object.keys(flat).sort().map((k) => `${k}=${flat[k]}`).join("&");
}

async function ecoflowCall(env, method, path, signed, json) {
  const accessKey = env.ECOFLOW_ACCESS_KEY.trim();
  const nonce = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
  const timestamp = String(Date.now());
  const text = `${signed ? signed + "&" : ""}accessKey=${accessKey}&nonce=${nonce}&timestamp=${timestamp}`;
  const sign = await hmacHex(env.ECOFLOW_SECRET_KEY.trim(), text);

  const res = await fetch(`${ECOFLOW}/iot-open/sign${path}`, {
    method,
    headers: { accessKey, nonce, timestamp, sign, ...(json && { "content-type": "application/json;charset=UTF-8" }) },
    body: json,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`EcoFlow HTTP ${res.status}`);
  const body = await res.json();
  if (String(body.code) !== "0") throw new Error(`EcoFlow ${body.code}: ${body.message}`);
  return body.data;
}

async function hmacHex(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- MQTT: лише читання, станції нічого не надсилається ----------

const PREFIX = {
  pdStatus: "pd", invStatus: "inv", mpptStatus: "mppt",
  emsStatus: "bms_emsStatus", bmsStatus: "bms_bmsStatus",
  bmsSlaveStatus: "bms_slave", bmsSlaveStatus_1: "bms_slave_bmsSlaveStatus_1",
};

async function listen(cert, sn) {
  const socket = connect(
    { hostname: cert.url, port: Number(cert.port) },
    { secureTransport: cert.protocol === "mqtt" ? "off" : "on" },
  );
  const result = { values: {}, messages: 0 };
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, MQTT_WAIT_MS); });
  const session = mqttSession(socket, cert, sn, result);
  try {
    await Promise.race([session, timeout]);
  } finally {
    clearTimeout(timer);
    session.catch(() => {});
    socket.closed.catch(() => {});
    await socket.close().catch(() => {});
  }
  return result;
}

async function mqttSession(socket, cert, sn, result) {
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();

  // EcoFlow обмежує кількість різних client id на добу, тому він постійний.
  await writer.write(packet(0x10, [
    ...str("MQTT"), 4, 0xc2, 0, 60,
    ...str(`svitlo-${sn}`), ...str(cert.certificateAccount), ...str(cert.certificatePassword),
  ]));

  let buf = new Uint8Array(0);
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error("брокер закрив з'єднання");
    const joined = new Uint8Array(buf.length + value.length);
    joined.set(buf);
    joined.set(value, buf.length);
    buf = joined;

    let p;
    while ((p = nextPacket(buf))) {
      buf = buf.subarray(p.size);
      const type = p.head >> 4;
      if (type === 2) {
        if (p.body[1] !== 0) throw new Error(`брокер відмовив, код ${p.body[1]}`);
        await writer.write(packet(0x82, [
          0, 1, ...str(`/open/${cert.certificateAccount}/${sn}/quota`), 0,
        ]));
      } else if (type === 9 && p.body[2] === 0x80) {
        throw new Error("брокер відхилив підписку");
      } else if (type === 3) {
        result.messages += 1;
        Object.assign(result.values, parsePublish(p));
        if ("inv.acInVol" in result.values) return;
      }
    }
  }
}

function str(s) {
  const b = new TextEncoder().encode(s);
  return [b.length >> 8, b.length & 255, ...b];
}

function packet(head, body) {
  const len = [];
  let n = body.length;
  do {
    const digit = n % 128;
    n = Math.floor(n / 128);
    len.push(n > 0 ? digit | 128 : digit);
  } while (n > 0);
  return new Uint8Array([head, ...len, ...body]);
}

function nextPacket(buf) {
  let len = 0, shift = 1, i = 1;
  while (true) {
    if (i >= buf.length) return null;
    const b = buf[i++];
    len += (b & 127) * shift;
    if (!(b & 128)) break;
    shift *= 128;
    if (i > 5) throw new Error("хибний пакет MQTT");
  }
  if (buf.length < i + len) return null;
  return { head: buf[0], body: buf.subarray(i, i + len), size: i + len };
}

function parsePublish({ head, body }) {
  const topicLen = (body[0] << 8) | body[1];
  const start = 2 + topicLen + ((head >> 1) & 3 ? 2 : 0);
  let msg;
  try {
    msg = JSON.parse(new TextDecoder().decode(body.subarray(start)));
  } catch {
    return {};
  }
  const prefix = PREFIX[msg.typeCode];
  const out = {};
  for (const [k, v] of Object.entries(msg.params ?? msg.param ?? {})) {
    if (k.includes(".")) out[k] = v;
    else if (prefix) out[`${prefix}.${k}`] = v;
  }
  return out;
}

// ---------- Telegram ----------

async function telegram(env, text) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN.trim()}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: env.ADMIN_CHAT_ID.trim(), text }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`Telegram: ${body.description}`);
}

// ---------- Стан ----------

async function loadState(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, json TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS outages (off_at TEXT NOT NULL, on_at TEXT NOT NULL)"),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS readings (at INTEGER PRIMARY KEY, ${
      Object.keys(LOG_COLUMNS).map((c) => `${c} REAL`).join(", ")})`),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS battery_log (month TEXT PRIMARY KEY, json TEXT NOT NULL)"),
  ]);
  const row = await env.DB.prepare("SELECT json FROM state WHERE id = 1").first();
  return row ? JSON.parse(row.json) : {};
}

async function saveState(env, s) {
  await env.DB.prepare("INSERT OR REPLACE INTO state (id, json) VALUES (1, ?)")
    .bind(JSON.stringify(s)).run();
}

// ---------- Сторінка перевірки ----------

// Журнал у форматі CSV; рядки складає сама база, щоб не витрачати процесорний час воркера.
async function logCsv(env, days) {
  await loadState(env); // створює таблиці
  await addLogColumns(env);
  const cols = Object.keys(LOG_COLUMNS);
  const row = await env.DB.prepare(`SELECT group_concat(line, char(10)) AS csv FROM (SELECT
    strftime('%Y-%m-%dT%H:%M:%SZ', at / 1000, 'unixepoch') || ',' || ${cols.map((c) => `ifnull(${c}, '')`).join(" || ',' || ")} AS line
    FROM readings WHERE at > ? ORDER BY at)`).bind(Date.now() - days * 24 * 60 * MINUTE).first();
  return `time_utc,${cols.join(",")}\n${row?.csv ?? ""}`;
}

async function check(env, q) {
  if (q.has("log")) return logCsv(env, Math.min(Number(q.get("log")) || 7, 14));
  const out = [];
  const attempt = async (title, fn) => {
    try {
      out.push(`${title}: ${await fn()}`);
    } catch (e) {
      out.push(`${title}: ПОМИЛКА, ${e.message}`);
    }
  };

  await attempt("База D1", async () => {
    const s = await loadState(env);
    return s.grid === undefined ? "працює, перевірок за розкладом ще не було"
      : `працює, збережено: ${s.grid ? "світло є" : "світла немає"}`;
  });
  let station = null;
  await attempt("Станція", async () => {
    const r = station = await readStation(env);
    if (!r.online) return "не в мережі";
    const extra = r.socExtra === undefined ? "даних немає"
      : `${r.socExtra}%, віддає ${r.extraOut} Вт, отримує ${r.extraIn} Вт, ${r.extraTemp} °C`;
    return `${r.grid ? "світло є" : "світла немає"}, на вході ${r.volts} В, ${battery(r)}`
      + `\nОсновна батарея: ${r.socMain ?? r.soc}%, ${r.mainTemp ?? "?"} °C`
      + `\nДодаткова батарея: ${extra}`
      + `\nЛічильники, Вт·год: розетки ${r.counters.acOut ?? "?"}, USB і авто ${r.counters.dcOut ?? "?"}, отримано від мережі ${r.counters.acIn ?? "?"}`
      + `\nСвіжі дані з MQTT: ${r.mqttError ? "ПОМИЛКА, " + r.mqttError : r.messages + " повідомл."}`;
  });
  await attempt("Світлобот", async () => {
    if (!env.SVITLOBOT_KEY) return "вимкнено, SVITLOBOT_KEY не задано";
    const query = new URLSearchParams({ channel_key: env.SVITLOBOT_KEY.trim(), json: "true", short: "1" });
    const res = await fetch(`${SVITLOBOT}/status?${query}`, { signal: AbortSignal.timeout(15000) });
    const text = (await res.text()).slice(0, 300);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`);
    const { pingAt } = await loadState(env);
    return `ключ прийнято, останній сигнал ${pingAt ? "о " + clock(pingAt) : "ще не надсилався"}\n  ${text}`;
  });
  await attempt("Графік", async () => {
    if (!env.SCHEDULE_DB) return "вимкнено, прив'язки SCHEDULE_DB немає";
    const plan = await readSchedule(env, Date.now());
    return [returnLine(plan), nextLine(plan)].filter(Boolean)[0] ?? "підключено, найближчих відключень немає";
  });
  if (station?.online) {
    await attempt("Автозарядка", async () => {
      const now = Date.now();
      const { auto } = await loadState(env);
      const target = chargeTarget(station, chargeMax(env), await schedule(env, now), now);
      const state = !env.AUTO_CHARGE ? "вимкнено, AUTO_CHARGE не задано"
        : auto?.paused ? "на паузі до наступного відключення" : `увімкнено, максимум ${chargeMax(env)} Вт`;
      return `${state}; на станції зараз ${station.chargeWatts ?? "?"} Вт, за правилами було б ${target.watts} Вт (${target.reason})`;
    });
  }
  if (q.has("stats")) {
    await attempt("Місяць", async () => {
      const now = Date.now();
      return "\n" + await monthSummary(env, await loadState(env), kyivNow(now).month, now);
    });
  }
  if (q.has("send")) {
    await attempt("Telegram", async () => {
      await telegram(env, "✅ EcoFlow: перевірка, повідомлення доходять.");
      return "повідомлення надіслано";
    });
  }
  return out.join("\n");
}

// ---------- Форматування ----------

const FMT_CLOCK = new Intl.DateTimeFormat("uk-UA", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const FMT_PARTS = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
});

function lines(...parts) {
  return parts.filter(Boolean).join("\n");
}

function battery(r) {
  const parts = r.socExtra === undefined ? "" : ` (станція ${r.socMain}%, додаткова ${r.socExtra}%)`;
  const left = r.own ?? r.remain;
  const station = r.own && r.remain && Math.abs(r.remain - r.own) > r.remain * 0.2
    ? ` (станція обіцяє ${duration(r.remain * MINUTE)})` : "";
  const time = !r.grid && left ? `, вистачить приблизно на ${duration(left * MINUTE)}${station}` : "";
  return `Заряд ${r.soc}%${parts}, навантаження ${r.outWatts} Вт${time}`;
}

function clock(ms) {
  return FMT_CLOCK.format(ms);
}

function duration(ms) {
  const min = Math.max(1, Math.round(ms / MINUTE));
  const h = Math.floor(min / 60);
  const rest = min % 60;
  if (!h) return `${min} хв`;
  return rest ? `${h} год ${rest} хв` : `${h} год`;
}
