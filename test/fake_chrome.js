// Минимальная имитация API chrome.* для проверки content.js + background.js в jsdom.
const listeners = { runtime: [], installed: [], alarm: [] };
const store = {};
const state = { contentListeners: [], badge: null };
function makeChrome(kind, tabUrl) {
  return {
    runtime: {
      lastError: null,
      onMessage: { addListener: (fn) => listeners.runtime.push({ kind, fn }) },
      onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
      onStartup: { addListener: () => {} },
      sendMessage: (msg, cb) => {
        const target = listeners.runtime.find((l) => l.kind === 'background');
        let replied = false;
        const reply = (r) => { replied = true; cb && cb(r); };
        const async = target.fn(msg, { url: tabUrl }, reply);
        if (!async && !replied && cb) cb(undefined);
      }
    },
    storage: { local: {
      get: async (k) => ({ [k]: store[k] }),
      set: async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); }
    } },
    alarms: { create: () => {}, onAlarm: { addListener: (fn) => listeners.alarm.push(fn) } },
    tabs: {
      sendMessage: async (tabId, msg) => {
        const l = listeners.runtime.find((x) => x.kind === 'content');
        return new Promise((resolve) => { l.fn(msg, {}, resolve); });
      },
      query: async () => [{ id: 1, url: tabUrl }]
    }
  };
}
module.exports = { makeChrome, store, listeners };
