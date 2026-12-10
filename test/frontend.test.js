"use strict";

/**
 * 前端端到端测试(无浏览器环境下使用极简 DOM 桩)
 *
 * 在 Node 中加载真实的 api.js / todo.js,驱动页面交互:
 * 注册 -> 添加/切换/删除待办 -> 登出 -> 重新登录数据仍在 -> 用户隔离。
 * 所有 HTTP 请求打到真实运行的后端服务器(独立临时 SQLite)。
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { startServer } = require("../server.js");
const core = require("../todo-core.js");

const tmpDb = path.join(os.tmpdir(), `todo-frontend-${process.pid}-${Date.now()}.db`);
let server;
let base;

// ---------- 极简 DOM 桩 ----------
function createElement(tag) {
  const cls = new Set();
  const el = {
    tagName: (tag || "div").toUpperCase(),
    children: [],
    handlers: {},
    dataset: {},
    _attrs: {},
    hidden: false,
    _html: "",
    _text: "",
    value: "",
    checked: false,
    parentNode: null,
    appendChild(child) {
      el.children.push(child);
      child.parentNode = el;
      return child;
    },
    insertBefore(node, ref) {
      if (!ref) return el.appendChild(node);
      const index = el.children.indexOf(ref);
      if (index < 0) return el.appendChild(node);
      el.children.splice(index, 0, node);
      node.parentNode = el;
      return node;
    },
    removeChild(node) {
      const index = el.children.indexOf(node);
      if (index >= 0) el.children.splice(index, 1);
      node.parentNode = null;
      return node;
    },
    setAttribute(name, val) {
      if (name === "class") el.className = val;
      else el._attrs[name] = val;
    },
    getAttribute(name) {
      return el._attrs[name];
    },
    addEventListener(type, fn) {
      (el.handlers[type] = el.handlers[type] || []).push(fn);
    },
    focus() {},
    select() {},
    closest() {
      return null;
    },
    remove() {
      // no-op: children 数组与挂载视图独立
    },
    querySelector(sel) {
      const idMatch = /^\[data-id="(.+)"\]$/.exec(sel);
      if (idMatch) {
        return el.children.find((c) => c.dataset.id === idMatch[1]) || null;
      }
      if (sel.startsWith(".")) {
        // 支持 ".class" 与 ".a.b" 形式的简单类选择器(深度优先)
        const classes = sel.slice(1).split(".").filter(Boolean);
        const queue = el.children.slice();
        while (queue.length) {
          const node = queue.shift();
          if (classes.every((c) => node.classList.contains(c))) return node;
          if (node.children) queue.push(...node.children);
        }
      }
      return null;
    },
  };
  Object.defineProperty(el, "classList", {
    get() {
      return {
        add(...c) {
          c.forEach((x) => x && cls.add(x));
        },
        remove(...c) {
          c.forEach((x) => cls.delete(x));
        },
        toggle(x, force) {
          if (force === true) cls.add(x);
          else if (force === false) cls.delete(x);
          else if (cls.has(x)) cls.delete(x);
          else cls.add(x);
          return cls.has(x);
        },
        contains(x) {
          return cls.has(x);
        },
      };
    },
  });
  Object.defineProperty(el, "className", {
    get() {
      return [...cls].join(" ");
    },
    set(v) {
      cls.clear();
      String(v).split(/\s+/).forEach((x) => x && cls.add(x));
    },
  });
  Object.defineProperty(el, "innerHTML", {
    get() {
      return el._html;
    },
    set(v) {
      el._html = String(v);
      if (el._html === "") {
        el.children.forEach((child) => {
          if (child) child.parentNode = null;
        });
        el.children.length = 0;
      }
    },
  });
  Object.defineProperty(el, "nextSibling", {
    get() {
      if (!el.parentNode) return null;
      const siblings = el.parentNode.children;
      const index = siblings.indexOf(el);
      return index >= 0 ? siblings[index + 1] || null : null;
    },
  });
  Object.defineProperty(el, "textContent", {
    get() {
      return el._text === "" && el.children.length
        ? el.children.map((c) => c.textContent).join("")
        : el._text;
    },
    set(v) {
      el._text = String(v);
    },
  });
  return el;
}

const INITIAL_HIDDEN = {
  "auth-view": true,
  "app-view": true,
  "register-form": true,
  "auth-error": true,
  "empty-state": true,
  "clear-status": true,
"todo-due-error": true,
  "search-clear-btn": true,
};

const elements = {};
function getElement(id) {
  if (!elements[id]) {
    elements[id] = createElement(id);
    if (id in INITIAL_HIDDEN) elements[id].hidden = INITIAL_HIDDEN[id];
  }
  return elements[id];
}

const authTabs = [
  Object.assign(createElement("button"), { dataset: { authTab: "login" } }),
  Object.assign(createElement("button"), { dataset: { authTab: "register" } }),
];
const filterBtns = ["all", "active", "completed", "overdue"].map((f) => {
  const b = createElement("button");
  b.dataset.filter = f;
  return b;
});
const sortBtns = ["desc", "asc", "due", "created"].map((s) => {
  const b = createElement("button");
  b.dataset.sort = s;
  return b;
});

const documentStub = {
  documentElement: (() => {
    const e = createElement("html");
    e.dataset = {};
    return e;
  })(),
  getElementById: getElement,
  createElement,
  querySelectorAll(sel) {
    if (sel === ".auth-tab") return authTabs;
    if (sel === ".filter-btn") return filterBtns.concat(sortBtns);
    if (sel === "[data-sort]") return sortBtns;
    return [];
  }
};

function makeLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
}

/**
 * 极简 cookie jar:Node 的 fetch 不实现 cookie,而会话现在由 HttpOnly cookie
 * (todo_sid)承载。这里模拟浏览器行为——保存 Set-Cookie 并在后续请求中回传,
 * 使加载的真实 api.js / todo.js 能以 credentials:"same-origin" 正常工作。
 */
const cookieJar = new Map();

function applySetCookie(header) {
  const parts = String(header).split(";");
  const pair = parts.shift();
  const eq = pair.indexOf("=");
  if (eq < 0) return;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  let maxAge;
  for (const attr of parts) {
    const i = attr.indexOf("=");
    const key = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
    if (key === "max-age") maxAge = Number(attr.slice(i + 1).trim());
  }
  if ((maxAge !== undefined && maxAge <= 0) || !value) cookieJar.delete(name);
  else cookieJar.set(name, value);
}

/** 当前 jar 的 Cookie 请求头(供测试显式验证旧凭据失效) */
function cookieHeader() {
  return [...cookieJar].map(([k, v]) => `${k}=${v}`).join("; ");
}

/**
 * 在途 fetch 计数:flush/flushLong 依据它做条件等待,替代固定延时。
 * installCookieAwareFetch 在发起请求前 +1,响应(成功或失败)后 finally -1。
 */
let inflightRequests = 0;
const INFLIGHT_WAIT_TIMEOUT_MS = 5000;

function installCookieAwareFetch() {
  const realFetch = global.fetch;
  global.fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (!headers.has("cookie")) {
      const cookie = cookieHeader();
      if (cookie) headers.set("cookie", cookie);
    }
    inflightRequests += 1;
    try {
      const res = await realFetch(input, { ...init, headers });
      for (const setCookie of res.headers.getSetCookie()) applySetCookie(setCookie);
      return res;
    } finally {
      inflightRequests -= 1;
    }
  };
}

before(async () => {
  const started = await startServer({
    dbPath: tmpDb,
    port: 0,
    staticDir: path.join(__dirname, ".."),
  });
  server = started.server;
  base = `http://127.0.0.1:${started.port}`;

  // 装配浏览器全局环境
  const localStorageShim = makeLocalStorage();
  global.window = global;
  global.document = documentStub;
  global.localStorage = localStorageShim;
  global.window.TODO_API_BASE = base;
  global.window.TODO_POLL_INTERVAL_MS = 150; // 测试中缩短轮询间隔
  global.window.TODO_OVERDUE_REFRESH_MS = 25; // 缩短过期标记刷新间隔,便于断言自动翻转
  global.window.TODO_SEARCH_DEBOUNCE_MS = 0; // 关闭搜索防抖:输入即检索,断言更确定
  global.window.localStorage = localStorageShim;
  global.window.matchMedia = () => ({ matches: false });
  installCookieAwareFetch();

  // 加载页面脚本(与 index.html 的顺序一致)
  require("../todo-core.js");
  require("../api.js");
  require("../todo.js");

  // 启动时会用 getMe() 向服务端确认会话;空 jar -> 401 -> 显示登录页
  await flush();
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(tmpDb + suffix);
    } catch (_) {
      /* 忽略清理失败 */
    }
  }
});

/**
 * 条件等待:轮询在途 fetch 计数,直到它归零并连续保持空闲一小段时间再返回。
 * 连续空闲窗口用于覆盖「一个响应回调里再发起下一个请求」的串行链路
 * (如 保存 -> 写后重新检索、连续删除的串行队列),避免在两次请求的间隙提前返回。
 * 最外层保留 5s 有界超时,异常情况下不会挂起。
 */
