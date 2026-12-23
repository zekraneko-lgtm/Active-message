/* 主动消息 (Active Message)
 * 三种触发方式，共用一个生成通道：
 *   ① 空闲：活跃时段内累计「多久没说话」超过阈值
 *   ② 定时：一次 / 每天 / 倒计时（用户自己设的）
 *   ③ 自调度：角色在回复里写 <找老婆 22:00> / <找老婆 +30>，到点自己来找你
 *
 * 生成方式：setExtensionPrompt 注入一条看不见的情境提示 → generate('normal')。
 * 也就是说回复走角色卡的系统提示词，正常带 <推送> 标记，由推送脚本负责通知。
 */

const MODULE = 'active_message';
const HINT_KEY = 'gg_active_message_hint';
const STATE_KEY = 'gg_active_message_state';
const TICK_MS = 30 * 1000;

// 自调度标记：<找老婆 22:00> 或 <找老婆 +30>
const SELF_TAG_RE = /^[ \t]*<找老婆\s*(\d{1,2}:\d{2}|[+＋]\d+)\s*>[^\n]*$/gm;
const CANCEL_TAG_RE = /^[ \t]*<取消找老婆(?:\s*(\d{1,2}:\d{2}|[+＋]\d+))?\s*>[^\n]*$/gm;
const DEFAULT_SELF_PROMPT = '（现在是 {time}，已经到了你之前决定主动发消息的时间了。）';

// extension_prompt_types.IN_CHAT = 1, extension_prompt_roles.SYSTEM = 0
const PROMPT_IN_CHAT = 1;
const PROMPT_ROLE_SYSTEM = 0;

const LOG = (...a) => console.log('[主动]', ...a);

/* ================= 默认配置 ================= */

const DEFAULTS = {
    enabled: false,
    idleEnabled: true,
    idleMinutes: 30,
    idleJitter: 10,
    idlePrompt: '',
    scheduleEnabled: false,
    activeStart: '09:00',
    activeEnd: '24:00',
    ignoreQuietForSchedule: false,
    maxPerDay: 6,
    // 自调度（角色在回复里写 <找老婆 …>）
    selfPrompt: '',
    selfMaxPending: 5,
    selfMaxLeadHours: 12,
    selfMissedHours: 6,
    selfScheduled: [],
    selfProcessed: [],
    // 后台状态（时间轴）注入
    stateTemplate: '',
    stateInjectEnabled: true,
    items: [],
    history: [],
    state: {
        idleAccumMs: 0,
        lastTickAt: 0,
        thresholdMs: 0,
        todayDate: '',
        todayCount: 0,
    },
};

/* ================= 配置读写 ================= */

function ctx() {
    try {
        return typeof SillyTavern !== 'undefined' && SillyTavern.getContext
            ? SillyTavern.getContext()
            : null;
    } catch (e) { return null; }
}

let cfg = null;

function loadConfig() {
    const c = ctx();
    if (!c) return null;
    if (!c.extensionSettings) c.extensionSettings = {};
    const saved = c.extensionSettings[MODULE];
    cfg = Object.assign({}, DEFAULTS, saved || {});
    cfg.state = Object.assign({}, DEFAULTS.state, (saved && saved.state) || {});
    if (!Array.isArray(cfg.items)) cfg.items = [];
    if (!Array.isArray(cfg.history)) cfg.history = [];
    if (!Array.isArray(cfg.selfScheduled)) cfg.selfScheduled = [];
    if (!Array.isArray(cfg.selfProcessed)) cfg.selfProcessed = [];
    c.extensionSettings[MODULE] = cfg;
    return cfg;
}

function save() {
    const c = ctx();
    if (!c) return;
    try {
        c.extensionSettings[MODULE] = cfg;
        c.saveSettingsDebounced();
        syncStatePrompt();
    } catch (e) { LOG('保存失败', e); }
}

/* ================= 时间段解析 ================= */

/** 把 "9"、"09"、"9:30"、"24:00" 解析成分钟数；end 允许 24:00 = 1440 */
function parseClock(raw, isEnd) {
    if (raw === null || raw === undefined) return null;
    const s = String(raw).trim();
    if (!s) return null;
    const m = s.match(/^(\d{1,2})(?:[:：](\d{1,2}))?$/);
    if (!m) return null;
    const h = parseInt(m[1], 10);
    const mi = m[2] === undefined ? 0 : parseInt(m[2], 10);
    if (isEnd && h === 24 && mi === 0) return 24 * 60;
    if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
    return h * 60 + mi;
}

/** 是否在活跃时段内（支持跨午夜，如 22:00-02:00） */
function inActiveWindow(date) {
    const start = parseClock(cfg.activeStart, false);
    const end = parseClock(cfg.activeEnd, true);
    if (start === null || end === null) return true;      // 填错就当没有限制
    if (start === end) return true;
    const cur = date.getHours() * 60 + date.getMinutes();
    if (start < end) return cur >= start && cur < end;
    return cur >= start || cur < end;                     // 跨午夜
}

