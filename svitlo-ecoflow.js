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
//   Text    ECOFLOW_SN                               серійний номер, лише якщо станцій кілька
// Прив'язка D1 (Bindings): змінна DB, окрема база.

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
  pingFailed: (e) => `⚪️ EcoFlow: Світлобот не приймає сигнал. ${e}`,
  pingRestored: "⚪️ EcoFlow: Світлобот знову приймає сигнал.",
};

const GRID_VOLTS = 100;   // вище цієї напруги на вході вважаємо, що світло є
const CONFIRM = 2;        // скільки перевірок поспіль мають підтвердити зміну
const OFFLINE_RUNS = 5;   // хвилин без зв'язку зі станцією до попередження
const FAILED_RUNS = 10;   // хвилин помилок API до попередження
const STALE_RUNS = 20;    // хвилин незмінних даних до попередження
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
    const q = new URL(request.url).searchParams;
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
    await step(env, s, r);
  } catch (e) {
    // Сюди потрапляють збої EcoFlow і Telegram. Стан світла не змінюємо.
    console.error(e.message);
    s.failRuns = (s.failRuns ?? 0) + 1;
    if (s.failRuns === FAILED_RUNS) {
      await warn(env, s, TEXT.failed(e.message));
    }
  }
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
    remain: v["bms_emsStatus.dsgRemainTime"],
    outWatts: v["pd.wattsOutSum"],
    messages: live.messages,
    mqttError,
    fingerprint: ["inv.acInVol", "inv.invOutVol", "inv.outTemp", "pd.wattsOutSum", "pd.wattsInSum",
      "pd.soc", "bms_bmsStatus.vol", "bms_bmsStatus.f32ShowSoc", "bms_emsStatus.f32LcdShowSoc"].map((k) => v[k]).join("|"),
  };
}

// pd.soc і bms_bmsStatus.soc описують лише батарею самої станції.
// Загальний заряд, як на екрані й у застосунку, лежить у bms_emsStatus.
function charge(v) {
  const main = v["bms_bmsStatus.f32ShowSoc"] ?? v["bms_bmsStatus.soc"] ?? v["pd.soc"];
  const slave = ["bms_slave", "bms_slave_bmsSlaveStatus_1"].find((p) => v[`${p}.soc`] !== undefined);
  let total = v["bms_emsStatus.f32LcdShowSoc"] ?? v["bms_emsStatus.lcdShowSoc"];
  if (!slave) return { soc: Math.round(total ?? main) };

  const extra = v[`${slave}.f32ShowSoc`] ?? v[`${slave}.soc`];
  if (total === undefined) {
    const mainCap = v["bms_bmsStatus.fullCap"] || 1;
    const extraCap = v["bms_bmsStatus.fullCap"] && v[`${slave}.fullCap`] || mainCap;
    total = (main * mainCap + extra * extraCap) / (mainCap + extraCap);
  }
  return {
    soc: Math.round(total), socMain: Math.round(main), socExtra: Math.round(extra),
    extraOut: v[`${slave}.outputWatts`], extraIn: v[`${slave}.inputWatts`], extraTemp: v[`${slave}.temp`],
  };
}

async function ecoflow(env, path, params = {}) {
  const accessKey = env.ECOFLOW_ACCESS_KEY.trim();
  const query = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&");
  const nonce = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
  const timestamp = String(Date.now());
  const text = `${query ? query + "&" : ""}accessKey=${accessKey}&nonce=${nonce}&timestamp=${timestamp}`;
  const sign = await hmacHex(env.ECOFLOW_SECRET_KEY.trim(), text);

  const res = await fetch(`${ECOFLOW}/iot-open/sign${path}${query ? "?" + query : ""}`, {
    headers: { accessKey, nonce, timestamp, sign },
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
  ]);
  const row = await env.DB.prepare("SELECT json FROM state WHERE id = 1").first();
  return row ? JSON.parse(row.json) : {};
}

async function saveState(env, s) {
  await env.DB.prepare("INSERT OR REPLACE INTO state (id, json) VALUES (1, ?)")
    .bind(JSON.stringify(s)).run();
}

// ---------- Сторінка перевірки ----------

async function check(env, q) {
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
  await attempt("Станція", async () => {
    const r = await readStation(env);
    if (!r.online) return "не в мережі";
    const extra = r.socExtra === undefined ? "даних немає"
      : `${r.socExtra}%, віддає ${r.extraOut} Вт, отримує ${r.extraIn} Вт, ${r.extraTemp} °C`;
    return `${r.grid ? "світло є" : "світла немає"}, на вході ${r.volts} В, ${battery(r)}`
      + `\nДодаткова батарея: ${extra}`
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
  if (q.has("send")) {
    await attempt("Telegram", async () => {
      await telegram(env, "✅ EcoFlow: перевірка, повідомлення доходять.");
      return "повідомлення надіслано";
    });
  }
  return out.join("\n");
}

// ---------- Форматування ----------

function battery(r) {
  const time = !r.grid && r.remain > 0 && r.remain < 5999 ? `, вистачить приблизно на ${duration(r.remain * 60000)}` : "";
  const parts = r.socExtra === undefined ? "" : ` (станція ${r.socMain}%, додаткова ${r.socExtra}%)`;
  return `Заряд ${r.soc}%${parts}, навантаження ${r.outWatts} Вт${time}`;
}

function clock(ms) {
  return new Date(ms).toLocaleTimeString("uk-UA", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit" });
}

function duration(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  const h = Math.floor(min / 60);
  return h ? `${h} год ${min % 60} хв` : `${min} хв`;
}