async function settleInflight(quietMs) {
  const deadline = Date.now() + INFLIGHT_WAIT_TIMEOUT_MS;
  let idleSince = null;
  while (Date.now() < deadline) {
    if (inflightRequests === 0) {
      if (idleSince == null) idleSince = Date.now();
      else if (Date.now() - idleSince >= quietMs) break;
    } else {
      idleSince = null;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  // 收尾:让出若干轮宏任务/微任务,确保最后一批响应回调与渲染落地
  for (let i = 0; i < 5; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

const flush = () => settleInflight(60);

/** 轮询等待某个条件成立,避免依赖固定延时导致用例在繁忙环境下偶发失败 */
async function waitFor(predicate, message = "等待条件超时", timeoutMs = 4000) {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(message);
}

// ---------- 页面交互辅助 ----------
function fillInput(id, value) {
  getElement(id).value = value;
}

function submitForm(id) {
  getElement(id).handlers.submit[0]({ preventDefault() {} });
}

/** 在搜索框输入关键字并触发 input 事件(防抖已关闭:输入即检索) */
function typeSearch(value) {
  const search = getElement("todo-search");
  search.value = value;
  search.handlers.input[0]({});
}

/** 在搜索框上按键:Enter 立即检索,Escape 清空 */
function pressSearchKey(key) {
  getElement("todo-search").handlers.keydown[0]({ key, preventDefault() {} });
}

/**
 * 在 fn 执行期间记录所有 fetch 请求的 URL,结束后恢复原 fetch。
 * 用于断言「请求是否带 q / 带 since / 二者是否同时出现」。
 */
async function recordFetch(fn) {
  const calls = [];
  const prevFetch = global.fetch;
  global.fetch = function (input, init) {
    calls.push(String(input));
    return prevFetch(input, init);
  };
  try {
    await fn(calls);
  } finally {
    global.fetch = prevFetch;
  }
  return calls;
}

/** 搜索涉及「保存 -> 重新检索」的串行请求,空闲窗口放宽一些 */
const flushLong = () => settleInflight(120);

function clickTab(index) {
  authTabs[index].handlers.click[0]();
}

function clickCheckbox(index) {
  const list = getElement("todo-list");
  const li = list.children[index];
  const cb = li.children[0];
  cb.closest = () => li;
  list.handlers.click[0]({ target: cb });
}

function clickDelete(index) {
  const list = getElement("todo-list");
  const li = list.children[index];
  const del = li.children[2];
  del.closest = () => li;
  list.handlers.click[0]({ target: del });
}

function changePriority(index, priority) {
  const list = getElement("todo-list");
  const li = list.children[index];
  const select = li.children[3]; // checkbox / text / delete / priority
  select.value = String(priority);
  select.closest = () => li;
  list.handlers.change[0]({ target: select });
}

function renderedItems() {
  return getElement("todo-list").children.map((li) => ({
    text: li.children[1].textContent,
    completed: li.children[0].checked,
  }));
}

/** 注册独立用户并添加若干待办,避免用例之间互相影响 */
async function registerAndSeed(username, texts) {
  clickTab(1);
  fillInput("register-username", username);
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();
  for (const text of texts) {
    fillInput("todo-input", text);
    submitForm("todo-form");
    await flush();
  }
}

/** 按 Esc 键清除搜索 */
function escapeSearch() {
  const el = getElement("todo-search");
  el.handlers.keydown[0]({ key: "Escape", preventDefault() {} });
}

/** 在搜索框按回车;返回是否被 preventDefault(应吞掉回车避免提交外层表单) */
function pressSearchEnter() {
  let prevented = false;
  getElement("todo-search").handlers.keydown[0]({
    key: "Enter",
    preventDefault() {
      prevented = true;
    },
  });
  return prevented;
}

/** 等待超过默认 250ms 搜索防抖 */
const waitSearch = (ms = 400) => new Promise((r) => setTimeout(r, ms));

/**
 * 通过 API 创建独立用户与种子数据,再经页面登录一次性加载。
 * 相比「注册后逐条通过表单新增」,少了一次 loadTodos 与本地新增的竞态,
 * 让搜索用例只依赖可观测的渲染结果。
 */
async function seedUser(username, seeds) {
  const items = seeds.map((seed) => typeof seed === "string" ? { text: seed } : seed);
  const password = "secret1234567";
  const reg = await fetch(`${base}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(reg.status, 201, `API 注册 ${username} 应成功`);

  for (const item of items) {
    const res = await fetch(`${base}/api/todos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(item),
    });
    assert.equal(res.status, 201);
  }

  clickTab(0);
  fillInput("login-username", username);
  fillInput("login-password", password);
  submitForm("login-form");

  // 默认视图按创建时间倒序:第一页是最后创建的 20 条
  const expectedPage = items.map((item) => item.text).reverse().slice(0, 20);
  await waitFor(() => {
    if (getElement("current-user").textContent !== username) return false;
    const shown = renderedItems().map((i) => i.text);
    return (
      shown.length === expectedPage.length &&
      shown.every((text, i) => text === expectedPage[i])
    );
  }, `用户 ${username} 的待办应在登录后渲染`);
}

/** 包一层 fetch,记录期间发出的请求 URL(用于验证 q/since 互斥) */
function recordRequests() {
  const realFetch = global.fetch;
  const urls = [];
  global.fetch = function (url, opts) {
    urls.push(String(url));
    return realFetch(url, opts);
  };
  return {
    urls,
    restore() {
      global.fetch = realFetch;
    },
  };
}

/** 记录所有请求 URL,用于验证 q / since 互斥与"清空不发请求" */
function recordFetchUrls() {
  const realFetch = global.fetch;
  const urls = [];
  global.fetch = function (url, opts) {
    urls.push(String(url));
    return realFetch(url, opts);
  };
  return {
    urls,
    restore() {
      global.fetch = realFetch;
    },
    qRequests() {
      return urls.filter((u) => u.includes("/api/todos?") && u.includes("q="));
    },
  };
}

/** 双击第 index 条待办的文本,返回列表项与编辑输入框 */
function startEditing(index) {
  const list = getElement("todo-list");
  const li = list.children[index];
  const textEl = li.children[1];
  textEl.closest = () => li;
  list.handlers.dblclick[0]({ target: textEl });
  const editor = li.children.find((c) => c.classList.contains("todo-edit-input"));
  return { li, editor };
}

/** 取当前第 index 条待办的编辑输入框(重绘后需重新查询) */
function editingEditor(index) {
  const li = getElement("todo-list").children[index];
  if (!li) return null;
  return li.children.find((c) => c.classList.contains("todo-edit-input")) || null;
}

test("前端端到端:注册/增删改/登出/重新登录/用户隔离", async () => {
  // 初始未登录:显示登录视图
  assert.equal(getElement("auth-view").hidden, false);
  assert.equal(getElement("app-view").hidden, true);
  assert.equal(window.TodoApi.hasSession(), false);

  // ---------- 注册 carol ----------
  clickTab(1);
  assert.equal(getElement("register-form").hidden, false);
  fillInput("register-username", "carol");
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();

  assert.equal(getElement("app-view").hidden, false);
  assert.equal(getElement("current-user").textContent, "carol");
  assert.equal(window.TodoApi.hasSession(), true);
  // 会话只存在于 HttpOnly cookie 中,前端不再持久化 token
  assert.equal(window.localStorage.getItem("todo-app.token"), null);

  // ---------- 添加两条待办 ----------
  fillInput("todo-input", "给前端接入后端 API");
  submitForm("todo-form");
  await flush();

  fillInput("todo-input", "验证多用户隔离");
  submitForm("todo-form");
  await flush();

  let items = renderedItems();
  assert.equal(items.length, 2);
  assert.equal(items[0].text, "验证多用户隔离", "默认按 createdAt 降序,最新创建的在最前");
  assert.equal(items[1].text, "给前端接入后端 API");
  assert.equal(getElement("stats-total").textContent, "2");
  assert.equal(getElement("stats-completed").textContent, "0");
  assert.equal(getElement("remaining-count-number").textContent, "2");

  // 服务端确实收到了这两条(cookie jar 自动携带会话 cookie)
  const serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.equal(serverList.length, 2);

  // ---------- 切换完成状态 ----------
  clickCheckbox(0);
  await flush();
  items = renderedItems();
  assert.equal(items[0].completed, true);
  assert.equal(getElement("stats-completed").textContent, "1");
  assert.equal(getElement("remaining-count-number").textContent, "1");

  // ---------- 删除第二条(较旧的一条) ----------
  clickDelete(1);
  await flush();
  items = renderedItems();
  assert.equal(items.length, 1);
  assert.equal(items[0].text, "验证多用户隔离");
  assert.equal(getElement("stats-total").textContent, "1");
  assert.equal(getElement("remaining-count-number").textContent, "0");

  // ---------- 登出 ----------
  const oldCookie = cookieHeader();
  assert.match(oldCookie, /todo_sid=/);
  getElement("logout-btn").handlers.click[0]();
  await flush();
  assert.equal(getElement("auth-view").hidden, false);
  assert.equal(getElement("app-view").hidden, true);
  assert.equal(window.TodoApi.hasSession(), false);
  assert.equal(window.localStorage.getItem("todo-app.token"), null);

  // 旧 cookie 已在服务端失效:即使手动带上旧凭据也应被拒绝
  const meAfterLogout = await fetch(`${base}/api/me`, {
    headers: { Cookie: oldCookie },
  });
  assert.equal(meAfterLogout.status, 401);

  // ---------- 重新登录,数据仍在 ----------
  clickTab(0);
  fillInput("login-username", "carol");
  fillInput("login-password", "secret1234567");
  submitForm("login-form");
  await flush();
  assert.equal(getElement("app-view").hidden, false);
  items = renderedItems();
  assert.equal(items.length, 1);
  assert.equal(items[0].text, "验证多用户隔离");
  assert.equal(items[0].completed, true);

  // ---------- 注册 dave,数据互相隔离 ----------
  clickTab(1);
  fillInput("register-username", "dave");
  fillInput("register-password", "secret7890123");
  submitForm("register-form");
  await flush();

  assert.equal(getElement("app-view").hidden, false);
  assert.equal(getElement("current-user").textContent, "dave");
  items = renderedItems();
  assert.equal(items.length, 0, "dave 不应看到 carol 的任何待办");

  fillInput("todo-input", "dave 的任务");
  submitForm("todo-form");
  await flush();
  items = renderedItems();
  assert.equal(items.length, 1);
  assert.equal(items[0].text, "dave 的任务");
});

test("会话过期:API 返回 401 时清除会话标志并回登录页", async () => {
  // 前序场景结束时为 dave 登录态
  assert.equal(getElement("app-view").hidden, false);
  assert.equal(getElement("current-user").textContent, "dave");

  // 服务端使当前会话失效(模拟登录过期/服务端重启)。
  // 手动带上旧 cookie 登出,只让服务端删会话,不影响页面内存中的 hasSession。
  const staleCookie = cookieHeader();
  await fetch(`${base}/api/logout`, {
    method: "POST",
    headers: { Cookie: staleCookie },
  });

  // 客户端仍认为自己已登录:触发任意 API 调用(新增待办 -> createTodo)
  fillInput("todo-input", "会话过期后新增");
  submitForm("todo-form");
  await flush();

  // 401 统一处理:清除会话标志并回到登录页
  assert.equal(window.TodoApi.hasSession(), false);
  assert.equal(window.localStorage.getItem("todo-app.token"), null);
  assert.equal(getElement("app-view").hidden, true);
  assert.equal(getElement("auth-view").hidden, false);
});

test("多端同步:另一会话修改后,本端轮询自动同步并提示", async () => {
  // 上一个用例已回到登录页;注册新用户 erin
  clickTab(1);
  fillInput("register-username", "erin");
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();
  assert.equal(getElement("app-view").hidden, false);

  fillInput("todo-input", "多端同步任务");
  submitForm("todo-form");
  await flush();

  let items = renderedItems();
  assert.equal(items.length, 1);
  assert.equal(items[0].completed, false);

  // 模拟第二个浏览器:同一账号另开会话,勾选完成
  const loginRes = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "erin", password: "secret1234567" }),
  });
  const { token } = await loginRes.json();
  const serverList = await (
    await fetch(`${base}/api/todos`, { headers: { Authorization: "Bearer " + token } })
  ).json();
  const target = serverList.find((t) => t.text === "多端同步任务");
  const patchRes = await fetch(`${base}/api/todos/${encodeURIComponent(target.id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ completed: true }),
  });
  assert.equal(patchRes.status, 200);

  // 轮询间隔 150ms:等待若干轮
  await new Promise((r) => setTimeout(r, 500));

  items = renderedItems();
  assert.equal(items.length, 1);
  assert.equal(items[0].completed, true, "另一端的勾选应自动同步到本端");
  assert.equal(getElement("stats-completed").textContent, "1");
  assert.equal(getElement("remaining-count-number").textContent, "0", "多端同步后计数同步更新");
  assert.equal(getElement("sync-notice").hidden, false);
  assert.equal(getElement("sync-notice").textContent, "已在其他设备更新");
});

test("空状态:无待办时展示插画、引导文案与添加入口", async () => {
  // 注册新用户 frank,待办为空
  clickTab(1);
  fillInput("register-username", "frank");
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();

  const list = getElement("todo-list");
  assert.equal(list.children.length, 0);
  assert.equal(getElement("empty-state").hidden, false);
  assert.equal(getElement("empty-state-title").textContent, "还没有待办事项");
  assert.match(getElement("empty-state-text").textContent, /添加你的第一条待办/);
  assert.equal(getElement("empty-state-action").hidden, false);
  assert.equal(getElement("list-pagination").hidden, true);

  // 「添加第一个待办」不会抛错(真实浏览器中聚焦输入框)
  getElement("empty-state-action").handlers.click[0]();

  // 添加一条后空状态消失
  fillInput("todo-input", "第一条待办");
  submitForm("todo-form");
  await flush();
  assert.equal(getElement("todo-list").children.length, 1);
  assert.equal(getElement("empty-state").hidden, true);
});

test("长列表:默认只渲染一页,加载更多后补齐且切换筛选重置分页", async () => {
  // 前一个用例结束时 frank 已登录,直接通过 API 批量造 25 条数据
  assert.ok(window.TodoApi.hasSession(), "应处于登录态");

  const posts = [];
  for (let i = 0; i < 25; i++) {
    posts.push(fetch(`${base}/api/todos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: `批量任务 ${i}` }),
    }));
  }
  const results = await Promise.all(posts);
  results.forEach((res) => assert.equal(res.status, 201));

  // 轮询会在 150ms 间隔内把远端新增合并进来,等它渲染完成
  await new Promise((r) => setTimeout(r, 800));

  const list = getElement("todo-list");
  assert.equal(list.children.length, 20, "默认只渲染第一页(20 条)");
  assert.equal(getElement("stats-total").textContent, "26", "统计仍覆盖全部待办(含先前 1 条)");
  assert.equal(getElement("empty-state").hidden, true);

  const pagination = getElement("list-pagination");
  assert.equal(pagination.hidden, false);
  assert.match(getElement("list-status").textContent, /20 \/ 26/);
  assert.equal(getElement("load-more-btn").hidden, false);

  // 点击加载更多 -> 全部 26 条渲染,按钮隐藏,状态提示已全部加载
  getElement("load-more-btn").handlers.click[0]();
  assert.equal(getElement("todo-list").children.length, 26);
  assert.match(getElement("list-status").textContent, /已全部加载,共 26 项/);
  assert.equal(pagination.hidden, false);
  assert.equal(getElement("load-more-btn").hidden, true);

  // 切换排序同样把加载深度重置回第一页(本用例条目同优先级,顺序不变)
  sortBtns[1].handlers.click[0](); // 低→高
  assert.equal(getElement("todo-list").children.length, 20, "切换排序后回到第一页");
  sortBtns[0].handlers.click[0](); // 高→低
  assert.equal(getElement("todo-list").children.length, 20);

  // 切换筛选会把加载深度重置回第一页
  filterBtns[1].handlers.click[0](); // 未完成
  assert.equal(getElement("todo-list").children.length, 20);
  assert.match(getElement("list-status").textContent, /20 \/ 26/);

  // 已完成筛选无匹配:展示筛选语境空状态,但不显示"添加"引导
  filterBtns[2].handlers.click[0]();
  assert.equal(getElement("todo-list").children.length, 0);
  assert.equal(getElement("empty-state").hidden, false);
  assert.equal(getElement("empty-state-title").textContent, "还没有已完成的事项");
  assert.equal(getElement("empty-state-action").hidden, true);
  assert.equal(getElement("list-pagination").hidden, true);

  filterBtns[0].handlers.click[0](); // 全部
  assert.equal(getElement("todo-list").children.length, 20);
  assert.equal(getElement("empty-state").hidden, true);
});