function fmtClock(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

/* ================= 每日额度 ================= */

function todayKey() {
    const d = new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

function refreshDaily() {
    const key = todayKey();
    if (cfg.state.todayDate !== key) {
        cfg.state.todayDate = key;
        cfg.state.todayCount = 0;
    }
}

function quotaLeft() {
    refreshDaily();
    return cfg.state.todayCount < Number(cfg.maxPerDay || 0);
}

function countUsed() {
    refreshDaily();
    return cfg.state.todayCount;
}

function pushHistory(text, source) {
    cfg.history.unshift({ at: Date.now(), source, text: String(text || '').slice(0, 80) });
    cfg.history = cfg.history.slice(0, 50);
}

/* ================= 生成 ================= */

let generating = false;

const DEFAULT_IDLE_PROMPT = '（现在是 {time}，你和对方已经 {gap} 分钟没有说话了。你想起了 TA，决定主动发一条消息。）';

function buildIdleHint(gapMinutes) {
    const now = new Date();
    const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    const tpl = (cfg && cfg.idlePrompt && String(cfg.idlePrompt).trim()) || DEFAULT_IDLE_PROMPT;
    return String(tpl)
        .replace(/\{time\}/g, hhmm)
        .replace(/\{gap\}/g, String(gapMinutes));
}

async function speak(hint, source) {
    const c = ctx();
    if (!c) { LOG('没有上下文'); return false; }
    if (generating) { LOG('正在生成，跳过'); return false; }
    if (!c.chatId) { LOG('没有打开的聊天'); return false; }
    if (c.groupId) { LOG('群聊不主动'); return false; }
    if (!quotaLeft()) { LOG('今日额度用完'); return false; }

    generating = true;
    try {
        LOG('触发（' + source + '）');
        c.setExtensionPrompt(HINT_KEY, hint, PROMPT_IN_CHAT, 0, false, PROMPT_ROLE_SYSTEM);
        await c.generate('normal');
        cfg.state.todayCount = countUsed() + 1;
        cfg.state.idleAccumMs = 0;
        cfg.state.thresholdMs = 0;          // 下次重新随机阈值
        pushHistory(hint, source);
        save();
        return true;
    } catch (e) {
        LOG('生成失败', e);
        if (typeof toastr !== 'undefined') toastr.error(String(e && e.message ? e.message : e), '主动消息');
        return false;
    } finally {
        try { c.setExtensionPrompt(HINT_KEY, '', PROMPT_IN_CHAT, 0, false, PROMPT_ROLE_SYSTEM); } catch (e) { }
        generating = false;
    }
}

/* ================= 空闲触发 ================= */

function idleThresholdMs() {
    if (!cfg.state.thresholdMs || cfg.state.thresholdMs <= 0) {
        const base = Math.max(1, Number(cfg.idleMinutes) || 30) * 60000;
        const jitter = (Number(cfg.idleJitter) || 0) * 60000;
        const delta = (Math.random() * 2 - 1) * jitter;
        cfg.state.thresholdMs = Math.max(60000, Math.round(base + delta));
    }
    return cfg.state.thresholdMs;
}

function onMessageActivity() {
    cfg.state.idleAccumMs = 0;
    cfg.state.thresholdMs = 0;
    cfg.state.lastTickAt = Date.now();
    save();
}

/* ================= 定时任务 ================= */

function nextDailyAt(hhmm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return 0;
    const now = new Date();
    const t = new Date(now);
    t.setHours(parseInt(m[1], 10), parseInt(m[2], 10), 0, 0);
    if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
    return t.getTime();
}

function computeNextAt(item) {
    const now = Date.now();
    if (item.type === 'once') {
        return item.at && item.at > now ? item.at : 0;
    }
    if (item.type === 'daily') {
        return nextDailyAt(item.time);
    }
    if (item.type === 'timer') {
        if (item.remaining === 0 && item.repeats > 0) return 0;   // 次数用完
        return now + Math.max(1, Number(item.intervalSec) || 60) * 1000;
    }
    return 0;
}

function fireItem(item) {
    const hintText = item.prompt || '（你想起了对方，主动发一条消息过去。）';
    void speak(hintText, item.type).then(() => {
        if (item.type === 'timer' && item.repeats > 0) {
            item.remaining = Math.max(0, (item.remaining || item.repeats) - 1);
        }
        item.lastAt = Date.now();
        item.nextAt = computeNextAt(item);
        if (item.type === 'once') item.enabled = false;
        save();
        renderAll();
    });
}

/* ================= 自调度（<找老婆 …>） ================= */

function parseSelfSpec(spec) {
    const raw = String(spec || '').trim();
    if (!raw) return 0;

    // 相对时间：<找老婆 +30>
    if (/^[+＋]\d+$/.test(raw)) {
        const mins = parseInt(raw.replace(/[+＋]/, ''), 10);
        if (!mins || mins < 1) return 0;
        return Date.now() + mins * 60000;
    }

    // 绝对时间：<找老婆 22:00>，已过则顺延到明天
    const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
    if (!m) return 0;
    const h = parseInt(m[1], 10);
    const mi = parseInt(m[2], 10);
    if (h > 23 || mi > 59) return 0;
    const d = new Date();
    d.setHours(h, mi, 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return d.getTime();
}

function selfPromptText(item, lateMinutes) {
    const now = new Date();
    const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    const tpl = String(cfg.selfPrompt || '').trim() || DEFAULT_SELF_PROMPT;
    let out = String(tpl)
        .replace(/\{time\}/g, hhmm);
    if (lateMinutes > 1) out += `（比原定时间晚了 ${lateMinutes} 分钟。）`;
    return out;
}

/* ================= 给模型看的时间轴 ================= */

function fmtDueTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((dayStart(d) - dayStart(now)) / 86400000);
    if (diff === 0) return '今天 ' + hhmm;
    if (diff === 1) return '明天 ' + hhmm;
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
}

/** 估算下一次空闲触发的时间（按分钟模拟活跃时段，最多看 48 小时） */
function estimateIdleFireAt(now) {
    if (!cfg.idleEnabled) return 0;
    if (!quotaLeft()) return 0;

    let remaining = Math.max(0, idleThresholdMs() - (cfg.state.idleAccumMs || 0));
    if (remaining <= 0) return now;

    const step = 60000;
    let t = now;
    for (let i = 0; i < 60 * 48; i++) {
        if (inActiveWindow(new Date(t))) {
            if (remaining <= step) return t + remaining;
            remaining -= step;
        }
        t += step;
    }
    return 0;
}

/** 拼出时间轴列表；没有任何事件时返回「（暂无）」 */
function buildTimelineText() {
    if (!cfg || !cfg.enabled) return '（暂无）';

    const c = ctx();
    const now = Date.now();
    const events = [];

    const idleAt = estimateIdleFireAt(now);
    if (idleAt) {
        events.push({
            at: idleAt,
            label: `空闲触发（对方约 ${cfg.idleMinutes} 分钟没说话时自动叫你来；中间再聊会自动顺延）`,
        });
    }

    if (cfg.scheduleEnabled) {
        for (const item of cfg.items) {
            if (!item.enabled) continue;
            if (!item.nextAt) item.nextAt = computeNextAt(item);
            if (item.nextAt && item.nextAt > now) {
                events.push({ at: item.nextAt, label: '定时任务' });
            }
        }
    }

    const chatId = c && c.chatId;
    for (const item of cfg.selfScheduled) {
        if (chatId && item.chatId && item.chatId !== chatId) continue;
        if (item.dueAt > now) events.push({ at: item.dueAt, label: '你预约的' });
    }

    if (!events.length) return '（暂无）';

    events.sort((a, b) => a.at - b.at);
    return events.map((e) => `· ${fmtDueTime(e.at)}  ${e.label}`).join('\n');
}

const DEFAULT_STATE_TEMPLATE = [
    '（后台状态，仅你可见，不要在回复里提及）',
    '现在是 {time}。',
    '接下来会自动触发你主动联系对方的时间：',
    '{timeline}',
    '想更早或另找时间，可以写 <找老婆 HH:mm> 或 <找老婆 +N>；已经列出的时间不用重复预约。',
    '要取消：<取消找老婆 HH:mm>（不带时间 = 全部取消）。',
].join('\n');

/** 拼出注入给模型的「后台状态」 */
function buildStatePrompt() {
    if (!cfg || !cfg.enabled) return '';

    const nowDate = new Date();
    const hhmm = String(nowDate.getHours()).padStart(2, '0') + ':' + String(nowDate.getMinutes()).padStart(2, '0');
    const tpl = String(cfg.stateTemplate || '').trim() || DEFAULT_STATE_TEMPLATE;

    return String(tpl)
        .replace(/\{time\}/g, hhmm)
        .replace(/\{timeline\}/g, buildTimelineText());
}

function syncStatePrompt() {
    const c = ctx();
    if (!c || typeof c.setExtensionPrompt !== 'function') return;
    const text = cfg && cfg.stateInjectEnabled !== false ? buildStatePrompt() : '';
    try {
        c.setExtensionPrompt(STATE_KEY, text, PROMPT_IN_CHAT, 0, false, PROMPT_ROLE_SYSTEM);
    } catch (e) { }
}

/** 扫描最后一条 AI 消息里的 <找老婆 …> 标记，登记待触发 */
function scanSelfSchedule() {
    if (!cfg) return;
    const c = ctx();
    if (!c || !c.chatId || !Array.isArray(c.chat) || !c.chat.length) return;

    const idx = c.chat.length - 1;
    const msg = c.chat[idx];
    if (!msg || msg.is_user || msg.is_system) return;

    const text = String(msg.mes || '');
    if (!text.includes('找老婆')) return;

    let m;
    let changed = false;

    // 先处理取消：<取消找老婆 22:00>（按 HH:mm 匹配，不限日期）/ <取消找老婆> 取消当前聊天的全部
    const cancelRe = new RegExp(CANCEL_TAG_RE.source, CANCEL_TAG_RE.flags);
    let cm;
    while ((cm = cancelRe.exec(text)) !== null) {
        const spec = cm[1];
        const before = cfg.selfScheduled.length;

        if (!spec) {
            cfg.selfScheduled = cfg.selfScheduled.filter((x) => x.chatId !== c.chatId);
        } else if (/^[+＋]\d+$/.test(spec)) {
            const due = parseSelfSpec(spec);
            cfg.selfScheduled = due
                ? cfg.selfScheduled.filter((x) => !(x.chatId === c.chatId && Math.abs(x.dueAt - due) < 60000))
                : cfg.selfScheduled;
        } else {
            const tm = /^(\d{1,2}):(\d{2})$/.exec(spec);
            cfg.selfScheduled = tm
                ? cfg.selfScheduled.filter((x) => {
                    if (x.chatId !== c.chatId) return true;
                    const d = new Date(x.dueAt);
                    return !(d.getHours() === parseInt(tm[1], 10) && d.getMinutes() === parseInt(tm[2], 10));
                })
                : cfg.selfScheduled;
        }

        if (cfg.selfScheduled.length !== before) {
            changed = true;
            LOG('已取消预约：', spec || '全部');
        }
    }

    const re = new RegExp(SELF_TAG_RE.source, SELF_TAG_RE.flags);

    while ((m = re.exec(text)) !== null) {
        const spec = m[1];
        const dueAt = parseSelfSpec(spec);
        if (!dueAt) { LOG('无法解析时间，忽略：', spec); continue; }

        const key = `${c.chatId}:${idx}:${msg.send_date || ''}:${spec}`;
        if (cfg.selfProcessed.includes(key)) continue;

        const now = Date.now();
        if (dueAt - now > Number(cfg.selfMaxLeadHours || 12) * 3600000) {
            LOG('约得太远，忽略：', spec);
            continue;
        }
        if (cfg.selfScheduled.length >= Number(cfg.selfMaxPending || 5)) {
            LOG('待触发已满，忽略：', spec);
            continue;
        }
        if (cfg.selfScheduled.some((x) => Math.abs(x.dueAt - dueAt) < 60000)) {
            LOG('同一分钟已有预约，忽略：', spec);
            continue;
        }

        cfg.selfScheduled.push({
            id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
            dueAt,
            spec,
            chatId: c.chatId,
            createdAt: now,
            retryAfter: 0,
        });
        cfg.selfProcessed.push(key);
        cfg.selfProcessed = cfg.selfProcessed.slice(-200);
        changed = true;
        LOG('已预约：', new Date(dueAt).toLocaleString());
    }

    if (changed) { save(); renderAll(); }
}

function triggerSelf(item, overdueMs) {
    const late = Math.max(0, Math.round(overdueMs / 60000));
    void speak(selfPromptText(item, late), late > 1 ? 'self-late' : 'self').then((ok) => {
        if (ok) {
            cfg.selfScheduled = cfg.selfScheduled.filter((x) => x.id !== item.id);
        } else {
            item.retryAfter = Date.now() + 60000;
        }
        save();
        renderAll();
    });
}

/** 处理到点的自调度（tick 里调用，返回是否处理了一条） */
function processSelfDue(now, inWin) {
    if (!cfg.selfScheduled.length) return false;

    for (const item of cfg.selfScheduled.slice()) {
        if (item.dueAt > now) continue;
        if (item.retryAfter && item.retryAfter > now) continue;

        const overdue = now - item.dueAt;
        if (overdue > Number(cfg.selfMissedHours || 6) * 3600000) {
            LOG('预约过期被丢弃：', new Date(item.dueAt).toLocaleString());
            cfg.selfScheduled = cfg.selfScheduled.filter((x) => x.id !== item.id);
            save();
            continue;
        }

        const c = ctx();
        if (!c || c.chatId !== item.chatId) continue;   // 不在那个聊天，先留着
        if (!inWin) continue;                            // 不在活跃时段
        if (generating) {
            item.retryAfter = now + 60000;               // 正在生成，等一分钟
            save();
            continue;
        }

        triggerSelf(item, overdue);
        return true;
    }
    return false;
}

/* ================= 主循环 ================= */

let timerId = null;

function tick() {
    try {
        if (!cfg || !cfg.enabled) return;
        const now = Date.now();
        const d = new Date(now);
        const inWin = inActiveWindow(d);

        // ---- 自调度（角色自己约的时间）优先 ----
        processSelfDue(now, inWin);

        // ---- 空闲计时：只累计活跃时段内的时间 ----
        const last = cfg.state.lastTickAt || now;
        const delta = Math.max(0, Math.min(now - last, 5 * 60000));   // 防休眠回来的巨大跳跃
        cfg.state.lastTickAt = now;
        if (inWin) cfg.state.idleAccumMs = (cfg.state.idleAccumMs || 0) + delta;

        if (cfg.idleEnabled && cfg.enabled && inWin && !generating && quotaLeft()) {
            const gap = cfg.state.idleAccumMs;
            if (gap >= idleThresholdMs()) {
                void speak(buildIdleHint(Math.round(gap / 60000)), 'idle');
                cfg.state.idleAccumMs = 0;
            }
        }

        // ---- 定时任务 ----
        if (cfg.scheduleEnabled) {
            const canRun = cfg.ignoreQuietForSchedule || inWin;
            for (const item of cfg.items) {
                if (!item.enabled) continue;
                if (!item.nextAt) item.nextAt = computeNextAt(item);
                if (!item.nextAt) continue;
                if (item.nextAt > now) continue;
                if (!canRun) {
                    item.nextAt = computeNextAt(item);   // 跳过这次，排下一次
                    continue;
                }
                fireItem(item);
                break;                                   // 一次只触发一条
            }
        }

        save();
        renderStatus();
    } catch (e) {
        LOG('循环出错', e);
    }
}

function startTimer() {
    if (timerId) return;
    try {
        // 后台 setInterval 会被节流，Worker 不会
        const src = 'let t=null;onmessage=e=>{if(e.data.cmd==="start"){if(t)clearInterval(t);t=setInterval(()=>postMessage(0),e.data.ms)}else{clearInterval(t);t=null}};';
        const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        const w = new Worker(url);
        w.onmessage = tick;
        w.postMessage({ cmd: 'start', ms: TICK_MS });
        timerId = { worker: w };
        LOG('计时器已启动（Worker）');
    } catch (e) {
        timerId = { interval: setInterval(tick, TICK_MS) };
        LOG('Worker 不可用，退回 setInterval');
    }
}

/* ================= 面板 ================= */

const PANEL_HTML = `
<div id="am_container" class="extension-container">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>主动消息</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div id="am_nav" style="display:flex; gap:6px; margin-bottom:8px; flex-wrap:wrap;">
        <div class="menu_button interactable am-nav-item" data-tab="global">全局设置</div>
        <div class="menu_button interactable am-nav-item" data-tab="schedule">定时任务</div>
        <div class="menu_button interactable am-nav-item" data-tab="self">预约</div>
        <div class="menu_button interactable am-nav-item" data-tab="history">记录</div>
      </div>

      <div id="am_sec_global">
        <fieldset>
          <legend>总开关</legend>
          <label><input type="checkbox" id="am_enabled"> 启用主动消息</label>
          <div id="am_status" class="am-status">状态加载中…</div>
        </fieldset>

        <fieldset>
          <legend>空闲触发</legend>
          <label><input type="checkbox" id="am_idle_enabled"> 启用（你不说话太久，TA 主动找你）</label>
          <div class="am-row">
            <label for="am_idle_minutes">多久没说话：</label>
            <input type="number" id="am_idle_minutes" min="1" max="1440" step="1" style="width:80px">
            <span>分钟</span>
          </div>
          <div class="am-row">
            <label for="am_idle_jitter">随机浮动：</label>
            <span>±</span>
            <input type="number" id="am_idle_jitter" min="0" max="240" step="1" style="width:70px">
            <span>分钟</span>
          </div>
          <small>只在活跃时段内累计时间；期间你或 TA 说话都会重新计时。</small>
          <div class="am-row" style="margin-top:10px">
            <label for="am_idle_prompt">触发时发给模型的提示词：</label>
          </div>
          <textarea id="am_idle_prompt" class="text_pole" rows="3" placeholder="（现在是 {time}，你和对方已经 {gap} 分钟没有说话了。你想起了 TA，决定主动发一条消息。）"></textarea>
          <small>可用占位符：<code>{time}</code> 当前时间、<code>{gap}</code> 间隔分钟数。留空则用上面这段默认文案。</small>
        </fieldset>

        <fieldset>
          <legend>活跃时段</legend>
          <div class="am-row">
            <input type="text" id="am_active_start" class="text_pole" style="width:110px" placeholder="09:00">
            <span>到</span>
            <input type="text" id="am_active_end" class="text_pole" style="width:110px" placeholder="24:00">
          </div>
          <small>可直接写 <code>9</code>、<code>09:30</code>、<code>24:00</code>；跨午夜写 <code>22:00</code> 到 <code>02:00</code>。</small>
        </fieldset>

        <fieldset>
          <legend>自调度（角色自己约时间）</legend>
          <small>角色在回复里写 <code>&lt;找老婆 22:00&gt;</code> 或 <code>&lt;找老婆 +30&gt;</code>，到点自动触发；取消写 <code>&lt;取消找老婆 22:00&gt;</code>（不带时间 = 全部取消）。</small>
          <div class="am-row" style="margin-top:10px">
            <label for="am_self_prompt">触发时发给模型的提示词：</label>
          </div>
          <textarea id="am_self_prompt" class="text_pole" rows="2" placeholder="（现在是 {time}，已经到了你之前决定主动发消息的时间了。）"></textarea>
          <small>可用占位符：<code>{time}</code> 当前时间。留空则用默认文案。</small>
          <div class="am-row">
            <label for="am_self_max_pending">待触发上限：</label>
            <input type="number" id="am_self_max_pending" min="1" max="50" step="1" style="width:70px">
            <span>条</span>
            <label for="am_self_max_lead" style="margin-left:8px">最长约：</label>
            <input type="number" id="am_self_max_lead" min="1" max="168" step="1" style="width:70px">
            <span>小时</span>
          </div>
          <div class="am-row">
            <label for="am_self_missed">错过多久内补发：</label>
            <input type="number" id="am_self_missed" min="1" max="72" step="1" style="width:70px">
            <span>小时</span>
          </div>
        </fieldset>

        <fieldset>
          <legend>给模型的后台状态（时间轴）</legend>
          <label><input type="checkbox" id="am_state_inject"> 自动注入（放在对话末尾，不显示在聊天里）</label>
          <small>关掉后可在预设 / 角色卡里写 <code>{{activeTimeline}}</code>，只插入时间轴列表。</small>
          <div class="am-row" style="margin-top:10px">
            <label for="am_state_template">注入模板：</label>
          </div>
          <textarea id="am_state_template" class="text_pole" rows="6" placeholder="（后台状态，仅你可见，不要在回复里提及）&#10;现在是 {time}。&#10;接下来会自动触发你主动联系对方的时间：&#10;{timeline}"></textarea>
          <small>可用占位符：<code>{time}</code> 当前时间、<code>{timeline}</code> 时间轴列表；ST 宏（<code>{{user}}</code> 等）也会生效。留空用默认模板。</small>
        </fieldset>

        <fieldset>
          <legend>限制</legend>
          <div class="am-row">
            <label for="am_max_per_day">每天最多：</label>
            <input type="number" id="am_max_per_day" min="0" max="99" step="1" style="width:70px">
            <span>条</span>
          </div>
        </fieldset>
      </div>

      <div id="am_sec_schedule" style="display:none">
        <fieldset>
          <legend>定时触发</legend>
          <label><input type="checkbox" id="am_schedule_enabled"> 启用定时任务</label>
          <label style="margin-left:12px"><input type="checkbox" id="am_ignore_quiet"> 忽略活跃时段</label>
        </fieldset>

        <fieldset>
          <legend>新增任务</legend>
          <div class="am-row">
            <label><input type="radio" name="am_new_type" value="once" checked> 一次</label>
            <label><input type="radio" name="am_new_type" value="daily"> 每天</label>
            <label><input type="radio" name="am_new_type" value="timer"> 倒计时</label>
          </div>
          <div class="am-row" id="am_form_once">
            <label for="am_once_time">时间：</label>
            <input type="datetime-local" id="am_once_time" class="text_pole">
          </div>
          <div class="am-row" id="am_form_daily" style="display:none">
            <label for="am_daily_time">每天：</label>
            <input type="time" id="am_daily_time" class="text_pole">
          </div>
          <div class="am-row" id="am_form_timer" style="display:none">
            <label for="am_timer_sec">间隔（秒）：</label>
            <input type="number" id="am_timer_sec" min="1" value="3600" style="width:90px">
            <label for="am_timer_repeats" style="margin-left:8px">重复（0=无限）：</label>
            <input type="number" id="am_timer_repeats" min="0" value="1" style="width:70px">
          </div>
          <div class="am-row">
            <label for="am_new_prompt">提示词：</label>
          </div>
          <textarea id="am_new_prompt" class="text_pole" rows="3" placeholder="（现在是深夜，你想起了对方，主动发一条消息。）"></textarea>
          <div class="am-row"><button type="button" id="am_add_item" class="menu_button">添加</button></div>
        </fieldset>

        <fieldset>
          <legend>任务列表</legend>
          <div id="am_items"></div>
        </fieldset>
      </div>

      <div id="am_sec_self" style="display:none">
        <fieldset>
          <legend>预约</legend>
          <small>角色自己约的时间，到点会主动来找你。</small>
          <div id="am_self_list" style="margin-top:8px"></div>
        </fieldset>
      </div>

      <div id="am_sec_history" style="display:none">
        <fieldset>
          <legend>触发记录</legend>
          <div class="am-row">
            <button type="button" id="am_clear_history" class="menu_button">清空</button>
          </div>
          <div id="am_history"></div>
        </fieldset>
      </div>
    </div>
  </div>
</div>`;

function $(sel) { return document.querySelector(sel); }
function $all(sel) { return Array.from(document.querySelectorAll(sel)); }

function bindPanel() {
    // 不同版本酒馆的挂载点不同，按顺序找
    const host = document.getElementById('extensions_settings')
        || document.getElementById('extensions_settings2')
        || document.getElementById('extensions_settings3');
    if (!host) { setTimeout(bindPanel, 500); return; }
    if (document.getElementById('am_container')) return;
    host.insertAdjacentHTML('beforeend', PANEL_HTML);

    $('#am_nav').addEventListener('click', (e) => {
        const t = e.target.closest('.am-nav-item');
        if (!t) return;
        switchTab(t.dataset.tab);
    });

    const bindCheck = (sel, key, after) => {
        const el = $(sel);
        if (!el) return;
        el.checked = !!cfg[key];
        el.addEventListener('change', () => {
            cfg[key] = el.checked;
            save();
            if (after) after();
            renderStatus();
        });
    };
    const bindNum = (sel, key) => {
        const el = $(sel);
        if (!el) return;
        el.value = cfg[key];
        el.addEventListener('change', () => {
            const n = Number(el.value);
            cfg[key] = isNaN(n) ? DEFAULTS[key] : n;
            if (key === 'idleMinutes' || key === 'idleJitter') cfg.state.thresholdMs = 0;
            save();
            renderStatus();
        });
    };
    const bindText = (sel, key) => {
        const el = $(sel);
        if (!el) return;
        el.value = cfg[key];
        el.addEventListener('change', () => {
            cfg[key] = el.value.trim();
            save();
            renderStatus();
        });
    };

    bindCheck('#am_enabled', 'enabled');
    bindCheck('#am_idle_enabled', 'idleEnabled');
    bindCheck('#am_schedule_enabled', 'scheduleEnabled');
    bindCheck('#am_ignore_quiet', 'ignoreQuietForSchedule');
    bindNum('#am_idle_minutes', 'idleMinutes');
    bindNum('#am_idle_jitter', 'idleJitter');
    bindNum('#am_max_per_day', 'maxPerDay');
    bindText('#am_active_start', 'activeStart');
    bindText('#am_active_end', 'activeEnd');
    bindText('#am_idle_prompt', 'idlePrompt');
    bindText('#am_self_prompt', 'selfPrompt');
    bindCheck('#am_state_inject', 'stateInjectEnabled');
    bindText('#am_state_template', 'stateTemplate');
    bindNum('#am_self_max_pending', 'selfMaxPending');
    bindNum('#am_self_max_lead', 'selfMaxLeadHours');
    bindNum('#am_self_missed', 'selfMissedHours');

    $all('input[name="am_new_type"]').forEach((r) => {
        r.addEventListener('change', () => {
            const v = document.querySelector('input[name="am_new_type"]:checked').value;
            $('#am_form_once').style.display = v === 'once' ? '' : 'none';
            $('#am_form_daily').style.display = v === 'daily' ? '' : 'none';
            $('#am_form_timer').style.display = v === 'timer' ? '' : 'none';
        });
    });

    $('#am_add_item').addEventListener('click', addItem);
    $('#am_clear_history').addEventListener('click', () => {
        cfg.history = [];
        save();
        renderAll();
    });

    renderAll();
}

function switchTab(tab) {
    ['global', 'schedule', 'self', 'history'].forEach((t) => {
        const sec = $('#am_sec_' + t);
        if (sec) sec.style.display = t === tab ? '' : 'none';
    });
    $all('.am-nav-item').forEach((el) => {
        el.classList.toggle('am-nav-active', el.dataset.tab === tab);
    });
}

function addItem() {
    const type = document.querySelector('input[name="am_new_type"]:checked').value;
    const prompt = ($('#am_new_prompt').value || '').trim();
    const item = {
        id: 'i' + Date.now().toString(36),
        type,
        prompt,
        enabled: true,
        nextAt: 0,
        lastAt: 0,
    };

    if (type === 'once') {
        const v = $('#am_once_time').value;
        if (!v) { toastr.warning('请选择时间'); return; }
        item.at = new Date(v).getTime();
        if (!item.at || item.at <= Date.now()) { toastr.warning('时间必须在未来'); return; }
    } else if (type === 'daily') {
        const v = $('#am_daily_time').value;
        if (!/^\d{2}:\d{2}$/.test(v)) { toastr.warning('请选择每天的时间'); return; }
        item.time = v;
    } else {
        const sec = Number($('#am_timer_sec').value);
        const rep = Number($('#am_timer_repeats').value);
        if (!sec || sec < 1) { toastr.warning('间隔至少 1 秒'); return; }
        item.intervalSec = sec;
        item.repeats = rep > 0 ? rep : 0;
        item.remaining = item.repeats;
    }

    item.nextAt = computeNextAt(item);
    cfg.items.push(item);
    save();
    renderAll();
    toastr.success('已添加');
}

function renderStatus() {
    const el = $('#am_status');
    if (!el || !cfg) return;
    const inWin = inActiveWindow(new Date());
    const left = Math.max(0, Math.round((idleThresholdMs() - (cfg.state.idleAccumMs || 0)) / 60000));
    const parts = [];
    parts.push(cfg.enabled ? '已启用' : '已停用');
    parts.push(inWin ? '活跃时段内' : '活跃时段外（暂停）');
    if (cfg.idleEnabled) parts.push(`空闲 ${left} 分钟后触发`);
    parts.push(`今日 ${countUsed()}/${cfg.maxPerDay}`);
    el.textContent = parts.join(' · ');
}

function renderItems() {
    const host = $('#am_items');
    if (!host) return;
    if (!cfg.items.length) { host.innerHTML = '<small>还没有任务</small>'; return; }
    host.innerHTML = cfg.items.map((it) => {
        const next = it.nextAt ? new Date(it.nextAt).toLocaleString() : '—';
        const label = it.type === 'once' ? '一次' : it.type === 'daily' ? '每天 ' + (it.time || '') : `每 ${it.intervalSec}s`;
        return `<div class="am-item">
            <label><input type="checkbox" class="am-item-toggle" data-id="${it.id}" ${it.enabled ? 'checked' : ''}> ${label}</label>
            <span class="am-item-next">下次：${next}</span>
            <button type="button" class="menu_button am-item-del" data-id="${it.id}">删除</button>
        </div>`;
    }).join('');

    $all('.am-item-toggle').forEach((el) => el.addEventListener('change', () => {
        const it = cfg.items.find((x) => x.id === el.dataset.id);
        if (!it) return;
        it.enabled = el.checked;
        if (it.enabled && !it.nextAt) it.nextAt = computeNextAt(it);
        save();
        renderAll();
    }));
    $all('.am-item-del').forEach((el) => el.addEventListener('click', () => {
        cfg.items = cfg.items.filter((x) => x.id !== el.dataset.id);
        save();
        renderAll();
    }));
}

function renderHistory() {
    const host = $('#am_history');
    if (!host) return;
    if (!cfg.history.length) { host.innerHTML = '<small>还没有记录</small>'; return; }
    host.innerHTML = cfg.history.map((h) =>
        `<div class="am-history-row"><small>${new Date(h.at).toLocaleString()} · ${h.source}</small><div>${(h.text || '').replace(/</g, '&lt;')}</div></div>`
    ).join('');
}

function renderSelf() {
    const host = $('#am_self_list');
    if (!host) return;
    if (!cfg.selfScheduled.length) { host.innerHTML = '<small>还没有预约</small>'; return; }
    const sorted = cfg.selfScheduled.slice().sort((a, b) => a.dueAt - b.dueAt);
    host.innerHTML = sorted.map((it) => {
        const due = new Date(it.dueAt).toLocaleString();
        return `<div class="am-item">
            <div style="flex:1; min-width:0">
                <div>${due} <small>(${it.spec})</small></div>
            </div>
            <button type="button" class="menu_button am-self-del" data-id="${it.id}">取消</button>
        </div>`;
    }).join('');

    $all('.am-self-del').forEach((el) => el.addEventListener('click', () => {
        cfg.selfScheduled = cfg.selfScheduled.filter((x) => x.id !== el.dataset.id);
        save();
        renderAll();
    }));
}

function renderAll() {
    if (!cfg) return;
    renderStatus();
    renderItems();
    renderSelf();
    renderHistory();
}

/* ================= 启动 ================= */

let timelineMacroRegistered = false;

/** 注册 {{activeTimeline}} 宏：只返回时间轴列表（文字模板由用户在预设里自己写） */
function registerTimelineMacro() {
    if (timelineMacroRegistered) return;
    const c = ctx();
    if (!c) return;

    const handler = () => {
        try {
            let text = buildTimelineText();
            try {
                if (typeof c.substituteParams === 'function') text = c.substituteParams(text);
            } catch (e) { }
            return text;
        } catch (e) {
            return '（暂无）';
        }
    };

    try {
        if (c.macros && typeof c.macros.register === 'function') {
            try { c.macros.registry?.unregisterMacro?.('activeTimeline'); } catch (e) { }
            const def = c.macros.register('activeTimeline', {
                description: '主动消息：接下来会自动触发角色主动联系的时间轴',
                exampleUsage: ['{{activeTimeline}}'],
                handler,
            });
            timelineMacroRegistered = !!def;
            LOG(timelineMacroRegistered ? '宏 {{activeTimeline}} 已注册' : '宏 {{activeTimeline}} 注册失败');
            return;
        }
        if (typeof c.registerMacro === 'function') {
            c.registerMacro('activeTimeline', handler, '主动消息时间轴');
            timelineMacroRegistered = true;
            LOG('宏 {{activeTimeline}} 已注册（旧接口）');
        }
    } catch (e) {
        LOG('宏注册异常：', e);
    }
}

async function boot() {
    const c = ctx();
    if (!c) { setTimeout(boot, 500); return; }
    if (!loadConfig()) { setTimeout(boot, 500); return; }

    // 重置计时基准，避免刷新后被"离线上百年"直接触发
    cfg.state.lastTickAt = Date.now();
    if (!cfg.state.thresholdMs) idleThresholdMs();

    const types = c.eventTypes;
    const src = c.eventSource;
    if (src && types) {
        for (const name of ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'GENERATION_ENDED']) {
            const ev = types[name];
            if (ev) src.on(ev, onMessageActivity);
        }
        // 新消息到达后扫一遍 <找老婆 …>
        if (types.MESSAGE_RECEIVED) {
            src.on(types.MESSAGE_RECEIVED, () => {
                setTimeout(() => { try { scanSelfSchedule(); } catch (e) { LOG('扫描预约出错', e); } }, 300);
            });
        }
    }

    // 启动时也扫一次最后一条消息（上次可能没来得及登记）
    try { scanSelfSchedule(); } catch (e) { LOG('启动扫描出错', e); }

    bindPanel();
    startTimer();
    renderAll();
    syncStatePrompt();
    registerTimelineMacro();
    LOG('已加载', JSON.stringify({ enabled: cfg.enabled, idle: cfg.idleEnabled, schedule: cfg.scheduleEnabled, self: cfg.selfScheduled.length }));
}

jQuery(() => { setTimeout(boot, 800); });

// 调试入口
window.__activeMessage = {
    status: () => ({
        enabled: cfg.enabled,
        idleEnabled: cfg.idleEnabled,
        idleAccumMin: Math.round((cfg.state.idleAccumMs || 0) / 60000),
        thresholdMin: Math.round(idleThresholdMs() / 60000),
        today: `${countUsed()}/${cfg.maxPerDay}`,
        inWindow: inActiveWindow(new Date()),
        selfPending: cfg.selfScheduled.length,
        selfNext: cfg.selfScheduled.length
            ? Math.min(...cfg.selfScheduled.map((x) => x.dueAt))
            : 0,
    }),
    getSelf: () => cfg.selfScheduled,
    fire: () => speak(buildIdleHint(Number(cfg.idleMinutes) || 30), 'manual'),
    parseClock,
    inActiveWindow,
    buildIdleHint,
    buildStatePrompt,
    buildTimelineText,
    parseSelfSpec,
    scanSelfSchedule,
    processSelfDue,
    // 调试/测试用：改配置不改盘
    setConfig: (patch) => { Object.assign(cfg, patch || {}); return cfg; },
    tick: () => tick(),
    boot: () => boot(),
};
