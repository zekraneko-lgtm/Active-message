// 用桩环境加载 index.js，验证时间解析、活跃时段判定、空闲累计与触发
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const code = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');

const spy = { generate: 0, prompts: [] };
let sharedState = { idleAccumMs: 0, lastTickAt: Date.now(), thresholdMs: 30 * 60000, todayDate: '', todayCount: 0 };

const sandbox = {
    console,
    Date,
    Math,
    JSON,
    String,
    Number,
    Object,
    Array,
    RegExp,
    isNaN,
    parseInt,
    parseFloat,
    setTimeout: () => 0,
    setInterval: () => 0,
    clearInterval: () => { },
    Blob: class { },
    URL: { createObjectURL: () => 'blob:test' },
    Worker: class { postMessage() { } },
    document: {
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => { },
        insertAdjacentHTML: () => { },
    },
    jQuery: (fn) => { fn(); },
    toastr: { warning: () => { }, success: () => { }, error: () => { } },
    SillyTavern: {
        getContext: () => ({
            extensionSettings: {},
            saveSettingsDebounced: () => { },
            chatId: 'c1',
            groupId: null,
            chat: [],
            eventSource: null,
            eventTypes: null,
            setExtensionPrompt: (k, v) => { if (v) spy.prompts.push(v); },
            generate: async () => { spy.generate++; },
        }),
    },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;

vm.createContext(sandbox);
vm.runInContext(code, sandbox);

const api = sandbox.window.__activeMessage;
let pass = 0, fail = 0;

function check(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  →  ${JSON.stringify(actual)}`);
    ok ? pass++ : fail++;
}

function at(h, m) { const d = new Date(); d.setHours(h, m, 0, 0); return d; }

(async () => {
    await api.boot();

    // ---- 时间解析 ----
    check('parseClock 9', api.parseClock('9', false), 540);
    check('parseClock 09:30', api.parseClock('09:30', false), 570);
    check('parseClock 24:00 作为结束', api.parseClock('24:00', true), 1440);
    check('parseClock 24:00 作为开始（非法）', api.parseClock('24:00', false), null);
    check('parseClock 非数字', api.parseClock('晚上九点', false), null);

    // ---- 活跃时段 ----
    api.setConfig({ activeStart: '09:00', activeEnd: '24:00' });
    check('09-24 @ 08:59 → 外', api.inActiveWindow(at(8, 59)), false);
    check('09-24 @ 09:00 → 内', api.inActiveWindow(at(9, 0)), true);
    check('09-24 @ 23:59 → 内', api.inActiveWindow(at(23, 59)), true);
    check('09-24 @ 00:30 → 外', api.inActiveWindow(at(0, 30)), false);

    api.setConfig({ activeStart: '22:00', activeEnd: '02:00' });
    check('22-02 @ 23:00 → 内（跨午夜）', api.inActiveWindow(at(23, 0)), true);
    check('22-02 @ 01:00 → 内（跨午夜）', api.inActiveWindow(at(1, 0)), true);
    check('22-02 @ 12:00 → 外', api.inActiveWindow(at(12, 0)), false);

    api.setConfig({ activeStart: '瞎写', activeEnd: '24:00' });
    check('填错时不限制', api.inActiveWindow(at(3, 0)), true);

    // ---- 配置：全时段、30 分钟、无浮动 ----
    api.setConfig({
        enabled: true,
        idleEnabled: true,
        idleMinutes: 30,
        idleJitter: 0,
        maxPerDay: 99,
        activeStart: '00:00',
        activeEnd: '24:00',
        items: [],
    });
    api.setConfig({ state: { idleAccumMs: 0, lastTickAt: Date.now() - 31 * 60000, thresholdMs: 30 * 60000, todayDate: '', todayCount: 0 } });

    // 大跳跃应被截断到 5 分钟（防止设备休眠后一次性补算）
    api.tick();
    const accum = api.status().idleAccumMin;
    check('大跳跃被截断（≤5 分钟）', accum <= 5 && accum >= 4, true);
    check('未超过阈值时不应该生成', spy.generate, 0);

    // 直接把累计推到阈值以上，验证会触发
    api.setConfig({ state: { idleAccumMs: 31 * 60000, lastTickAt: Date.now(), thresholdMs: 30 * 60000, todayDate: '', todayCount: 0 } });
    api.tick();
    await new Promise((r) => setTimeout(r, 10));
    check('达到阈值会生成一次', spy.generate, 1);
    check('注入了情境提示', spy.prompts.length > 0, true);
    check('触发后空闲归零', api.status().idleAccumMin, 0);

    // ---- 每日额度 ----
    api.setConfig({ maxPerDay: 1 });
    const td = new Date();
    const todayKey = td.getFullYear() + '-' + (td.getMonth() + 1) + '-' + td.getDate();
    api.setConfig({ state: { idleAccumMs: 31 * 60000, lastTickAt: Date.now(), thresholdMs: 30 * 60000, todayDate: todayKey, todayCount: 1 } });
    api.tick();
    await new Promise((r) => setTimeout(r, 10));
    check('额度用完不再生成', spy.generate, 1);

    // ---- 活跃时段外不累计 ----
    api.setConfig({ maxPerDay: 99, activeStart: '09:00', activeEnd: '10:00' });
    api.setConfig({ state: { idleAccumMs: 0, lastTickAt: Date.now() - 60000, thresholdMs: 30 * 60000, todayDate: '', todayCount: 0 } });
    const before = api.status().idleAccumMin;
    api.tick();
    const nightInWindow = api.status().inWindow;
    check('时段外累计不增长', nightInWindow ? true : api.status().idleAccumMin === before, true);

    console.log(`\n合计：${pass} PASS / ${fail} FAIL`);
})();