test("筛选标签 / 实时计数 / 一键清除已完成", async () => {
  // 注册独立用户 grace,避免受前序用例数据影响
  clickTab(1);
  fillInput("register-username", "grace");
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();
  assert.equal(getElement("app-view").hidden, false);
  assert.equal(getElement("current-user").textContent, "grace");

  // 本用例的索引假设基于「创建时间」倒序视图,显式切换以消除前序用例影响
  sortBtns[3].handlers.click[0]();

  // 空列表:未完成计数为 0,清除按钮禁用
  assert.equal(getElement("remaining-count-number").textContent, "0");
  assert.equal(getElement("clear-completed-btn").disabled, true);

  // 添加三条进行中的待办
  for (const text of ["任务 A", "任务 B", "任务 C"]) {
    fillInput("todo-input", text);
    submitForm("todo-form");
    await flush();
  }
  assert.equal(getElement("remaining-count-number").textContent, "3");
  assert.equal(
    getElement("clear-completed-btn").disabled,
    true,
    "没有已完成项时清除按钮应保持禁用"
  );

  // 标签初始可访问性:只有「全部」选中,且使用 roving tabindex
  assert.equal(filterBtns[0].getAttribute("aria-selected"), "true");
  assert.equal(filterBtns[1].getAttribute("aria-selected"), "false");
  assert.equal(filterBtns[2].getAttribute("aria-selected"), "false");
  assert.equal(filterBtns[0].getAttribute("tabindex"), "0");
  assert.equal(filterBtns[1].getAttribute("tabindex"), "-1");

  // 方向键在标签间移动焦点并切换(ARIA tabs 键盘模式)
  filterBtns[0].handlers.keydown[0]({ key: "ArrowRight", preventDefault() {} });
  assert.equal(filterBtns[1].getAttribute("aria-selected"), "true");
  assert.equal(filterBtns[0].getAttribute("aria-selected"), "false");
  filterBtns[1].handlers.keydown[0]({ key: "ArrowLeft", preventDefault() {} });
  assert.equal(filterBtns[0].getAttribute("aria-selected"), "true");

  // 完成任务 A(全部视图下最新创建的在最前,故 A 是第 3 条 / 索引 2),计数实时更新
  clickCheckbox(2);
  await flush();
  assert.equal(getElement("remaining-count-number").textContent, "2");
  assert.equal(getElement("stats-completed").textContent, "1");
  assert.equal(getElement("clear-completed-btn").disabled, false);

  // 切到「已完成」:只显示 A,高亮与 aria-selected 同步
  filterBtns[2].handlers.click[0]();
  assert.equal(filterBtns[2].getAttribute("aria-selected"), "true");
  assert.equal(filterBtns[0].getAttribute("aria-selected"), "false");
  assert.equal(filterBtns[2].getAttribute("tabindex"), "0");
  assert.deepEqual(renderedItems().map((i) => i.text), ["任务 A"]);
  assert.equal(getElement("remaining-count-number").textContent, "2", "计数为全局口径,不随筛选收窄");

  // 切到「进行中」:只显示 B、C,仍按 createdAt 降序
  filterBtns[1].handlers.click[0]();
  assert.equal(filterBtns[1].getAttribute("aria-selected"), "true");
  assert.deepEqual(renderedItems().map((i) => i.text), ["任务 C", "任务 B"]);
  assert.equal(getElement("remaining-count-number").textContent, "2");

  filterBtns[0].handlers.click[0](); // 回到「全部」
  assert.equal(getElement("todo-list").children.length, 3);

  // 再完成任务 B(全部视图下第 1 条)
  clickCheckbox(1);
  await flush();
  assert.equal(getElement("remaining-count-number").textContent, "1");

  // 第一次点击只进入二次确认态,不删除任何数据
  const clearBtn = getElement("clear-completed-btn");
  clearBtn.handlers.click[0]();
  assert.match(clearBtn.textContent, /确认清除 2 项/);
  assert.equal(clearBtn.classList.contains("is-confirming"), true);
  assert.equal(getElement("todo-list").children.length, 3, "第一次点击不应删除待办");

  // 第二次点击才真正清除,仅移除已完成项
  clearBtn.handlers.click[0]();
  await flush();
  assert.deepEqual(renderedItems(), [{ text: "任务 C", completed: false }]);
  assert.equal(getElement("stats-completed").textContent, "0");
  assert.equal(getElement("stats-total").textContent, "1");
  assert.equal(getElement("remaining-count-number").textContent, "1");
  assert.equal(clearBtn.disabled, true);
  assert.match(getElement("clear-status").textContent, /已清除 2 项已完成待办/);

  // 服务端同样只剩进行中的任务 C,确认没有误删未完成项
  const serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.deepEqual(
    serverList.map((t) => ({ text: t.text, completed: !!t.completed })),
    [{ text: "任务 C", completed: false }]
  );

  // 已完成筛选下为空:展示筛选空状态,但不显示「添加」引导
  filterBtns[2].handlers.click[0]();
  assert.equal(getElement("todo-list").children.length, 0);
  assert.equal(getElement("empty-state").hidden, false);
  assert.equal(getElement("empty-state-title").textContent, "还没有已完成的事项");
  assert.equal(getElement("empty-state-action").hidden, true);

  filterBtns[0].handlers.click[0](); // 收尾回到「全部」
});

/* ---------- 双击编辑 ---------- */

test("双击编辑:失焦(点击别处)自动保存而不是丢弃", async () => {
  await registerAndSeed("henry", ["失焦前", "保持不变"]);
  // 默认 createdAt 降序:较新的「保持不变」在前,「失焦前」在后
  assert.deepEqual(renderedItems().map((i) => i.text), ["保持不变", "失焦前"]);

  const { li, editor } = startEditing(1);
  assert.ok(editor, "双击文本后应出现编辑输入框");
  assert.equal(li.classList.contains("is-editing"), true);
  assert.equal(editor.value, "失焦前");

  // 输入新内容后点击别处:blur 应提交保存
  editor.value = "失焦后";
  editor.handlers.input[0]({});
  editor.handlers.blur[0]({});
  await flush();

  assert.deepEqual(renderedItems().map((i) => i.text), ["保持不变", "失焦后"]);
  assert.equal(getElement("todo-list").children[1].classList.contains("is-editing"), false);

  const serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.ok(
    serverList.some((t) => t.text === "失焦后"),
    "失焦保存应通过 PATCH 提交到服务端"
  );
  assert.ok(!serverList.some((t) => t.text === "失焦前"));
});

test("双击编辑:内容未改动或为空白时失焦不产生写入", async () => {
  await registerAndSeed("iris", ["原文本"]);

  const first = startEditing(0);
  first.editor.value = "   ";
  first.editor.handlers.blur[0]({});
  await flush();
  assert.deepEqual(renderedItems().map((i) => i.text), ["原文本"], "空白内容应回退为原文");

  const second = startEditing(0);
  second.editor.value = "原文本";
  second.editor.handlers.blur[0]({});
  await flush();
  assert.deepEqual(renderedItems().map((i) => i.text), ["原文本"]);

  const serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.deepEqual(serverList.map((t) => t.text), ["原文本"]);
});

/* ---------- 双击编辑(输入法与轮询) ---------- */

