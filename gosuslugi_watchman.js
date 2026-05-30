(() => {
  const CFG = {
    EVERY_MIN:         15,  // период опроса слотов (мин)
    JITTER_MIN:        5,   // случайный разброс ±N мин для антибота
    REPEAT_MIN:        30,  // если слот всё ещё есть — не спамить чаще, чем раз в N мин
    KEEP_ALIVE_MIN:    4,   // период пинга /auth-provider/check-session
    REFRESH_FEEDS_MIN: 30,  // период обновления списка заявок
    HEARTBEAT_H:       0.9, // период heartbeat-сообщения в TG
    TG_TOKEN: "",           // ← токен твоего Telegram-бота
    TG_CHAT:  "",           // ← ID твоего чата с ботом
  };

  const SLOTS_URL         = "https://www.gosuslugi.ru/api/lk/v1/equeue/agg/slots";
  const KEEPALIVE_URL     = "https://www.gosuslugi.ru/auth-provider/check-session";
  const BOOKING_STATE_URL = "https://www.gosuslugi.ru/api/service/booking";
  const FEEDS_URL         = "https://www.gosuslugi.ru/api/lk/v1/feeds/"
    + "?unread=false&isArchive=false&isHide=&types=ORDER,EQUEUE"
    + "&pageSize=50&status=&startDate=&lastFeedId=&lastFeedDate=&q=";
  const LS_KEY            = "__watchman_v4_captures";
  const READY_STATUS      = "invite_to_equeue";
  const SERVICE_KEYS      = ["загранпаспорт", "паспорт", "мвд"];

  // Маппинг типа услуги (по passCodeEpguCode из /feeds/) →
  // eserviceId (для запроса /api/service/booking) и slotsServiceId (для тела slots-запроса).
  // Если у тебя другой тип заявки — добавь сюда новую строку. Числа подсматриваются
  // в первом приходящем scenario-сценарии (или в catalog/v3/services/...).
  const SERVICE_MAP = {
    "600101_1": { eserviceId: "10000000101", slotsServiceId: "409948235" }, // загран нового образца, "Мне"
  };
  const DEFAULT_MAP = SERVICE_MAP["600101_1"];

  // оригиналы — на случай если кто-то ещё пропатчил fetch (наш не патчит, мы только клиент)
  const origFetch = window.fetch.bind(window);

  // ===== логгер =====
  const ts   = () => new Date().toLocaleTimeString();
  const hhmm = (d) => `${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`;
  // "2026-06-04T19:00:00+03:00" → "2026-06-04 19:00:00" (без миллисекунд и tz-offset)
  const fmtTime = (iso) => String(iso || "")
    .replace("T", " ")
    .replace(/\.\d+/, "")
    .replace(/[+-]\d{2}:\d{2}$|Z$/, "");
  const L = {
    info: (m, ...a) => console.log(`%c[${ts()}] ${m}`, "color:#888", ...a),
    ok:   (m, ...a) => console.log(`%c[${ts()}] ✔ ${m}`, "color:#0a8;font-weight:bold", ...a),
    warn: (m, ...a) => console.warn(`[${ts()}] ⚠ ${m}`, ...a),
    err:  (m, ...a) => console.error(`[${ts()}] ✘ ${m}`, ...a),
    big:  (m, ...a) => console.log(`%c${m}`, "color:#0a0;font-weight:bold;font-size:14px", ...a),
  };

  // ===== состояние =====
  const captures      = new Map(); // orgId → {url, body, parentOrderId, address}
  const orderById     = new Map(); // orderId → {status, title, subTitle, inviteUrl, passCode}
  const prevHad       = new Map(); // orgId → bool
  const lastNotifyAt  = new Map(); // orgId → ts
  let running         = false;

  // ===== звук и уведомления =====
  const beepOnce = (freq, dur = 0.4) => { try {
    const c = new AudioContext(); c.resume && c.resume();
    const o = c.createOscillator(), g = c.createGain();
    o.connect(g); g.connect(c.destination);
    o.type = "square"; o.frequency.value = freq; g.gain.value = 0.3;
    o.start(); o.stop(c.currentTime + dur);
  } catch (e) { L.warn("звук не сработал:", e.message); } };
  const alarm = () => {
    const seq = [880, 660, 880, 660, 880, 660, 880, 660, 880, 660];
    seq.forEach((f, i) => setTimeout(() => beepOnce(f, 0.4), i * 500));
  };

  const tg = (text) => {
    if (!CFG.TG_TOKEN || !CFG.TG_CHAT) return Promise.resolve();
    return origFetch(
      `https://api.telegram.org/bot${CFG.TG_TOKEN}/sendMessage`
        + `?chat_id=${CFG.TG_CHAT}&text=${encodeURIComponent(text)}`,
      { mode: "no-cors" }
    ).then(() => L.info("→ Telegram отправлено"))
     .catch((e) => L.warn("Telegram ошибка:", e.message));
  };

  const notify = (title, body = "") => {
    L.big(title); if (body) console.log(body);
    document.title = "🔔 " + title;
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification(title, { body, requireInteraction: true });
    } else {
      L.warn(`браузерное уведомление не показано (permission: ${typeof Notification !== "undefined" ? Notification.permission : "нет API"})`);
    }
    alarm();
    tg(`${title}\n${body}`);
  };

  // ===== persist / load =====
  const persist = () => {
    const arr = Array.from(captures.entries()).map(([orgId, v]) => ({ orgId, ...v }));
    try { localStorage.setItem(LS_KEY, JSON.stringify(arr)); } catch (e) { L.warn("localStorage:", e.message); }
  };
  const loadCache = () => {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) { L.info("кэш пустой"); return; }
      let n = 0;
      for (const r of JSON.parse(raw)) {
        captures.set(String(r.orgId), { url: r.url, body: r.body, parentOrderId: r.parentOrderId, address: r.address });
        n++;
      }
      L.ok(`из кэша загружено ${n} отделений`);
    } catch (e) { L.warn("кэш повреждён, игнорирую:", e.message); }
  };

  // ===== ✨ ГЛАВНОЕ: получаем organizationId одним POST к /api/service/booking =====
  // В ответе на этот запрос Госуслуги возвращают scenarioDto, в applicantAnswers.ms1
  // лежит выбранное тобой отделение со всеми атрибутами (включая CODE_FRGU = orgId
  // и address_out = адрес). Этого + orderId достаточно, чтобы самим собрать корректный
  // payload для /equeue/agg/slots — отдельный мониторинг работает.
  const harvestOrder = async (order) => {
    const map = SERVICE_MAP[order.passCode] || DEFAULT_MAP;
    const body = {
      parentOrderId: Number(order.orderId),
      serviceId: map.eserviceId,
      owner: "SF",
      serviceInfo: {
        department: { id: "10000001197", title: "Министерство внутренних дел Российской Федерации" },
        orderType: "ORDER",
        queryParams: { parentOrderId: String(order.orderId) },
        formId: "booking",
        deviceType: "desk",
      },
    };
    L.info(`→ POST /api/service/booking для заявки ${order.orderId} (${map.eserviceId})`);
    const r = await origFetch(BOOKING_STATE_URL, {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) { L.warn(`/api/service/booking ${order.orderId}: HTTP ${r.status}`); return null; }
    const j = await r.json();
    const aa = j && j.scenarioDto && j.scenarioDto.applicantAnswers;
    const ms1Raw = aa && aa.ms1 && aa.ms1.value;
    if (typeof ms1Raw !== "string") { L.warn(`/api/service/booking ${order.orderId}: applicantAnswers.ms1 пуст`); return null; }
    let ms1; try { ms1 = JSON.parse(ms1Raw); } catch (e) { L.warn(`${order.orderId}: ms1 не JSON: ${e.message}`); return null; }
    const av = ms1.attributeValues || {};
    const orgId = String(av.CODE_FRGU || av.code || "");
    const address = av.address_out || av.address || ms1.title || "";
    if (!orgId) { L.warn(`${order.orderId}: нет CODE_FRGU/code в ms1`); return null; }
    return { orgId, address, mapping: map };
  };

  const addCapture = (orderId, orgId, address, mapping, inviteUrl) => {
    const body = JSON.stringify({
      eserviceId: "10000000300",          // const: equeue-сценарий МВД
      serviceId: [mapping.slotsServiceId],
      organizationId: [orgId],
      parentOrderId: String(orderId),
      serviceCode: "-10000000300",        // const: targetCode equeue
      attributes: [],
    });
    captures.set(orgId, { url: SLOTS_URL, body, parentOrderId: String(orderId), address, inviteUrl });
    persist();
  };

  // ===== feeds =====
  const fetchActiveOrders = async () => {
    const url = FEEDS_URL + "&_=" + Math.random();
    L.info(`→ GET /api/lk/v1/feeds/ (список заявок)`);
    const r = await origFetch(url, { credentials: "include", headers: { "Accept": "application/json" } });
    if (!r.ok) throw new Error("feeds HTTP " + r.status);
    const j = await r.json();
    const items = (j && j.items) || [];
    if (j && j.hasMore) L.warn(`feeds: hasMore=true (pageSize=50 не вместил)`);
    const active = [], allMvd = [];
    for (const it of items) {
      const sub = (it.subTitle || "").toLowerCase();
      if (!SERVICE_KEYS.some((k) => sub.includes(k))) continue;
      const rec = {
        orderId:   String(it.extId),
        feedId:    it.id ? String(it.id) : "",   // длинный id feed-записи — для ссылки lk.gosuslugi.ru/order/<feedId>
        status:    it.status,
        title:     it.title,
        subTitle:  it.subTitle,
        inviteUrl: it.data && it.data.inviteToEqueueUrl,
        passCode:  (it.data && it.data.passCodeEpguCode) || "",
      };
      allMvd.push(rec);
      if (rec.status === READY_STATUS && rec.inviteUrl) active.push(rec);
    }
    L.ok(`feeds: всего ${items.length}, по МВД/паспортам ${allMvd.length}, готовых к записи ${active.length}`);
    return { active, allMvd };
  };

  const applyOrders = (active, allMvd, initial) => {
    const newActiveIds = new Set(active.map((o) => o.orderId));
    const oldActiveIds = new Set(Array.from(orderById.entries())
      .filter(([, v]) => v.status === READY_STATUS && v.inviteUrl).map(([id]) => id));

    let removed = 0;
    for (const [orgId, cap] of Array.from(captures.entries())) {
      if (cap.parentOrderId && !newActiveIds.has(cap.parentOrderId)) {
        L.warn(`снимаю отд. ${orgId}: заявка ${cap.parentOrderId} больше не активна`);
        captures.delete(orgId);
        prevHad.delete(orgId); lastNotifyAt.delete(orgId);
        removed++;
      }
    }
    if (removed) persist();
    L.info(`валидация кэша: удалено ${removed}, осталось в мониторинге ${captures.size}`);

    orderById.clear();
    for (const o of allMvd) orderById.set(o.orderId, o);

    if (!initial) {
      const justAppeared = [...newActiveIds].filter((id) => !oldActiveIds.has(id));
      if (justAppeared.length) {
        const lines = justAppeared.map((id) => {
          const o = orderById.get(id);
          return `• ${o ? o.title : id} (orderId ${id})${o && o.inviteUrl ? `\n   ${o.inviteUrl}` : ""}`;
        });
        notify(`📬 Новая заявка готова к записи (${justAppeared.length})`, lines.join("\n"));
        // и harvest для них — захватываем отделения немедленно
        for (const id of justAppeared) {
          const o = orderById.get(id);
          if (!o) continue;
          harvestOrder(o).then((res) => {
            if (!res) return;
            const map = SERVICE_MAP[o.passCode] || DEFAULT_MAP;
            addCapture(o.orderId, res.orgId, res.address, map, o.inviteUrl);
            L.ok(`harvest по новой заявке ${o.orderId}: orgId=${res.orgId}, ${res.address}`);
            tg(`➕ В мониторинг добавлено: ${res.address || `orgId ${res.orgId}`} (заявка ${o.orderId})`);
            const cap = captures.get(res.orgId); if (cap) checkOne(res.orgId, cap);
          }).catch((e) => L.warn(`harvest ${o.orderId}: ${e.message}`));
        }
      }
    }
  };

  // ===== keep-alive =====
  const keepAlive = async () => {
    L.info(`→ POST /auth-provider/check-session`);
    try {
      const r = await origFetch(KEEPALIVE_URL, {
        method: "POST", credentials: "include",
        headers: { "Content-Type": "application/json", "Accept": "application/json" }, body: "{}",
      });
      if (!r.ok) {
        L.warn(`check-session: HTTP ${r.status}`);
        if (r.status === 401 || r.status === 403) {
          notify("⚠️ Сессия истекла", "Перелогинься на Госуслугах и запусти скрипт заново.");
          stopAll("сессия истекла"); return false;
        }
        return false;
      }
      const ct = r.headers.get("content-type") || "";
      if (!ct.includes("json")) { L.warn(`check-session: не-JSON (${ct})`); return false; }
      const j = await r.json();
      if (j && j.auth === false) {
        notify("⚠️ Сессия истекла", "Перелогинься на Госуслугах и запусти скрипт заново.");
        stopAll("сессия истекла"); return false;
      }
      L.ok(`сессия жива (auth: ${j && j.auth})`);
      return true;
    } catch (e) { L.warn("keep-alive ошибка:", e.message); return false; }
  };

  // ===== проверка слотов =====
  const checkOne = async (orgId, cap) => {
    const label = cap.address ? `${cap.address} (заявка ${cap.parentOrderId})` : `заявка ${cap.parentOrderId}`;
    try {
      const r = await origFetch(cap.url, {
        method: "POST", credentials: "include",
        headers: { "Content-Type": "application/json;charset=UTF-8", "Accept": "application/json" },
        body: cap.body,
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const slots = ((await r.json()).slots) || [];
      const had = prevHad.get(orgId) || false;
      if (slots.length) {
        const now = Date.now(), last = lastNotifyAt.get(orgId) || 0;
        if (!had || now - last > CFG.REPEAT_MIN * 60000) {
          const times = slots.map((s) => fmtTime(s.visitTime)).join(", ");
          const link  = cap.inviteUrl || `https://www.gosuslugi.ru/600101/1/booking?parentOrderId=${cap.parentOrderId}`;
          notify(`🟢 СЛОТ! ${label} (${slots.length} шт.)`, `запись доступна на время: ${times}\n${link}`);
          lastNotifyAt.set(orgId, now);
        } else {
          L.info(`${label}: слоты есть (${slots.length}), сигнал недавно был — тихо`);
        }
        prevHad.set(orgId, true);
      } else {
        L.info(`${label}: пусто`); prevHad.set(orgId, false);
      }
    } catch (e) { L.warn(`${label}: ${e.message}`); }
  };

  const checkAll = async () => {
    if (!captures.size) { L.warn(`в мониторинге 0 отделений — нечего проверять`); document.title = "⏳ нет отделений"; return; }
    console.group(`%c🔍 [${ts()}] Проверка слотов (${captures.size} отд.)`, "color:#08f;font-weight:bold");
    await Promise.all(Array.from(captures.entries()).map(([k, v]) => checkOne(k, v)));
    console.groupEnd();
    document.title = `⏳ слежу за ${captures.size} отд.`;
  };

  // ===== планировщики =====
  const scheduleWatch = () => {
    if (!running) return;
    const d = Math.max(60000, CFG.EVERY_MIN * 60000 + (Math.random() * 2 - 1) * CFG.JITTER_MIN * 60000);
    L.info(`⏰ следующая проверка слотов в ${hhmm(new Date(Date.now() + d))} (через ~${Math.round(d / 60000)} мин)`);
    window.__slotTimer = setTimeout(async () => {
      if (!running) return;
      await checkAll(); scheduleWatch();
    }, d);
  };
  const scheduleKA = () => {
    if (!running) return;
    const d = CFG.KEEP_ALIVE_MIN * 60000;
    L.info(`⏰ следующий keep-alive в ${hhmm(new Date(Date.now() + d))}`);
    window.__kaTimer = setTimeout(async () => {
      if (!running) return;
      await keepAlive(); scheduleKA();
    }, d);
  };
  const scheduleRefresh = () => {
    if (!running) return;
    const d = CFG.REFRESH_FEEDS_MIN * 60000;
    L.info(`⏰ следующий refresh /feeds/ в ${hhmm(new Date(Date.now() + d))}`);
    window.__refreshTimer = setTimeout(async () => {
      if (!running) return;
      try { const { active, allMvd } = await fetchActiveOrders(); applyOrders(active, allMvd, false); }
      catch (e) { L.warn(`refresh feeds: ${e.message}`); }
      scheduleRefresh();
    }, d);
  };
  const scheduleHeartbeat = () => {
    if (!running) return;
    const d = CFG.HEARTBEAT_H * 3600000;
    L.info(`⏰ следующий heartbeat в TG в ${hhmm(new Date(Date.now() + d))}`);
    window.__hbTimer = setTimeout(() => {
      if (!running) return;
      const msg = captures.size
        ? `💓 Сторож жив. Под мониторингом ${captures.size} отд. Проверка каждые ${CFG.EVERY_MIN} мин.`
        : `💓 Сторож жив. Отделений в мониторинге нет.`;
      tg(msg); L.info("💓 heartbeat → TG");
      scheduleHeartbeat();
    }, d);
  };

  // ===== стоп =====
  const stopAll = (reason) => {
    if (!running) return false;
    clearTimeout(window.__slotTimer);
    clearTimeout(window.__kaTimer);
    clearTimeout(window.__refreshTimer);
    clearTimeout(window.__hbTimer);
    running = false; document.title = "⏹ остановлено";
    L.ok(`мониторинг остановлен (${reason})`);
    return true;
  };
  window.__stopSlotWatch = () => { if (stopAll("вручную")) tg("⏹ Сторож остановлен вручную."); };

  // ===== старт =====
  const start = async () => {
    if (running) { L.warn("повторный запуск проигнорирован"); return; }
    running = true;

    L.big("▶ Запускаю watchman v4");
    clearTimeout(window.__slotTimer); clearTimeout(window.__kaTimer);
    clearTimeout(window.__refreshTimer); clearTimeout(window.__hbTimer);

    L.info(`окружение: AudioContext = ${typeof AudioContext !== "undefined" ? "ok" : "НЕТ"}, `
      + `Notification = ${typeof Notification !== "undefined" ? Notification.permission : "НЕТ"}`);
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().then((p) => L.info(`Notification.permission → ${p}`));
    } else if (typeof Notification !== "undefined" && Notification.permission === "denied") {
      L.warn("браузерные уведомления ЗАПРЕЩЕНЫ — разреши в настройках сайта, иначе только звук+TG");
    }

    loadCache();

    let active = [], allMvd = [];
    try {
      ({ active, allMvd } = await fetchActiveOrders());
      applyOrders(active, allMvd, true);
    } catch (e) {
      L.err(`fetch /feeds/ упал: ${e.message}`);
      notify("⚠️ Не удалось получить /feeds/", e.message + ". Скорее всего сессия не активна.");
      running = false; return;
    }

    if (allMvd.length) {
      console.log("%cЗаявки по загранпаспорту/МВД из /feeds/:", "font-weight:bold");
      console.table(allMvd.map((o) => ({
        orderId: o.orderId, status: o.status, title: o.title,
        ready: o.inviteUrl ? "✓" : "—", inviteUrl: o.inviteUrl || "",
      })));
    }

    // ⚡ harvest: для каждой active заявки без capture — один POST /api/service/booking.
    // Никаких iframe, никаких ожиданий — параллельный fetch, всё закончится за ~1-2 сек.
    let watchedOrders = new Set();
    for (const cap of captures.values()) if (cap.parentOrderId) watchedOrders.add(cap.parentOrderId);
    const needsHarvest = active.filter((o) => !watchedOrders.has(o.orderId));
    if (needsHarvest.length) {
      L.info(`harvest: дёргаю /api/service/booking для ${needsHarvest.length} заявок параллельно`);
      const results = await Promise.all(needsHarvest.map((o) =>
        harvestOrder(o).catch((e) => { L.warn(`harvest ${o.orderId}: ${e.message}`); return null; }).then((res) => ({ o, res }))
      ));
      let added = 0;
      for (const { o, res } of results) {
        if (!res) continue;
        const map = SERVICE_MAP[o.passCode] || DEFAULT_MAP;
        addCapture(o.orderId, res.orgId, res.address, map, o.inviteUrl);
        L.ok(`✔ заявка ${o.orderId} → orgId=${res.orgId}, ${res.address}`);
        added++;
      }
      L.info(`harvest итог: добавлено ${added} отделений, всего в мониторинге ${captures.size}`);
    }

    if (captures.size) {
      console.log("%cОтделения под мониторингом:", "font-weight:bold");
      console.table(Array.from(captures.entries()).map(([orgId, v]) => ({
        orgId, address: v.address || "(адрес не пойман)", parentOrderId: v.parentOrderId || "—",
      })));
    }

    // финальная сводка для TG
    const watched = new Set();
    for (const cap of captures.values()) if (cap.parentOrderId) watched.add(cap.parentOrderId);
    const missing = active.filter((o) => !watched.has(o.orderId));

    const intro = [];
    intro.push(`▶ Сторож запущен (v4)`);
    if (captures.size) {
      intro.push(``);
      intro.push(`Слежу за заявками:`);
      for (const [orgId, v] of captures.entries()) {
        intro.push(`• ${v.address || `orgId ${orgId}`}${v.parentOrderId ? ` ← заявка ${v.parentOrderId}` : ""}`);
        const o = v.parentOrderId && orderById.get(v.parentOrderId);
        if (o && o.feedId) intro.push(`  https://lk.gosuslugi.ru/order/${o.feedId}`);
      }
    }
    if (missing.length) {
      intro.push(``);
      intro.push(`⚠ Для ${missing.length} заявки/-ок не удалось получить отделение через /api/service/booking — возможно, тип услуги не в SERVICE_MAP, либо у заявки ещё не выбрано отделение. Заявки:`);
      for (const m of missing) intro.push(`• ${m.title || "заявка"} (orderId ${m.orderId}, passCode ${m.passCode || "?"})`);
    }
    intro.push(``);
    intro.push(`⚙ Проверка слотов: каждые ~${CFG.EVERY_MIN} мин`);
    intro.push(`⚙ Продление сессии: каждые ${CFG.KEEP_ALIVE_MIN} мин`);
    intro.push(`⚙ Heartbeat в TG: раз в ${CFG.HEARTBEAT_H} ч`);
    tg(intro.join("\n"));

    L.info("---------------------------------------------");
    await keepAlive();   scheduleKA();
    await checkAll();    scheduleWatch();
    scheduleRefresh();
    scheduleHeartbeat();
    L.ok(`готов. остановить → __stopSlotWatch()`);
  };

  start();
})();