test("双击编辑:输入法组合期回车不提交,确认候选词后再回车才保存", async () => {
  await registerAndSeed("ivy", ["输入法任务"]);

  const { li, editor } = startEditing(0);
  editor.value = "输入法中";
  editor.handlers.input[0]({});
  editor.handlers.compositionstart[0]({});

  // 组合期的回车(候选词确认)不应触发保存
  let prevented = false;
  editor.handlers.keydown[0]({
    key: "Enter",
    isComposing: true,
    keyCode: 229,
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, false, "组合期回车不应被当作提交处理");
  assert.equal(editingEditor(0), editor, "组合期回车后仍应保持编辑态");
  assert.deepEqual(renderedItems().map((i) => i.text), ["输入法任务"]);

  // 部分浏览器不设置 isComposing,仅以 keyCode 229 标识组合期
  editor.handlers.keydown[0]({ key: "Enter", keyCode: 229, preventDefault() {} });
  assert.equal(editingEditor(0), editor, "keyCode 229 同样应视为组合期");

  // 候选词确认、组合结束后的回车才提交
  editor.value = "输入法完成";
  editor.handlers.compositionend[0]({});
  editor.handlers.keydown[0]({ key: "Enter", preventDefault() {} });
  await flush();

  assert.deepEqual(renderedItems().map((i) => i.text), ["输入法完成"]);
  assert.equal(editingEditor(0), null, "提交后应退出编辑态");

  const serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.deepEqual(serverList.map((t) => t.text), ["输入法完成"]);

  // 组合期间 Escape 只取消候选词,不退出编辑态(此处单独验证)
  const again = startEditing(0);
  again.editor.handlers.compositionstart[0]({});
  let escaped = false;
  again.editor.handlers.keydown[0]({
    key: "Escape",
    isComposing: true,
    preventDefault() {
      escaped = true;
    },
  });
  assert.equal(escaped, false);
  assert.equal(editingEditor(0), again.editor, "组合期 Esc 不应退出编辑态");

  // 收尾:组合结束 + Esc 取消编辑
  again.editor.handlers.compositionend[0]({});
  again.editor.handlers.keydown[0]({ key: "Escape", preventDefault() {} });
  assert.equal(editingEditor(0), null);
  assert.deepEqual(renderedItems().map((i) => i.text), ["输入法完成"]);
});

test("双击编辑:轮询整表重绘后仍保留编辑态与未提交输入", async () => {
  await registerAndSeed("judy", ["编辑中的任务", "远端会变的任务"]);

  // createdAt 降序:「远端会变的任务」在前(索引 0),编辑较旧的那条(索引 1)
  const { editor } = startEditing(1);
  editor.value = "尚未提交的输入";
  editor.handlers.input[0]({});

  // 同一账号的另一个会话修改另一条待办,触发本端轮询后的 render()
  const serverList = await (await fetch(`${base}/api/todos`)).json();
  const target = serverList.find((t) => t.text === "远端会变的任务");
  assert.ok(target);
  const patchRes = await fetch(`${base}/api/todos/${encodeURIComponent(target.id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ completed: true }),
  });
  assert.equal(patchRes.status, 200);

  // 轮询间隔 150ms:等待同步与重绘完成
  await new Promise((r) => setTimeout(r, 600));

  const list = getElement("todo-list");
  const editedLi = list.children[1];
  const restored = editingEditor(1);
  assert.ok(restored, "轮询重绘后编辑输入框应被恢复");
  assert.equal(editedLi.classList.contains("is-editing"), true, "应仍处于编辑态");
  assert.equal(restored.value, "尚未提交的输入", "未提交的输入不应丢失");
  assert.equal(list.children[0].children[0].checked, true, "远端变更应已同步并重绘");

  // 失焦保存:轮询期间保留的内容正常提交
  restored.handlers.blur[0]({});
  await flush();
  assert.deepEqual(renderedItems()[1].text, "尚未提交的输入");

  const after = await (await fetch(`${base}/api/todos`)).json();
  assert.ok(after.some((t) => t.text === "尚未提交的输入"), "编辑内容应写入服务端");
  assert.ok(!after.some((t) => t.text === "编辑中的任务"));
});

/* ---------- 优先级与排序 ---------- */

test("优先级:可编辑并持久化,但不影响列表顺序", async () => {
  // 注册独立用户 henry2,避免与其他用例已注册的用户重名
  clickTab(1);
  fillInput("register-username", "henry2");
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();
  assert.equal(getElement("current-user").textContent, "henry2");

  fillInput("todo-input", "普通 A");
  submitForm("todo-form");
  await flush();
  fillInput("todo-input", "普通 B");
  submitForm("todo-form");
  await flush();

  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["普通 B", "普通 A"],
    "默认按 createdAt 降序,最新创建的在最前"
  );

  // 把最前的「普通 B」设为「高」:优先级可编辑,但不应改变展示顺序
  changePriority(0, 2);
  await new Promise((r) => setTimeout(r, 300));

  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["普通 B", "普通 A"],
    "修改优先级不改变列表顺序"
  );

  // 服务端已持久化优先级
  const serverList = await (await fetch(`${base}/api/todos`)).json();
  const priorityByText = {};
  serverList.forEach((t) => {
    priorityByText[t.text] = t.priority;
  });
  assert.equal(priorityByText["普通 B"], 2);
  assert.equal(priorityByText["普通 A"], 1);

  // 模拟刷新页面:登出后重新登录,顺序仍按 createdAt 降序
  getElement("logout-btn").handlers.click[0]();
  await flush();
  clickTab(0);
  fillInput("login-username", "henry2");
  fillInput("login-password", "secret1234567");
  submitForm("login-form");
  await flush();

  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["普通 B", "普通 A"],
    "刷新后仍按 createdAt 降序,与优先级无关"
  );
});

test("保存后按服务端确认的 createdAt 重排,最新创建的在最前", async () => {
  // 上一个用例结束时登录的是 henry2,先登出并注册独立用户
  getElement("logout-btn").handlers.click[0]();
  await flush();
  clickTab(1);
  fillInput("register-username", "ivan");
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();

  const realFetch = global.fetch;
  let createIndex = 0;
  // 模拟服务端处理顺序与本地提交顺序相反:先提交的拿到更大的 createdAt。
  // 客户端必须以服务端确认值为准重排,否则刷新后会看到另一种顺序。
  // 按默认规则(createdAt DESC),较大的 createdAt 应显示在最前。
  const serverCreatedAt = [2000, 1000];
  global.fetch = function (url, opts) {
    return realFetch(url, opts).then(function (res) {
      const isCreate =
        opts && opts.method === "POST" && /\/api\/todos$/.test(String(url));
      if (!isCreate) return res;
      return res.json().then(function (data) {
        const createdAt = serverCreatedAt[createIndex % serverCreatedAt.length];
        createIndex += 1;
        return new Response(
          JSON.stringify(Object.assign({}, data, { createdAt: createdAt })),
          { status: res.status, headers: { "Content-Type": "application/json" } }
        );
      });
    });
  };

  try {
    fillInput("todo-input", "先创建的");
    submitForm("todo-form");
    await flush();
    fillInput("todo-input", "后创建的");
    submitForm("todo-form");
    await flush();

    assert.deepEqual(
      renderedItems().map((i) => i.text),
      ["先创建的", "后创建的"],
      "本地顺序应与服务端确认的 createdAt 降序一致"
    );
  } finally {
    global.fetch = realFetch;
  }
});

test("排序切换:高→低 / 低→高 只改变渲染顺序,不写入服务端", async () => {
  // 承接上一个用例的登录态 ivan,登出后注册独立用户 ken
  getElement("logout-btn").handlers.click[0]();
  await flush();
  clickTab(1);
  fillInput("register-username", "ken");
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();
  // 本用例验证优先级方向按钮,先显式切到「高→低」视图
  sortBtns[0].handlers.click[0]();
  for (const text of ["甲", "乙", "丙"]) {
    fillInput("todo-input", text);
    submitForm("todo-form");
    await flush();
  }

  // 丙 -> 低(0),甲 -> 高(2);乙保持普通(1)
  changePriority(2, 0);
  await new Promise((r) => setTimeout(r, 300));
  changePriority(0, 2);
  await new Promise((r) => setTimeout(r, 300));

  assert.deepEqual(renderedItems().map((i) => i.text), ["甲", "乙", "丙"], "默认高→低");

  // 排序按钮不属于筛选标签集合:不会被写入 aria-selected / tabindex
  assert.equal(sortBtns[0].getAttribute("aria-selected"), undefined);
  assert.equal(sortBtns[0].getAttribute("tabindex"), undefined);
  assert.equal(sortBtns[0].getAttribute("aria-pressed"), "true");
  assert.equal(sortBtns[1].getAttribute("aria-pressed"), "false");

  // 切到低→高:视图顺序反转,同优先级内仍保持 createdAt 升序
  sortBtns[1].handlers.click[0]();
  assert.deepEqual(renderedItems().map((i) => i.text), ["丙", "乙", "甲"]);
  assert.equal(sortBtns[1].getAttribute("aria-pressed"), "true");
  assert.equal(sortBtns[0].getAttribute("aria-pressed"), "false");
  assert.equal(sortBtns[1].classList.contains("is-active"), true);
  assert.equal(sortBtns[0].classList.contains("is-active"), false);

  // 排序只是渲染期变换:服务端顺序仍是 DESC
  const serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.deepEqual(
    serverList.map((t) => t.text),
    ["甲", "乙", "丙"],
    "前端排序不得回写服务端顺序"
  );

  // 筛选与排序组合:勾选「乙」后,已完成 / 进行中各自仍按 asc 排列
  clickCheckbox(1);
  await flush();
  filterBtns[2].handlers.click[0](); // 已完成
  assert.deepEqual(renderedItems().map((i) => i.text), ["乙"]);
  filterBtns[1].handlers.click[0](); // 进行中
  assert.deepEqual(renderedItems().map((i) => i.text), ["丙", "甲"]);
  filterBtns[0].handlers.click[0](); // 全部
  assert.deepEqual(renderedItems().map((i) => i.text), ["丙", "乙", "甲"]);

  // 排序触发的整表重绘保留编辑态与未提交输入:
  // asc 视图第一行是「丙」,切回 desc 后它落到第三行,编辑框应随之恢复
  const { editor } = startEditing(0);
  assert.ok(editor, "应进入编辑态");
  editor.value = "丙 - 草稿";
  editor.handlers.input[0]();
  sortBtns[0].handlers.click[0](); // 切回高→低
  const restored = editingEditor(2);
  assert.ok(restored, "重绘后应恢复编辑框");
  assert.equal(restored.value, "丙 - 草稿", "未提交输入不得丢失");
  restored.handlers.keydown[0]({ key: "Escape", preventDefault() {} });

  assert.deepEqual(renderedItems().map((i) => i.text), ["甲", "乙", "丙"]);
  assert.equal(sortBtns[0].getAttribute("aria-pressed"), "true");
  assert.equal(sortBtns[1].getAttribute("aria-pressed"), "false");
});

/* ---------- 关键字搜索 ---------- */

test("搜索:静态结构 + 输入关键字触发带 q 的请求并渲染匹配结果", async () => {
  // DOM 桩不解析 index.html,搜索框的语义属性只能静态断言
  const indexHtml = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const searchTag = /<input[^>]*id="todo-search"[^>]*>/.exec(indexHtml);
  assert.ok(searchTag, "index.html 应包含 #todo-search 输入框");
  assert.match(searchTag[0], /type="search"/);
  assert.match(searchTag[0], /maxlength="200"/);
  assert.match(searchTag[0], /aria-label="搜索待办"/);
  assert.match(indexHtml, /<label[^>]*for="todo-search"/, "搜索框应有对应的 label");
  assert.ok(
    indexHtml.indexOf("filter-toolbar") < indexHtml.indexOf('id="todo-search"') &&
      indexHtml.indexOf('id="todo-search"') < indexHtml.indexOf('id="todo-panel"'),
    "搜索框应位于筛选工具栏内"
  );

  await registerAndSeed("kate", ["买牛奶", "写周报", "买面包"]);
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["买牛奶", "写周报", "买面包"]
  );

  const query = "/api/todos?q=" + encodeURIComponent("买");
  const calls = await recordFetch(async () => {
    typeSearch("买");
    await flushLong();
  });

  assert.ok(
    calls.some((u) => u.includes(query)),
    "输入关键字应发出带 q 的检索请求"
  );
  assert.ok(
    !calls.some((u) => u.includes("since=")),
    "搜索请求不得与 since 增量参数混用"
  );
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["买牛奶", "买面包"],
    "应只渲染命中关键字的待办"
  );
  assert.equal(getElement("empty-state").hidden, true);
});

test("搜索:清空或纯空白关键字恢复不带 q 的普通列表", async () => {
  // 承接上一用例:kate 已登录且正在搜索「买」
  assert.equal(getElement("todo-search").value, "买");

  const calls = await recordFetch(async () => {
    typeSearch("   "); // 纯空白等价于清空
    await flushLong();
  });

  assert.ok(
    calls.some((u) => /\/api\/todos$/.test(u)),
    "退出搜索应重新拉取不带 q 的普通列表"
  );
  assert.ok(
    !calls.some((u) => u.includes("?q=")),
    "恢复普通列表后不应再带 q"
  );
  assert.equal(getElement("todo-search").value, "", "纯空白输入应被清空");
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["买牛奶", "写周报", "买面包"],
    "恢复普通列表应展示全部待办"
  );
});

test("搜索:与三态筛选组合生效,切换筛选不丢关键字", async () => {
  // 承接上一用例:已回到普通列表,筛选为「全部」
  const query = "/api/todos?q=" + encodeURIComponent("买");
  await recordFetch(async () => {
    typeSearch("买");
    await flushLong();
  });

  // 把「买牛奶」标记为已完成(搜索态下写操作会校准结果集)
  clickCheckbox(0);
  await flushLong();
  assert.deepEqual(renderedItems().map((i) => i.text), ["买牛奶", "买面包"]);
  assert.equal(getElement("todo-search").value, "买", "切换完成状态不应丢失关键字");

  // 切换三态筛选:纯客户端过滤,不应退化成不带 q 的普通列表请求
  const filterCalls = await recordFetch(async () => {
    filterBtns[2].handlers.click[0](); // 已完成
    await flush();
  });
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["买牛奶"],
    "搜索 + 已完成筛选应同时生效"
  );
  assert.ok(
    !filterCalls.some((u) => u.includes("/api/todos")),
    "切换筛选不应重新发起列表请求(关键字与结果保持)"
  );

  filterBtns[1].handlers.click[0](); // 进行中
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["买面包"],
    "搜索 + 进行中筛选应同时生效"
  );

  filterBtns[0].handlers.click[0](); // 全部
  assert.deepEqual(renderedItems().map((i) => i.text), ["买牛奶", "买面包"]);
  assert.equal(getElement("todo-search").value, "买", "筛选切换后关键字仍在");

  // 回车立即检索:请求仍带 q,说明关键字未被筛选覆盖
  const enterCalls = await recordFetch(async () => {
    pressSearchKey("Enter");
    await flushLong();
  });
  assert.ok(
    enterCalls.some((u) => u.includes(query)),
    "搜索态下的再次检索仍应带 q"
  );
  assert.deepEqual(renderedItems().map((i) => i.text), ["买牛奶", "买面包"]);
});

test("搜索:与 since 轮询互斥,退出搜索后全量刷新并恢复轮询", async () => {
  // 承接上一用例:kate 仍处于搜索「买」的状态,筛选为「全部」
  assert.equal(getElement("todo-search").value, "买");

  // 搜索期间即使超过轮询间隔,也不得发出 since 增量请求
  const pollingCalls = await recordFetch(async () => {
    await new Promise((r) => setTimeout(r, 400));
  });
  assert.equal(
    pollingCalls.filter((u) => u.includes("since=")).length,
    0,
    "搜索期间不应轮询 since 增量"
  );
  assert.equal(
    pollingCalls.filter((u) => u.includes("q=") && u.includes("since=")).length,
    0,
    "q 与 since 永不同时出现"
  );

  // 清空搜索:先全量刷新(不带 q/since),随后恢复 since 轮询
  const exitCalls = await recordFetch(async () => {
    typeSearch("");
    await flushLong();
    await new Promise((r) => setTimeout(r, 400)); // 等待至少一轮轮询
  });

  assert.ok(
    exitCalls.some((u) => /\/api\/todos$/.test(u)),
    "退出搜索应先发出不带 q/since 的全量列表请求"
  );
  assert.ok(
    exitCalls.some((u) => u.includes("since=")),
    "退出搜索后应恢复 since 增量轮询"
  );
  assert.ok(
    !exitCalls.some((u) => u.includes("?q=")),
    "退出搜索后不应再带 q"
  );
  for (const url of pollingCalls.concat(exitCalls)) {
    assert.ok(
      !(url.includes("q=") && url.includes("since=")),
      `任何请求都不得同时带 q 与 since: ${url}`
    );
  }
});

test("搜索 × 排序组合:搜索结果同样跟随排序方向,且切排序不再发请求", async () => {
  // 承接上一用例:kate 已登录、搜索已清空、筛选为「全部」
  getElement("logout-btn").handlers.click[0]();
  await flush();

  await registerAndSeed("leo", ["买牛奶", "买面包", "买豆浆"]);

  // 本用例验证优先级方向,先显式切到「高→低」视图
  sortBtns[0].handlers.click[0]();

  // 三个条目给成互不相同的优先级,排序结果不再依赖 createdAt:
  // 买牛奶=高(2) / 买面包=普通(1) / 买豆浆=低(0)
  const indexOf = (text) => renderedItems().findIndex((i) => i.text === text);
  changePriority(indexOf("买牛奶"), 2);
  await flushLong();
  changePriority(indexOf("买面包"), 1);
  await flushLong();
  changePriority(indexOf("买豆浆"), 0);
  await flushLong();
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["买牛奶", "买面包", "买豆浆"],
    "普通列表默认高→低"
  );

  await recordFetch(async () => {
    typeSearch("买");
    await flushLong();
  });
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["买牛奶", "买面包", "买豆浆"],
    "搜索结果应沿用当前排序方向(高→低)"
  );

  // 搜索态切排序:纯客户端重排,不得重新发请求,避免引入 q 与 since 混用的可能
  const sortCalls = await recordFetch(async () => {
    sortBtns[1].handlers.click[0](); // 低→高
    await flush();
  });
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["买豆浆", "买面包", "买牛奶"],
    "搜索结果应跟随排序切换(低→高)"
  );
  assert.equal(
    sortCalls.filter((u) => u.includes("/api/todos")).length,
    0,
    "搜索态切排序不应触发任何列表/检索请求"
  );
  assert.equal(getElement("todo-search").value, "买", "切排序不应丢失关键字");

  // 搜索 × 排序 × 三态筛选三者叠加:已完成筛选下仍保持 asc
  clickCheckbox(0); // 勾选 asc 下首行「买豆浆」
  await flushLong();
  filterBtns[2].handlers.click[0](); // 已完成
  assert.deepEqual(renderedItems().map((i) => i.text), ["买豆浆"]);
  filterBtns[1].handlers.click[0](); // 进行中
  assert.deepEqual(renderedItems().map((i) => i.text), ["买面包", "买牛奶"]);
  filterBtns[0].handlers.click[0](); // 全部

  // 退出搜索后普通列表同样沿用 asc,说明排序是视图级偏好而非搜索专属
  await recordFetch(async () => {
    typeSearch("");
    await flushLong();
  });
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["买豆浆", "买面包", "买牛奶"],
    "退出搜索后普通列表应保持当前排序方向"
  );

  // 复原为默认视图(按截止时间升序),避免影响后续用例
  sortBtns[2].handlers.click[0]();
  assert.equal(sortBtns[2].getAttribute("aria-pressed"), "true");
});

/* ---------- 截止时间(dueAt) ---------- */

test("截止时间:新增填写、过期标记、按截止时间排序、完成与编辑清除", async () => {
  // DOM 桩不解析 index.html,截止时间输入与排序入口只能静态断言
  const indexHtml = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  assert.match(indexHtml, /type="datetime-local"/, "新增表单应包含 datetime-local 输入");
  assert.match(indexHtml, /id="todo-due-input"/);
  assert.match(indexHtml, /data-sort="due"/, "排序区应包含截止时间排序按钮");
  assert.ok(
    indexHtml.indexOf('id="todo-input"') < indexHtml.indexOf('id="todo-due-input"'),
    "截止时间输入应位于新增表单内"
  );
  // 静态结构:默认选中「创建时间」视图,截止时间是显式可选项
  const createdSortTag = /<button[^>]*data-sort="created"[^>]*>/.exec(indexHtml);
  assert.ok(createdSortTag, "应存在创建时间排序按钮");
  assert.match(createdSortTag[0], /is-active/, "创建时间排序应为默认选中");
  assert.match(createdSortTag[0], /aria-pressed="true"/);
  const dueSortTag = /<button[^>]*data-sort="due"[^>]*>/.exec(indexHtml);
  assert.doesNotMatch(dueSortTag[0], /is-active/, "截止时间按钮不再是初始选中");

  clickTab(1);
  fillInput("register-username", "mia");
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();
  assert.equal(getElement("app-view").hidden, false);

  // 明确切到「截止时间」视图,确保本用例的顺序断言与视图偏好无关
  sortBtns[2].handlers.click[0]();

  const now = Date.now();
  const pastDue = core.dueAtToInputValue(now - 2 * 60 * 60 * 1000);
  const laterDue = core.dueAtToInputValue(now + 48 * 60 * 60 * 1000);

  fillInput("todo-input", "无截止");
  submitForm("todo-form");
  await flush();

  fillInput("todo-input", "较晚截止");
  fillInput("todo-due-input", laterDue);
  submitForm("todo-form");
  await flush();

  fillInput("todo-input", "已过期");
  fillInput("todo-due-input", pastDue);
  submitForm("todo-form");
  await flushLong();

  assert.equal(getElement("todo-due-input").value, "", "提交后截止时间输入应被清空");

  let serverList = await (await fetch(`${base}/api/todos`)).json();
  const dueOf = (text) => serverList.find((t) => t.text === text).dueAt;
  assert.equal(dueOf("无截止"), null);
  assert.ok(dueOf("较晚截止") > now, "未来截止时间应被持久化");
  assert.ok(dueOf("已过期") < now, "过去的截止时间应被持久化");

  // 默认按截止时间升序:已过期(最早)-> 较晚 -> 无截止(排最后)
  assert.deepEqual(renderedItems().map((i) => i.text), ["已过期", "较晚截止", "无截止"]);

  const list = getElement("todo-list");
  const overdueLi = list.children.find((li) => li.children[1].textContent === "已过期");
  assert.ok(overdueLi, "应渲染已过期条目");
  assert.equal(overdueLi.classList.contains("is-overdue"), true, "未完成且过期应标记 is-overdue");
  const dueBadge = overdueLi.children.find((c) => c.classList.contains("todo-due"));
  assert.ok(dueBadge, "应展示截止时间文案");
  assert.match(dueBadge.textContent, /^截止 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(dueBadge.getAttribute("aria-label"), /已过期/, "读屏应听到过期状态");
  assert.match(
    dueBadge.getAttribute("aria-label"),
    /截止 \d{4}-\d{2}-\d{2} \d{2}:\d{2}/,
    "读屏也应听到具体截止时间,而不是只有「已过期」"
  );

  const normalLi = list.children.find((li) => li.children[1].textContent === "无截止");
  assert.equal(normalLi.classList.contains("is-overdue"), false);
  assert.equal(
    normalLi.children.some((c) => c.classList.contains("todo-due")),
    false,
    "无截止时间不渲染文案"
  );
  const laterLi = list.children.find((li) => li.children[1].textContent === "较晚截止");
  assert.equal(laterLi.classList.contains("is-overdue"), false, "未到期不标记过期");

  // 截止时间排序已是默认视图,再次点击应幂等:顺序不变
  sortBtns[2].handlers.click[0]();
  assert.deepEqual(renderedItems().map((i) => i.text), ["已过期", "较晚截止", "无截止"]);
  assert.equal(sortBtns[2].getAttribute("aria-pressed"), "true");
  assert.equal(sortBtns[0].getAttribute("aria-pressed"), "false");
  assert.equal(sortBtns[1].getAttribute("aria-pressed"), "false");
  assert.equal(sortBtns[2].classList.contains("is-active"), true);

  // 排序只是视图偏好:服务端顺序仍是 priority DESC, createdAt ASC
  serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.deepEqual(serverList.map((t) => t.text), ["无截止", "较晚截止", "已过期"]);

  // 完成过期项:is-overdue 立即取消,但截止时间文案保留
  clickCheckbox(0);
  await flush();
  const toggledLi = getElement("todo-list").children[0];
  assert.equal(toggledLi.classList.contains("is-completed"), true);
  assert.equal(toggledLi.classList.contains("is-overdue"), false, "已完成不应再标记过期");
  const toggledDue = toggledLi.children.find((c) => c.classList.contains("todo-due"));
  assert.ok(toggledDue);
  assert.doesNotMatch(
    toggledDue.getAttribute("aria-label"),
    /已过期/,
    "完成后应清除过期的无障碍标签"
  );

  // 编辑「较晚截止」并把截止时间清空 -> 从服务端清除,按 due 排序落到末尾
  const laterIndex = renderedItems().findIndex((i) => i.text === "较晚截止");
  const editing = startEditing(laterIndex);
  const dueEditor = editing.li.children.find((c) => c.classList.contains("todo-edit-due"));
  assert.ok(dueEditor, "编辑态应出现截止时间输入框");
  assert.equal(dueEditor.value, laterDue, "编辑框应回填当前截止时间");
  dueEditor.value = "";
  dueEditor.handlers.input[0]({});
  editing.editor.handlers.blur[0]({});
  await flushLong();

  serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.equal(
    serverList.find((t) => t.text === "较晚截止").dueAt,
    null,
    "编辑时留空应清除截止时间"
  );
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["已过期", "无截止", "较晚截止"],
    "无截止时间的两条按创建顺序排在末尾"
  );

  // 再给「无截止」补上截止时间:回车提交,立即持久化并重排
  const noneIndex = renderedItems().findIndex((i) => i.text === "无截止");
  const second = startEditing(noneIndex);
  const secondDue = second.li.children.find((c) => c.classList.contains("todo-edit-due"));
  assert.equal(secondDue.value, "", "无截止时间时编辑框为空");
  secondDue.value = laterDue;
  secondDue.handlers.input[0]({});
  secondDue.handlers.keydown[0]({ key: "Enter", preventDefault() {} });
  await flushLong();

  serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.ok(serverList.find((t) => t.text === "无截止").dueAt > now, "编辑应写入截止时间");
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["已过期", "无截止", "较晚截止"],
    "有截止时间的条目按时间升序排在前,无截止的排最后"
  );
});

/** 用同一账号的 Bearer token 直接写接口(绕过分钟精度的 datetime-local 输入) */
async function loginToken(username) {
  const res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "secret1234567" }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).token;
}

test("截止时间:仅进入编辑再失焦 / 只改文本都不会截断含秒毫秒的 dueAt", async () => {
  getElement("logout-btn").handlers.click[0]();
  await flush();
  await registerAndSeed("nina", []);
  const token = await loginToken("nina");

  // datetime-local 只有分钟精度,含秒/毫秒的 dueAt 只能通过 API 写入,
  // 正是「未改动编辑导致静默截断」问题的高危输入。
  const precise = Date.now() + 60 * 60 * 1000 + 12_345;
  const created = await fetch(`${base}/api/todos`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ text: "精确截止", dueAt: precise }),
  });
  assert.equal(created.status, 201);
  await new Promise((r) => setTimeout(r, 400)); // 等待轮询把远端新增同步到本端
  assert.deepEqual(renderedItems().map((i) => i.text), ["精确截止"]);

  // 1) 仅进入编辑再失焦:不应产生任何写入
  const noopCalls = await recordFetch(async () => {
    const { li, editor } = startEditing(0);
    const dueEditor = li.children.find((c) => c.classList.contains("todo-edit-due"));
    assert.equal(
      dueEditor.value,
      core.dueAtToInputValue(precise),
      "编辑框按分钟精度回填,但底层 dueAt 仍是精确值"
    );
    editor.handlers.blur[0]({});
    await flushLong();
  });
  assert.equal(
    noopCalls.filter((u) => /\/api\/todos\/[^?]+$/.test(u.split("?")[0])).length,
    0,
    "未改动的编辑不应发出 PATCH"
  );

  // 2) 只改文本:dueAt 仍保持原始秒/毫秒精度,不被截断到整分
  const { editor } = startEditing(0);
  editor.value = "精确截止-改名";
  editor.handlers.input[0]();
  editor.handlers.blur[0]({});
  await flushLong();

  const serverList = await (
    await fetch(`${base}/api/todos`, { headers: { Authorization: "Bearer " + token } })
  ).json();
  assert.equal(
    serverList.find((t) => t.text === "精确截止-改名").dueAt,
    precise,
    "只改文本不应截断 dueAt"
  );
});

test("截止时间:跨过截止时间后无需数据变更即自动标记过期", async () => {
  // 承接上一条:nina 仍登录,列表中有「精确截止-改名」
  const token = await loginToken("nina");
  const dueAt = Date.now() + 1200;
  const created = await fetch(`${base}/api/todos`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ text: "即将过期", dueAt }),
  });
  assert.equal(created.status, 201);

  await new Promise((r) => setTimeout(r, 400)); // 轮询同步到本端并完成渲染
  const list = getElement("todo-list");
  const li = list.children.find((c) => c.children[1].textContent === "即将过期");
  assert.ok(li, "应渲染即将过期的条目");
  const dueEl = li.children.find((c) => c.classList.contains("todo-due"));
  assert.ok(dueEl);
  assert.equal(li.classList.contains("is-overdue"), false, "尚未到点不应标记过期");
  assert.match(dueEl.getAttribute("aria-label"), /^截止 /);

  // 跨过截止时间:期间没有任何数据变更,轮询不会重绘,
  // 只能由过期刷新定时器就地翻转标记(同一 DOM 节点仍然存在)。
  await new Promise((r) => setTimeout(r, 1400));
  assert.ok(
    getElement("todo-list").children.includes(li),
    "应就地刷新过期标记,而不是整表重建"
  );
  assert.equal(li.classList.contains("is-overdue"), true, "跨过截止时间后应标记过期");
  assert.match(dueEl.getAttribute("aria-label"), /已过期/);
  assert.match(dueEl.getAttribute("aria-label"), /截止 \d{4}-\d{2}-\d{2}/);
});

test("截止时间:无法识别的输入在新增与编辑时被阻断并给出提示", async () => {
  // 承接上一条:nina 仍登录
  const token = await loginToken("nina");
  const authHeaders = { Authorization: "Bearer " + token };
  const listBefore = await (
    await fetch(`${base}/api/todos`, { headers: authHeaders })
  ).json();
  const beforeCount = listBefore.length;

  // 年份 0000 会被 JS 的 Date 解释成 1900(两位年份规则),与输入不符 -> 无法识别。
  // 该值在任何时区结果一致;DST 跳过的本地时间等价地走同一条「无法识别」分支。
  const invalidInput = "0000-01-01T00:00";
  assert.equal(core.dueInputToDueAt(invalidInput), null, "测试值本身应无法解析");

  // ---------- 新增表单:阻断提交并提示 ----------
  fillInput("todo-input", "非法截止新增");
  fillInput("todo-due-input", invalidInput);
  submitForm("todo-form");
  await flush();

  const dueErr = getElement("todo-due-error");
  assert.equal(dueErr.hidden, false, "应展示截止时间错误提示");
  assert.match(dueErr.textContent, /截止时间无法识别/);
  assert.equal(getElement("todo-due-input").getAttribute("aria-invalid"), "true");
  assert.equal(getElement("todo-input").value, "非法截止新增", "阻断时不应清空文本");
  assert.equal(
    getElement("todo-due-input").value,
    invalidInput,
    "阻断时不应清空用户输入,便于就地修正"
  );

  let serverList = await (await fetch(`${base}/api/todos`, { headers: authHeaders })).json();
  assert.equal(serverList.length, beforeCount, "无法识别的截止时间不应创建待办");

  // 修正输入:input 事件清除错误,提交后正常创建并清空表单
  const validDue = Date.now() + 60 * 60 * 1000;
  fillInput("todo-due-input", core.dueAtToInputValue(validDue));
  getElement("todo-due-input").handlers.input[0]({});
  assert.equal(dueErr.hidden, true, "修正输入后错误提示应消失");
  assert.equal(getElement("todo-due-input").getAttribute("aria-invalid"), "false");

  submitForm("todo-form");
  await flushLong();
  assert.equal(getElement("todo-due-input").value, "", "成功提交后清空截止时间");
  serverList = await (await fetch(`${base}/api/todos`, { headers: authHeaders })).json();
  assert.equal(serverList.length, beforeCount + 1);
  const created = serverList.find((t) => t.text === "非法截止新增");
  assert.ok(created && created.dueAt > Date.now(), "修正后应写入合法的截止时间");
  const originalDue = created.dueAt;

  // ---------- 编辑态:阻断提交、保持编辑态并就地提示 ----------
  const index = renderedItems().findIndex((i) => i.text === "非法截止新增");
  assert.ok(index >= 0, "应能定位刚创建的待办");
  const { li, editor } = startEditing(index);
  const dueEditor = li.children.find((c) => c.classList.contains("todo-edit-due"));
  assert.ok(dueEditor, "编辑态应有截止时间输入框");

  const noPatch = await recordFetch(async () => {
    dueEditor.value = invalidInput;
    dueEditor.handlers.input[0]({});
    editor.handlers.blur[0]({});
    await flush();
  });
  assert.equal(
    noPatch.filter((u) => /\/api\/todos\/[^?]+$/.test(u.split("?")[0])).length,
    0,
    "非法截止时间不应发出 PATCH"
  );

  const editErr = li.querySelector(".todo-edit-due-error");
  assert.ok(editErr, "编辑态应渲染错误提示元素");
  assert.equal(editErr.hidden, false, "编辑态应展示截止时间错误提示");
  assert.match(editErr.textContent, /截止时间无法识别/);
  assert.equal(dueEditor.getAttribute("aria-invalid"), "true");
  assert.equal(li.classList.contains("is-editing"), true, "非法输入应保持编辑态以便修正");

  let after = await (await fetch(`${base}/api/todos`, { headers: authHeaders })).json();
  assert.equal(
    after.find((t) => t.id === created.id).dueAt,
    originalDue,
    "非法编辑不应改库"
  );

  // 修正后回车提交:错误清除并写入新值
  const fixedDue = Date.now() + 2 * 60 * 60 * 1000;
  dueEditor.value = core.dueAtToInputValue(fixedDue);
  dueEditor.handlers.input[0]({});
  assert.equal(editErr.hidden, true, "修正后编辑态错误提示应消失");
  dueEditor.handlers.keydown[0]({ key: "Enter", preventDefault() {} });
  await flushLong();

  after = await (await fetch(`${base}/api/todos`, { headers: authHeaders })).json();
  assert.equal(
    after.find((t) => t.id === created.id).dueAt,
    core.dueInputToDueAt(core.dueAtToInputValue(fixedDue)),
    "修正后应写入新的截止时间(分钟精度)"
  );
});

/* ---------- 删除撤销 ---------- */

test("撤销删除:删除后显示提示,点击撤销在当前筛选/排序下恢复条目", async () => {
  await registerAndSeed("undo_flow", ["撤销甲", "撤销乙", "撤销丙"]);
  filterBtns[0].handlers.click[0](); // 全部
  sortBtns[0].handlers.click[0](); // 高→低(默认)

  assert.equal(getElement("undo-toast").hidden, true, "初始不显示撤销提示");

  clickDelete(1); // 删除「撤销乙」
  await flush();

  assert.deepEqual(renderedItems().map((i) => i.text), ["撤销甲", "撤销丙"]);
  assert.equal(getElement("undo-toast").hidden, false, "删除后应显示撤销提示");
  assert.match(getElement("undo-toast-text").textContent, /已删除/);
  assert.match(
    getElement("undo-toast-text").textContent,
    /已删除\s*·/,
    "提示文案应为「已删除 · 撤销」"
  );

  // 点击撤销:条目回到列表,当前筛选/排序不被重置
  getElement("undo-btn").handlers.click[0]();
  await flushLong();

  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["撤销甲", "撤销乙", "撤销丙"],
    "撤销后条目应按当前排序回到列表"
  );
  assert.equal(getElement("undo-toast").hidden, true, "撤销后提示应消失");
  assert.equal(filterBtns[0].getAttribute("aria-selected"), "true", "筛选未被重置");
  assert.equal(sortBtns[0].getAttribute("aria-pressed"), "true", "排序未被重置");
  assert.equal(getElement("stats-total").textContent, "3");

  // 服务端是「恢复」而不是重复新建:同一条待办只有一份
  const serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.equal(serverList.length, 3);
  assert.equal(serverList.filter((t) => t.text === "撤销乙").length, 1);

  // 跨过多轮 5 秒轮询(测试间隔已缩短):增量同步不得把恢复项再次移除
  await new Promise((r) => setTimeout(r, 450));
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["撤销甲", "撤销乙", "撤销丙"],
    "恢复后的条目不应被轮询带回的旧墓碑移除"
  );
});

test("撤销删除:窗口超时后提示自动消失,之后点击不再发起恢复", async () => {
  await registerAndSeed("undo_timeout", ["超时任务"]);
  filterBtns[0].handlers.click[0]();

  window.TODO_UNDO_WINDOW_MS = 80;
  try {
    clickDelete(0);
    // 提示在删除时同步出现(窗口很短,这里不等 flush 以免已经超时)
    assert.equal(getElement("undo-toast").hidden, false);
    assert.match(getElement("undo-toast-text").textContent, /已删除/);

    await new Promise((r) => setTimeout(r, 260));
    assert.equal(getElement("undo-toast").hidden, true, "窗口到期后提示应自动消失");

    // 超时后点击不再发起恢复:列表与server端都保持删除状态
    getElement("undo-btn").handlers.click[0]();
    await new Promise((r) => setTimeout(r, 200));

    assert.equal(getElement("todo-list").children.length, 0);
    const serverList = await (await fetch(`${base}/api/todos`)).json();
    assert.equal(serverList.length, 0, "超时后的点击不应恢复任何条目");
  } finally {
    window.TODO_UNDO_WINDOW_MS = 5000;
  }
});

test("撤销删除:连续删除只保留一条提示,撤销仅恢复最近一条", async () => {
  await registerAndSeed("undo_stack", ["连续一", "连续二", "连续三"]);
  filterBtns[0].handlers.click[0]();
  sortBtns[0].handlers.click[0]();

  // 不等待中间结果,连续删除两条:第二次删除应复用同一个提示节点
  clickDelete(0); // 连续一
  clickDelete(0); // 连续二
  await flush();

  assert.deepEqual(renderedItems().map((i) => i.text), ["连续三"]);
  assert.equal(getElement("undo-toast").hidden, false, "连续删除后只保留一个提示");
  assert.match(getElement("undo-toast-text").textContent, /已删除/);

  getElement("undo-btn").handlers.click[0]();
  await flushLong();

  // 只恢复最近删除的「连续二」,更早删除的「连续一」保持墓碑
  assert.deepEqual(renderedItems().map((i) => i.text), ["连续二", "连续三"]);
  const serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.deepEqual(
    serverList.map((t) => t.text).sort(),
    ["连续二", "连续三"].sort(),
    "撤销只作用于最近一次删除"
  );
  assert.ok(!serverList.some((t) => t.text === "连续一"));
  assert.equal(getElement("undo-toast").hidden, true);
});

test("撤销删除:恢复后保留截止时间,完成/改名不会把 dueAt 提交为 null", async () => {
  await registerAndSeed("undo_due", []);
  filterBtns[0].handlers.click[0](); // 全部
  // 按创建时间倒序,保证索引稳定且不受优先级/截止时间视图影响
  sortBtns[3].handlers.click[0]();

  const dueInputValue = core.dueAtToInputValue(Date.now() + 24 * 60 * 60 * 1000);
  const expectedDue = core.dueInputToDueAt(dueInputValue);
  assert.ok(expectedDue > Date.now(), "测试用截止时间应在未来");

  fillInput("todo-input", "撤销保留截止");
  fillInput("todo-due-input", dueInputValue);
  submitForm("todo-form");
  await flushLong();

  const findLi = (text) =>
    getElement("todo-list").children.find((li) => li.children[1].textContent === text);
  const dueBadgeOf = (li) => li.children.find((c) => c.classList.contains("todo-due"));

  let li = findLi("撤销保留截止");
  assert.ok(li, "应渲染新建的待办");
  let badge = dueBadgeOf(li);
  assert.ok(badge, "新建后应展示截止时间");
  const badgeText = badge.textContent;
  assert.match(badgeText, /^截止 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  // 经 UI 删除后再撤销:截止时间必须原样回到列表
  clickDelete(0);
  await flush();
  assert.equal(findLi("撤销保留截止"), undefined, "删除后条目应从列表移除");
  assert.equal(getElement("undo-toast").hidden, false, "删除后应显示撤销提示");

  getElement("undo-btn").handlers.click[0]();
  await flushLong();

  li = findLi("撤销保留截止");
  assert.ok(li, "撤销后条目应恢复");
  badge = dueBadgeOf(li);
  assert.ok(badge, "撤销恢复后仍应展示截止时间");
  assert.equal(badge.textContent, badgeText, "撤销恢复后的截止时间文案应与删除前一致");

  let serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.equal(
    serverList.find((t) => t.text === "撤销保留截止").dueAt,
    expectedDue,
    "撤销恢复后服务端 dueAt 不应丢失"
  );

  // 切换完成状态 + 修改文本:若恢复时本地丢了 dueAt,这里会把 dueAt:null 提交上去
  const idxBefore = renderedItems().findIndex((i) => i.text === "撤销保留截止");
  clickCheckbox(idxBefore);
  await flushLong();

  const idxAfter = renderedItems().findIndex((i) => i.text === "撤销保留截止");
  const { editor } = startEditing(idxAfter);
  editor.value = "撤销保留截止-改名";
  editor.handlers.input[0]();
  editor.handlers.blur[0]({});
  await flushLong();

  const token = await loginToken("undo_due");
  serverList = await (
    await fetch(`${base}/api/todos`, { headers: { Authorization: "Bearer " + token } })
  ).json();
  const updated = serverList.find((t) => t.text === "撤销保留截止-改名");
  assert.ok(updated, "改名应持久化");
  assert.equal(updated.completed, true, "完成状态应持久化");
  assert.equal(
    updated.dueAt,
    expectedDue,
    "完成/改名后服务端 dueAt 仍应等于原值,而不是 null"
  );
});

test("撤销删除:登出后清理撤销入口,点击不再发起恢复请求", async () => {
  await registerAndSeed("undo_logout", ["登出前删除"]);
  filterBtns[0].handlers.click[0]();

  clickDelete(0);
  await flush();
  assert.equal(getElement("undo-toast").hidden, false);

  getElement("logout-btn").handlers.click[0]();
  await flush();
  assert.equal(getElement("undo-toast").hidden, true, "登出后应清理撤销入口");

  const calls = await recordFetch(async () => {
    getElement("undo-btn").handlers.click[0]();
    await new Promise((r) => setTimeout(r, 150));
  });
  assert.equal(
    calls.filter((url) => url.includes("/restore")).length,
    0,
    "登出后的撤销点击不应发起恢复请求"
  );
});

/* ---------- 创建时间排序:增量同步 ---------- */

test("增量同步:远端新建的最新项排在最前,纯完成变更不跳位", async () => {
  // 使用独立用户 nora,避免与前面用例的用户数据混杂
  getElement("logout-btn").handlers.click[0]();
  await flush();
  clickTab(1);
  fillInput("register-username", "nora");
  fillInput("register-password", "secret1234567");
  submitForm("register-form");
  await flush();

  // 本用例验证「创建时间」视图下的顺序稳定性,先切换到该视图
  sortBtns[3].handlers.click[0]();
  assert.equal(sortBtns[3].getAttribute("aria-pressed"), "true");

  fillInput("todo-input", "较早任务");
  submitForm("todo-form");
  await flush();
  fillInput("todo-input", "较新任务");
  submitForm("todo-form");
  await flush();

  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["较新任务", "较早任务"],
    "首屏按 createdAt 降序"
  );

  // 模拟第二个浏览器:同一账号新建一条最新的待办
  const loginRes = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "nora", password: "secret1234567" }),
  });
  const { token } = await loginRes.json();
  const authHeaders = {
    "Content-Type": "application/json",
    Authorization: "Bearer " + token,
  };

  const createRes = await fetch(`${base}/api/todos`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ text: "远端最新任务" }),
  });
  assert.equal(createRes.status, 201);

  // 等待轮询把远端新增合并进来
  await new Promise((r) => setTimeout(r, 600));

  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["远端最新任务", "较新任务", "较早任务"],
    "增量同步后最新创建的在最前"
  );

  // 另一会话只变更完成状态:createdAt 不变,条目不应跳位
  const remoteList = await (await fetch(`${base}/api/todos`, {
    headers: { Authorization: "Bearer " + token },
  })).json();
  const oldest = remoteList.find((t) => t.text === "较早任务");
  assert.ok(oldest);
  const patchRes = await fetch(`${base}/api/todos/${encodeURIComponent(oldest.id)}`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ completed: true }),
  });
  assert.equal(patchRes.status, 200);

  await new Promise((r) => setTimeout(r, 600));

  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["远端最新任务", "较新任务", "较早任务"],
    "纯完成状态变更不应导致条目跳位"
  );
  assert.equal(renderedItems()[2].completed, true);
});

/* ---------- 关键字搜索 ---------- */

test("关键字搜索:与三态筛选组合、无结果专用空状态、清空恢复全量", async () => {
  await registerAndSeed("noah", ["买牛奶", "写代码", "买面包"]);
  // 默认按创建时间倒序:最后创建的排在最前
  assert.deepEqual(renderedItems().map((i) => i.text), ["买面包", "写代码", "买牛奶"]);
  assert.equal(getElement("search-clear-btn").hidden, true, "未搜索时不显示清除按钮");

  // 输入非空关键字:检索命中项,统计按结果集口径
  typeSearch("买");
  await flush();
  assert.deepEqual(renderedItems().map((i) => i.text), ["买面包", "买牛奶"]);
  assert.equal(getElement("search-clear-btn").hidden, false);
  assert.match(getElement("search-status").textContent, /找到 2 项匹配「买」/);
  assert.equal(getElement("stats-total").textContent, "2", "搜索态统计按结果集展示");

  // 与三态筛选 AND 组合:已完成标签下暂无命中项
  filterBtns[2].handlers.click[0]();
  assert.equal(getElement("todo-list").children.length, 0);
  assert.equal(getElement("empty-state").hidden, false);
  assert.equal(getElement("empty-state-title").textContent, "没有匹配的待办");
  assert.match(getElement("empty-state-text").textContent, /匹配「买」/);
  assert.equal(getElement("empty-state-action").hidden, true, "搜索态不提供添加引导");
  assert.equal(getElement("list-pagination").hidden, true);

  filterBtns[1].handlers.click[0](); // 进行中:两条都匹配
  assert.equal(getElement("todo-list").children.length, 2);

  // 完成一条后,已完成筛选下只显示该条
  filterBtns[0].handlers.click[0]();
  clickCheckbox(1); // 买牛奶(搜索命中集按创建时间倒序,买牛奶在第二位)
  await flush();
  filterBtns[2].handlers.click[0]();
  assert.deepEqual(renderedItems().map((i) => i.text), ["买牛奶"]);
  filterBtns[0].handlers.click[0]();

  // 无结果:展示含关键字的专用空状态,隐藏添加入口与分页
  typeSearch("不存在的关键字");
  await flush();
  assert.equal(getElement("todo-list").children.length, 0);
  assert.equal(getElement("empty-state-title").textContent, "没有匹配的待办");
  assert.match(getElement("empty-state-text").textContent, /不存在的关键字/);
  assert.equal(getElement("empty-state-action").hidden, true);
  assert.equal(getElement("list-pagination").hidden, true);

  // 清除按钮:发起不带 q 的 GET,恢复全量列表
  getElement("search-clear-btn").handlers.click[0]();
  await flush();
  assert.deepEqual(renderedItems().map((i) => i.text), ["买面包", "写代码", "买牛奶"]);
  assert.equal(getElement("todo-search").value, "");
  assert.equal(getElement("search-clear-btn").hidden, true);
  assert.equal(getElement("search-status").textContent, "");
  assert.equal(getElement("stats-total").textContent, "3");
});

test("关键字搜索:清空请求不带 q,纯空白与 Esc 等价于清空", async () => {
  assert.ok(window.TodoApi.hasSession(), "应处于登录态");

  // 清除按钮
  typeSearch("买");
  await flush();
  assert.equal(getElement("todo-list").children.length, 2);

  let rec = recordRequests();
  try {
    getElement("search-clear-btn").handlers.click[0]();
    await flush();
  } finally {
    rec.restore();
  }
  assert.ok(
    rec.urls.some((u) => /\/api\/todos$/.test(u)),
    "清空搜索应请求不带 q 的全量列表"
  );
  assert.ok(!rec.urls.some((u) => /[?&]q=/.test(u)), "清空请求不应带 q");
  assert.ok(!rec.urls.some((u) => /[?&]since=/.test(u)), "清空请求不应带 since");
  assert.deepEqual(renderedItems().map((i) => i.text), ["买面包", "写代码", "买牛奶"]);

  // Esc 清除
  typeSearch("代码");
  await flush();
  assert.deepEqual(renderedItems().map((i) => i.text), ["写代码"]);
  escapeSearch();
  await flush();
  assert.equal(getElement("todo-search").value, "");
  assert.deepEqual(renderedItems().map((i) => i.text), ["买面包", "写代码", "买牛奶"]);

  // 纯空白等价于清空
  typeSearch("买");
  await flush();
  assert.equal(getElement("todo-list").children.length, 2);
  typeSearch("   ");
  await flush();
  assert.equal(getElement("todo-search").value, "");
  assert.deepEqual(renderedItems().map((i) => i.text), ["买面包", "写代码", "买牛奶"]);
});

test("关键字搜索:q 与 since 互斥,搜索期间暂停轮询,清空后恢复", async () => {
  assert.ok(window.TodoApi.hasSession(), "应处于登录态");
  typeSearch("买");
  await flush();
  assert.equal(getElement("todo-list").children.length, 2);

  let rec = recordRequests();
  try {
    // 轮询间隔 150ms,搜索态下等待多轮均不应出现 since 请求
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(
      rec.urls.filter((u) => /[?&]since=/.test(u)).length,
      0,
      "搜索期间不应发出 since 轮询请求"
    );
    assert.equal(
      rec.urls.filter((u) => /[?&]q=/.test(u)).length,
      0,
      "关键字未变化时不应重复检索"
    );

    // 切换筛选只影响本地投影,不重新请求
    filterBtns[1].handlers.click[0]();
    filterBtns[2].handlers.click[0]();
    filterBtns[0].handlers.click[0]();
    await flush();
    assert.equal(
      rec.urls.filter((u) => /[?&]q=/.test(u)).length,
      0,
      "切换筛选不应重新请求"
    );
  } finally {
    rec.restore();
  }

  // 清空后恢复增量轮询
  let rec2 = recordRequests();
  try {
    getElement("search-clear-btn").handlers.click[0]();
    await new Promise((r) => setTimeout(r, 500));
  } finally {
    rec2.restore();
  }
  assert.ok(
    rec2.urls.some((u) => /[?&]since=/.test(u)),
    "清空搜索后应恢复 since 增量轮询"
  );

  // 任何请求都不会同时携带 q 与 since
  const both = [...rec.urls, ...rec2.urls].filter(
    (u) => /[?&]q=/.test(u) && /[?&]since=/.test(u)
  );
  assert.deepEqual(both, []);
});

test("关键字搜索:搜索态写入不误删未命中项,清除已完成只删命中项", async () => {
  await registerAndSeed("olivia", ["苹果", "香蕉", "牛奶"]);
  typeSearch("苹果");
  await flush();
  assert.deepEqual(renderedItems().map((i) => i.text), ["苹果"]);

  // 搜索态下新建:一条命中、一条不命中
  fillInput("todo-input", "苹果派");
  submitForm("todo-form");
  await new Promise((r) => setTimeout(r, 300));
  fillInput("todo-input", "整理房间");
  submitForm("todo-form");
  await new Promise((r) => setTimeout(r, 300));

  // 结果集只保留命中项;未命中的新条目仍存在于服务端(没有误删)
  assert.deepEqual(renderedItems().map((i) => i.text), ["苹果派", "苹果"]);
  let serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.deepEqual(
    serverList.map((t) => t.text).sort(),
    ["苹果", "苹果派", "整理房间", "香蕉", "牛奶"].sort(),
    "未命中关键字的条目不应因搜索而被删除"
  );

  // 编辑命中项使其不再命中:结果集移除,服务端仍可查到新文本
  const { editor } = startEditing(1); // 苹果(最新创建的苹果派在首位)
  editor.value = "西瓜";
  editor.handlers.input[0]({});
  editor.handlers.blur[0]({});
  await new Promise((r) => setTimeout(r, 400));

  assert.deepEqual(renderedItems().map((i) => i.text), ["苹果派"]);
  serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.deepEqual(
    serverList.map((t) => t.text).sort(),
    ["苹果派", "整理房间", "西瓜", "香蕉", "牛奶"].sort(),
    "改名后服务端保留新文本,不应触发 DELETE"
  );

  // 清除已完成:仅删除命中关键字且已完成的条目
  await registerAndSeed("paul", ["买牛奶", "买面包", "写代码"]);
  clickCheckbox(0);
  await flush();
  clickCheckbox(1);
  await flush();
  clickCheckbox(2);
  await flush();
  assert.equal(getElement("stats-completed").textContent, "3");

  typeSearch("买");
  await flush();
  assert.deepEqual(renderedItems().map((i) => i.text), ["买面包", "买牛奶"]);
  assert.equal(getElement("clear-completed-btn").disabled, false);

  const clearBtn = getElement("clear-completed-btn");
  clearBtn.handlers.click[0](); // 进入二次确认
  clearBtn.handlers.click[0](); // 真正清除
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(getElement("todo-list").children.length, 0, "命中且已完成的条目应被清除");
  serverList = await (await fetch(`${base}/api/todos`)).json();
  assert.deepEqual(
    serverList.map((t) => t.text),
    ["写代码"],
    "未命中关键字的已完成条目必须保留"
  );
});

test("关键字搜索:快速连续输入只采纳最后一次关键字(过期响应被丢弃)", async () => {
  await registerAndSeed("quinn", ["苹果", "代码"]);

  const realFetch = global.fetch;
  let releaseApple;
  const appleGate = new Promise((resolve) => {
    releaseApple = resolve;
  });
  const appleQuery = encodeURIComponent("苹果");

  // 挂起第一条(苹果)检索请求的响应,模拟网络乱序
  global.fetch = function (url, opts) {
    const target = String(url);
    const result = realFetch(url, opts);
    if (/[?&]q=/.test(target) && target.includes(appleQuery)) {
      return result.then((res) => appleGate.then(() => res));
    }
    return result;
  };

  try {
    typeSearch("苹果");
    await new Promise((r) => setTimeout(r, 60)); // 请求已发出但未返回
    typeSearch("代码");
    await flush();
    assert.deepEqual(renderedItems().map((i) => i.text), ["代码"]);

    // 释放过期响应:不应覆盖最新关键字的结果
    releaseApple();
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(renderedItems().map((i) => i.text), ["代码"]);
    assert.match(getElement("search-status").textContent, /「代码」/);
  } finally {
    releaseApple();
    global.fetch = realFetch;
  }

  // 收尾:清空搜索,避免影响后续用例
  getElement("search-clear-btn").handlers.click[0]();
  await flush();
});
/* ---------- 关键字搜索 ---------- */

test("关键字搜索:输入即检索,与三态筛选组合,清空恢复全量列表", async () => {
  await seedUser("kate48", ["买牛奶", "写代码", "买咖啡", "跑步"]);
  // 默认按创建时间倒序
  assert.deepEqual(renderedItems().map((i) => i.text), ["跑步", "买咖啡", "写代码", "买牛奶"]);

  const recorder = recordFetchUrls();
  try {
    typeSearch("买");

    // 测试环境关闭了防抖:输入即发起检索(轮询请求不带 q,不计入)
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(recorder.qRequests().length, 1, "输入关键字应立即发起检索");

    await waitFor(
      () => renderedItems().map((i) => i.text).join("|") === "买咖啡|买牛奶",
      "检索响应到达后应渲染命中项(创建时间倒序)"
    );
    assert.equal(recorder.qRequests().length, 1);
    assert.match(recorder.qRequests()[0], new RegExp(`q=${encodeURIComponent("买")}(&|$)`));

    // 统计按当前结果集口径展示(与 PR #49 的搜索行为一致)
    assert.equal(getElement("stats-total").textContent, "2");
    assert.equal(getElement("remaining-count-number").textContent, "2");

    // 搜索 × 「进行中」:命中项均为未完成,组合后仍是两条
    filterBtns[1].handlers.click[0]();
    assert.deepEqual(renderedItems().map((i) => i.text), ["买咖啡", "买牛奶"]);

    // 搜索 × 「已完成」:无命中,展示搜索语境空状态且不显示添加引导
    filterBtns[2].handlers.click[0]();
    assert.equal(getElement("todo-list").children.length, 0);
    assert.equal(getElement("empty-state").hidden, false);
    assert.equal(getElement("empty-state-title").textContent, "没有匹配的待办");
    assert.match(getElement("empty-state-text").textContent, /买/);
    assert.equal(getElement("empty-state-action").hidden, true);

    // 回到「全部」后清空搜索:不发送请求,直接恢复内存中的全量列表
    filterBtns[0].handlers.click[0]();
    const qBeforeClear = recorder.qRequests().length;

    typeSearch("   ");
    assert.deepEqual(
      renderedItems().map((i) => i.text),
      ["跑步", "买咖啡", "写代码", "买牛奶"],
      "纯空白关键字立即恢复普通列表"
    );

    typeSearch("");
    await waitSearch();
    assert.deepEqual(
      renderedItems().map((i) => i.text),
      ["跑步", "买咖啡", "写代码", "买牛奶"]
    );
    assert.equal(recorder.qRequests().length, qBeforeClear, "清空搜索不应发起任何检索请求");
  } finally {
    recorder.restore();
  }
});

test("关键字搜索:200ms 防抖窗口内连续输入只合并为一次检索", async () => {
  await seedUser("debounce48", ["防抖牛奶", "防抖面包"]);

  // 全局默认关闭防抖以保证多数用例断言确定;这里临时恢复生产默认值,
  // 覆盖「输入 -> 防抖 -> 只检索最后一次关键字」的真实分支。
  window.TODO_SEARCH_DEBOUNCE_MS = 200;
  const recorder = recordFetchUrls();
  try {
    typeSearch("防");
    typeSearch("防抖");

    // 防抖窗口内不应发起检索(轮询请求不带 q,不计入)
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(recorder.qRequests().length, 0, "防抖窗口内不应立即发起检索");

    await waitFor(
      () => recorder.qRequests().length === 1,
      "防抖到期后应发起一次检索"
    );
    assert.match(
      recorder.qRequests()[0],
      new RegExp(`q=${encodeURIComponent("防抖")}(&|$)`),
      "应只检索最后一次输入的关键字"
    );
    await waitFor(
      () => renderedItems().map((i) => i.text).join("|") === "防抖面包|防抖牛奶",
      "防抖结束后的检索结果应渲染(创建时间倒序)"
    );

    // 再观察一小段时间:不应补发第一次输入的检索
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(recorder.qRequests().length, 1, "连续输入只应合并为一次检索");
  } finally {
    recorder.restore();
    window.TODO_SEARCH_DEBOUNCE_MS = 0;
  }

  // 收尾:清空搜索,恢复普通列表
  getElement("search-clear-btn").handlers.click[0]();
  await flush();
});

test("关键字搜索:回车立即检索,q 与 since 互斥,搜索态写操作不影响未命中项", async () => {
  await seedUser("liam48", ["苹果", "香蕉", "苹果派"]);

  const recorder = recordFetchUrls();
  try {
    typeSearch("苹果");
    await waitFor(() => recorder.qRequests().length === 1, "输入关键字应发起检索");
    const beforeEnter = recorder.qRequests().length;
    assert.equal(pressSearchEnter(), true, "回车应被搜索框拦截");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      recorder.qRequests().length,
      beforeEnter + 1,
      "回车应立即再发起一次检索"
    );
    await waitFor(
      () => renderedItems().map((i) => i.text).join("|") === "苹果派|苹果",
      "回车检索结果应渲染(创建时间倒序)"
    );

    const qUrls = recorder.qRequests();
    assert.ok(qUrls.length >= 1);
    for (const url of qUrls) {
      assert.match(url, new RegExp(`q=${encodeURIComponent("苹果")}(&|$)`));
    }

    // 任何请求都不得同时携带 q 与 since(检索是全量语义)
    for (const url of recorder.urls) {
      assert.ok(
        !(url.includes("q=") && url.includes("since=")),
        `请求不应同时携带 q 与 since: ${url}`
      );
    }

    // ---------- 搜索态下的写操作 ----------
    // 删除一条命中项:只删这一条,未命中的「香蕉」不受影响
    clickDelete(1); // 苹果(创建较晚的苹果派在首位)
    await flush();
    assert.deepEqual(renderedItems().map((i) => i.text), ["苹果派"]);

    // 新增一条未命中当前关键字的待办:服务端应真实创建,但当前搜索视图不展示它
    fillInput("todo-input", "橙汁");
    submitForm("todo-form");
    await flush();
    assert.deepEqual(
      renderedItems().map((i) => i.text),
      ["苹果派"],
      "新增未命中项不进入当前搜索视图"
    );

    // 勾选命中项:只改这一条
    clickCheckbox(0); // 苹果派
    await flush();
    assert.equal(renderedItems()[0].completed, true);

    // 编辑命中项:改的是全量数据里的同一条
    const { editor } = startEditing(0);
    editor.value = "苹果派改名";
    editor.handlers.blur[0]({});
    await flush();
    assert.deepEqual(renderedItems().map((i) => i.text), ["苹果派改名"]);

    // 清空搜索:恢复全量列表,未命中项(香蕉/橙汁)完好且状态正确
    typeSearch("");
    assert.deepEqual(
      renderedItems(),
      [
        { text: "橙汁", completed: false },
        { text: "苹果派改名", completed: true },
        { text: "香蕉", completed: false },
      ],
      "搜索态写操作不得误删或覆盖未命中项"
    );

    const serverList = await (await fetch(`${base}/api/todos`)).json();
    assert.deepEqual(
      serverList.map((t) => ({ text: t.text, completed: !!t.completed })),
      [
        { text: "香蕉", completed: false },
        { text: "苹果派改名", completed: true },
        { text: "橙汁", completed: false },
      ],
      "服务端列表仍按优先级/创建时间升序返回"
    );
  } finally {
    recorder.restore();
  }
});

test("关键字搜索:无匹配空状态、迟到响应丢弃与会话重置", async () => {
  await seedUser("mia48", ["任务一", "任务二", "杂项"]);

  // ---------- 无匹配:搜索专用空状态,隐藏「添加第一个待办」 ----------
  typeSearch("不存在的关键字");
  await waitFor(
    () => getElement("empty-state").hidden === false && getElement("todo-list").children.length === 0,
    "无匹配时应展示空状态"
  );
  assert.equal(getElement("todo-list").children.length, 0);
  assert.equal(getElement("empty-state").hidden, false);
  assert.equal(getElement("empty-state-title").textContent, "没有匹配的待办");
  assert.match(getElement("empty-state-text").textContent, /不存在的关键字/);
  assert.equal(getElement("empty-state-action").hidden, true);
  assert.equal(getElement("list-pagination").hidden, true);

  // 清空后恢复三条
  typeSearch("");
  assert.equal(getElement("todo-list").children.length, 3);
  assert.equal(getElement("empty-state").hidden, true);

  // ---------- 迟到的搜索响应必须被丢弃 ----------
  const realFetch = global.fetch;
  global.fetch = function (url, opts) {
    if (String(url).includes("/api/todos?") && String(url).includes("q=")) {
      // 模拟慢网络:检索请求比用户清空输入更晚返回
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          realFetch(url, opts).then(resolve, reject);
        }, 250);
      });
    }
    return realFetch(url, opts);
  };
  try {
    typeSearch("任务");
    await new Promise((r) => setTimeout(r, 100)); // 请求已发出但尚未返回(被延迟 250ms)
    typeSearch(""); // 响应到达前清空搜索
    await new Promise((r) => setTimeout(r, 700)); // 等迟到响应回来
    assert.equal(getElement("todo-search").value, "");
    assert.deepEqual(
      renderedItems().map((i) => i.text),
      ["杂项", "任务二", "任务一"],
      "迟到的检索响应不应重新收窄列表"
    );
  } finally {
    global.fetch = realFetch;
  }

  // ---------- 登出重置搜索,重新登录后为全量普通列表 ----------
  typeSearch("任务");
  await waitFor(
    () => renderedItems().map((i) => i.text).join("|") === "任务二|任务一",
    "搜索「任务」应只命中两条"
  );

  getElement("logout-btn").handlers.click[0]();
  await flush();
  assert.equal(getElement("auth-view").hidden, false);
  assert.equal(getElement("todo-search").value, "", "登出后搜索关键字应被清空");

  clickTab(0);
  fillInput("login-username", "mia48");
  fillInput("login-password", "secret1234567");
  submitForm("login-form");
  await waitFor(
    () =>
      getElement("app-view").hidden === false &&
      getElement("current-user").textContent === "mia48" &&
      renderedItems().length === 3,
    "重新登录后应加载全量列表"
  );
  assert.equal(getElement("todo-search").value, "", "重新登录后不应恢复上次搜索");
  assert.deepEqual(
    renderedItems().map((i) => i.text),
    ["杂项", "任务二", "任务一"],
    "重新登录后展示全量列表"
  );
});

test("关键字搜索:命中结果沿用每页 20 条分页与加载更多", async () => {
  const seeds = [];
  for (let i = 0; i < 26; i++) seeds.push(`目标 ${i}`);
  await seedUser("nina48", seeds);
  assert.equal(getElement("stats-total").textContent, "26");

  typeSearch("目标");
  await waitFor(
    () => getElement("todo-list").children.length === 20 && getElement("list-pagination").hidden === false,
    "搜索结果应渲染第一页"
  );

  assert.equal(getElement("todo-list").children.length, 20, "搜索结果默认只渲染一页");
  assert.equal(getElement("stats-total").textContent, "26", "命中集即全量时统计一致");
  assert.equal(getElement("empty-state").hidden, true);
  assert.equal(getElement("list-pagination").hidden, false);
  assert.match(getElement("list-status").textContent, /20 \/ 26/);
  assert.equal(getElement("load-more-btn").hidden, false);

  getElement("load-more-btn").handlers.click[0]();
  assert.equal(getElement("todo-list").children.length, 26);
  assert.match(getElement("list-status").textContent, /已全部加载,共 26 项/);

  // 清空搜索:恢复普通列表并从第一页开始
  typeSearch("");
  assert.equal(getElement("todo-list").children.length, 20);
  assert.equal(getElement("stats-total").textContent, "26");

});

test("逾期未完成筛选:固定时间覆盖四条样例、点击与键盘入口", async (t) => {
  // DOM 桩不解析 index.html,单独校验实际入口的标签语义与初始状态。
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const tablist = /<div[^>]*role="tablist"[^>]*aria-label="筛选待办"[^>]*>([\s\S]*?)<\/div>/.exec(html);
  assert.ok(tablist, "筛选工具栏应包含待办筛选 tablist");
  const entry = /<button\b[^>]*data-filter="overdue"[^>]*>逾期未完成<\/button>/.exec(tablist[1]);
  assert.ok(entry, "逾期未完成入口应位于待办筛选 tablist 内");
  for (const attr of [
    'type="button"', 'id="filter-tab-overdue"', 'class="filter-btn"', 'role="tab"',
    'aria-selected="false"', 'aria-controls="todo-panel"', 'tabindex="-1"',
  ]) {
    assert.ok(entry[0].includes(attr), `筛选入口应包含 ${attr}`);
  }

  let now = Date.UTC(2025, 4, 20, 12);
  const tomorrow = Date.UTC(2025, 4, 21, 12);
  const seeds = [
    { text: "已逾期未完成", completed: false, dueAt: now - 1 },
    { text: "已逾期已完成", completed: true, dueAt: now - 1 },
    { text: "明天到期未完成", completed: false, dueAt: tomorrow },
    { text: "无截止时间未完成", completed: false, dueAt: null },
  ];
  await seedUser("overdue_filter", seeds);
  t.mock.method(Date, "now", () => now);

  const [all, active, completed, overdue] = filterBtns;
  const expected = seeds.slice().reverse().map(({ text, completed }) => ({ text, completed }));
  overdue.handlers.click[0]();
  assert.deepEqual(renderedItems(), [expected[3]]);
  assert.equal(overdue.getAttribute("aria-selected"), "true");
  assert.equal(overdue.getAttribute("tabindex"), "0");
  assert.equal(all.getAttribute("tabindex"), "-1");
  assert.equal(getElement("todo-panel").getAttribute("aria-labelledby"), "filter-tab-overdue");

  all.handlers.click[0]();
  assert.deepEqual(renderedItems(), expected);
  active.handlers.click[0]();
  assert.deepEqual(renderedItems(), expected.filter((item) => !item.completed));
  completed.handlers.click[0]();
  assert.deepEqual(renderedItems(), expected.filter((item) => item.completed));

  const focus = t.mock.method(overdue, "focus");
  completed.handlers.keydown[0]({ key: "ArrowRight", preventDefault() {} });
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(overdue.getAttribute("aria-selected"), "true");
  assert.deepEqual(renderedItems(), [expected[3]]);

  // 搜索只匹配明天到期项,筛选仍先将其排除;跨过截止时间后应自动出现。
  typeSearch("明天");
  await waitFor(() => /找到 1 项匹配/.test(getElement("search-status").textContent));
  assert.deepEqual(renderedItems(), []);
  assert.equal(getElement("empty-state").hidden, false);
  assert.equal(getElement("empty-state-action").hidden, true);

  now = tomorrow + 1;
  await waitFor(() => renderedItems().length === 1, "明天到期项逾期后应自动进入筛选结果");
  assert.deepEqual(renderedItems(), [expected[1]]);
  assert.equal(getElement("empty-state").hidden, true);
});
