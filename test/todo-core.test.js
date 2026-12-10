/**
 * todo 应用核心逻辑单元测试
 *
 * 运行方式:
 *   node --test test/
 *   npm test
 *
 * 只依赖 Node 内置的 node:test 与 assert,无需安装第三方依赖。
 */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const core = require("../todo-core.js");

// 固定 id 生成器,让测试能精确控制数据
function makeTodos(fixtures) {
  return fixtures.map((f, i) => ({
    id: f.id != null ? f.id : `id-${i}`,
    text: f.text,
    completed: !!f.completed,
    createdAt: f.createdAt != null ? f.createdAt : 1000 + i
  }));
}

/* ---------- addTodo ---------- */

test("addTodo 追加一条未完成待办", () => {
  const todos = makeTodos([{ id: "a", text: "写代码" }]);
  const next = core.addTodo(todos, "写测试");

  assert.equal(next.length, 2);
  assert.equal(next[1].text, "写测试");
  assert.equal(next[1].completed, false);
  assert.ok(typeof next[1].id === "string" && next[1].id.length > 0);
  assert.ok(Number.isFinite(next[1].createdAt));
});

test("addTodo 返回新数组,不修改原数组", () => {
  const todos = makeTodos([{ id: "a", text: "写代码" }]);
  const snapshot = JSON.stringify(todos);

  const next = core.addTodo(todos, "写测试");

  assert.notStrictEqual(next, todos);
  assert.equal(JSON.stringify(todos), snapshot, "入参不应被修改");
});

test("addTodo 自动去除首尾空白", () => {
  const todos = makeTodos([]);
  const next = core.addTodo(todos, "  去空白  ");

  assert.equal(next.length, 1);
  assert.equal(next[0].text, "去空白");
});

test("addTodo 拒绝空文本与纯空白文本", () => {
  const todos = makeTodos([{ id: "a", text: "写代码" }]);

  assert.deepEqual(core.addTodo(todos, ""), todos);
  assert.deepEqual(core.addTodo(todos, "   "), todos);
  assert.equal(core.addTodo(todos, "").length, 1);
});

test("addTodo 空数组时也能追加", () => {
  const next = core.addTodo([], "第一条");
  assert.equal(next.length, 1);
  assert.equal(next[0].text, "第一条");
});

test("addTodo 连续多次追加 id 不重复", () => {
  let todos = [];
  for (let i = 0; i < 100; i++) {
    todos = core.addTodo(todos, `任务 ${i}`);
  }
  const ids = new Set(todos.map((t) => t.id));
  assert.equal(ids.size, 100, "生成的 id 应互不相同");
});

/* ---------- toggleTodo ---------- */

test("toggleTodo 将未完成切换为已完成", () => {
  const todos = makeTodos([{ id: "a", text: "写代码", completed: false }]);
  const next = core.toggleTodo(todos, "a");

  assert.equal(next[0].completed, true);
  assert.equal(next[0].text, "写代码");
});

test("toggleTodo 将已完成切换为未完成", () => {
  const todos = makeTodos([{ id: "a", text: "写代码", completed: true }]);
  const next = core.toggleTodo(todos, "a");

  assert.equal(next[0].completed, false);
});

test("toggleTodo 只影响目标项,不影响其他项", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码", completed: false },
    { id: "b", text: "写测试", completed: true }
  ]);

  const next = core.toggleTodo(todos, "a");

  assert.equal(next[0].completed, true);
  assert.equal(next[1].completed, true, "其他项不应被改变");
  assert.equal(next.length, 2);
});

test("toggleTodo 返回新数组,不修改原数组;目标项为新对象", () => {
  const todos = makeTodos([{ id: "a", text: "写代码", completed: false }]);

  const next = core.toggleTodo(todos, "a");

  assert.notStrictEqual(next, todos);
  assert.notStrictEqual(next[0], todos[0]);
  assert.equal(todos[0].completed, false, "原数组项不应被修改");
});

test("toggleTodo 重复切换会回到原状态", () => {
  const todos = makeTodos([{ id: "a", text: "写代码", completed: false }]);
  const once = core.toggleTodo(todos, "a");
  const twice = core.toggleTodo(once, "a");

  assert.equal(twice[0].completed, false);
  assert.deepEqual(twice[0].text, "写代码");
});

test("toggleTodo id 不存在时返回原数组", () => {
  const todos = makeTodos([{ id: "a", text: "写代码" }]);
  assert.strictEqual(core.toggleTodo(todos, "no-such-id"), todos);
});

/* ---------- editTodo ---------- */

test("editTodo 修改指定 id 的文本并返回新数组", () => {
  const todos = makeTodos([
    { id: "a", text: "旧文本", completed: false },
    { id: "b", text: "另一条", completed: true }
  ]);

  const next = core.editTodo(todos, "a", "新文本");

  assert.notStrictEqual(next, todos);
  assert.equal(next[0].text, "新文本");
  assert.equal(next[0].completed, false, "完成状态应保持不变");
  assert.equal(next[1].text, "另一条", "其他项不应被修改");
});

test("editTodo 自动去除首尾空白", () => {
  const todos = makeTodos([{ id: "a", text: "旧文本" }]);
  const next = core.editTodo(todos, "a", "  新文本  ");

  assert.equal(next[0].text, "新文本");
});

test("editTodo 空文本/纯空白不修改并返回原数组(同一引用)", () => {
  const todos = makeTodos([{ id: "a", text: "旧文本" }]);

  assert.strictEqual(core.editTodo(todos, "a", ""), todos);
  assert.strictEqual(core.editTodo(todos, "a", "   "), todos);
  assert.strictEqual(core.editTodo(todos, "a", null), todos);
  assert.equal(todos[0].text, "旧文本");
});

test("editTodo id 不存在时返回原数组(同一引用)", () => {
  const todos = makeTodos([{ id: "a", text: "旧文本" }]);

  assert.strictEqual(core.editTodo(todos, "no-such-id", "新文本"), todos);
});

test("editTodo 不修改入参(原数组与目标项均不变)", () => {
  const todos = makeTodos([
    { id: "a", text: "旧文本", completed: false },
    { id: "b", text: "另一条", completed: true }
  ]);
  const snapshot = JSON.stringify(todos);

  const next = core.editTodo(todos, "a", "新文本");

  assert.notStrictEqual(next[0], todos[0], "目标项应为新对象");
  assert.equal(JSON.stringify(todos), snapshot, "入参不应被修改");
});

/* ---------- removeTodo ---------- */

test("removeTodo 删除指定 id 的待办", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码" },
    { id: "b", text: "写测试" }
  ]);

  const next = core.removeTodo(todos, "a");

  assert.equal(next.length, 1);
  assert.equal(next[0].id, "b");
});

test("removeTodo 返回新数组,不修改原数组", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码" },
    { id: "b", text: "写测试" }
  ]);
  const snapshot = JSON.stringify(todos);

  const next = core.removeTodo(todos, "a");

  assert.notStrictEqual(next, todos);
  assert.equal(JSON.stringify(todos), snapshot);
});

test("removeTodo 删除最后一项后得到空数组", () => {
  const todos = makeTodos([{ id: "a", text: "写代码" }]);
  const next = core.removeTodo(todos, "a");
  assert.deepEqual(next, []);
});

test("removeTodo id 不存在时返回原数组", () => {
  const todos = makeTodos([{ id: "a", text: "写代码" }]);
  assert.strictEqual(core.removeTodo(todos, "no-such-id"), todos);
});

/* ---------- getStats(实时计数) ---------- */

test("getStats 统计总数、已完成与未完成数量", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码", completed: false },
    { id: "b", text: "写测试", completed: true },
    { id: "c", text: "写文档", completed: false }
  ]);

  assert.deepEqual(core.getStats(todos), { total: 3, completed: 1, remaining: 2 });
});

test("getStats 空数组与非数组入参返回零值", () => {
  assert.deepEqual(core.getStats([]), { total: 0, completed: 0, remaining: 0 });
  assert.deepEqual(core.getStats(null), { total: 0, completed: 0, remaining: 0 });
  assert.deepEqual(core.getStats("oops"), { total: 0, completed: 0, remaining: 0 });
});

test("getStats 不修改入参", () => {
  const todos = makeTodos([{ id: "a", text: "写代码", completed: true }]);
  const snapshot = JSON.stringify(todos);

  const stats = core.getStats(todos);

  assert.notStrictEqual(stats, todos);
  assert.equal(JSON.stringify(todos), snapshot);
});

/* ---------- clearCompleted(一键清除已完成) ---------- */

test("clearCompleted 只删除已完成项,保留进行中的项", () => {
  const todos = makeTodos([
    { id: "a", text: "进行中 1", completed: false },
    { id: "b", text: "已完成 1", completed: true },
    { id: "c", text: "进行中 2", completed: false },
    { id: "d", text: "已完成 2", completed: true }
  ]);

  const next = core.clearCompleted(todos);

  assert.deepEqual(next.map((t) => t.id), ["a", "c"]);
  assert.ok(next.every((t) => !t.completed));
});

test("clearCompleted 返回新数组,不修改入参", () => {
  const todos = makeTodos([
    { id: "a", text: "进行中", completed: false },
    { id: "b", text: "已完成", completed: true }
  ]);
  const snapshot = JSON.stringify(todos);

  const next = core.clearCompleted(todos);

  assert.notStrictEqual(next, todos);
  assert.equal(JSON.stringify(todos), snapshot);
});

test("clearCompleted 没有已完成项时返回原数组引用", () => {
  const todos = makeTodos([
    { id: "a", text: "进行中 1", completed: false },
    { id: "b", text: "进行中 2", completed: false }
  ]);

  assert.strictEqual(core.clearCompleted(todos), todos);
});

test("clearCompleted 非数组入参返回空数组", () => {
  assert.deepEqual(core.clearCompleted(null), []);
  assert.deepEqual(core.clearCompleted(undefined), []);
  assert.deepEqual(core.clearCompleted("oops"), []);
});

test("clearCompleted 全部为已完成时得到空数组", () => {
  const todos = makeTodos([
    { id: "a", text: "已完成 1", completed: true },
    { id: "b", text: "已完成 2", completed: true }
  ]);

  assert.deepEqual(core.clearCompleted(todos), []);
});

/* ---------- clearCompleted ---------- */

test("clearCompleted 移除所有已完成项,保留未完成项及其顺序", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码", completed: true },
    { id: "b", text: "写测试", completed: false },
    { id: "c", text: "喝水", completed: true },
    { id: "d", text: "散步", completed: false }
  ]);

  const next = core.clearCompleted(todos);

  assert.deepEqual(next.map((t) => t.id), ["b", "d"]);
});

test("clearCompleted 全部已完成时返回空数组", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码", completed: true },
    { id: "b", text: "写测试", completed: true }
  ]);

  const next = core.clearCompleted(todos);

  assert.notStrictEqual(next, todos);
  assert.deepEqual(next, []);
});

test("clearCompleted 无已完成项时返回原数组(引用相同)", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码", completed: false },
    { id: "b", text: "写测试", completed: false }
  ]);

  assert.strictEqual(core.clearCompleted(todos), todos);

  const empty = [];
  assert.strictEqual(core.clearCompleted(empty), empty);
});

test("clearCompleted 不修改入参", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码", completed: true },
    { id: "b", text: "写测试", completed: false }
  ]);
  const snapshot = JSON.stringify(todos);

  const next = core.clearCompleted(todos);

  assert.notStrictEqual(next, todos);
  assert.equal(JSON.stringify(todos), snapshot, "入参不应被修改");
  assert.equal(todos.length, 2);
});

/* ---------- getVisibleTodos(联动筛选) ---------- */

test("getVisibleTodos 按 active 只返回未完成项", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码", completed: false },
    { id: "b", text: "写测试", completed: true }
  ]);

  assert.deepEqual(core.getVisibleTodos(todos, core.FILTERS.ACTIVE), [todos[0]]);
});

test("getVisibleTodos 按 completed 只返回已完成项", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码", completed: false },
    { id: "b", text: "写测试", completed: true }
  ]);

  assert.deepEqual(core.getVisibleTodos(todos, core.FILTERS.COMPLETED), [todos[1]]);
});

test("getVisibleTodos 按 overdue 只返回严格超过截止时间的未完成项", () => {
  const now = Date.UTC(2025, 0, 15, 12);
  const todos = [
    { text: "已逾期未完成", completed: false, dueAt: now - 1 },
    { text: "已逾期已完成", completed: true, dueAt: now - 1 },
    { text: "明天到期未完成", completed: false, dueAt: now + 86_400_000 },
    { text: "无截止时间未完成", completed: false, dueAt: null }
  ];

  assert.deepEqual(core.getVisibleTodos(todos, core.FILTERS.OVERDUE, now), [todos[0]]);
  assert.deepEqual(core.getVisibleTodos(todos, core.FILTERS.OVERDUE, now - 1), []);
  assert.deepEqual(core.getVisibleTodos(todos, core.FILTERS.ALL, now), todos);
  assert.deepEqual(core.getVisibleTodos(todos, core.FILTERS.ACTIVE, now), [todos[0], todos[2], todos[3]]);
  assert.deepEqual(core.getVisibleTodos(todos, core.FILTERS.COMPLETED, now), [todos[1]]);
  assert.equal(core.getEmptyStateText(todos, core.FILTERS.OVERDUE, null, now), null);
  assert.match(core.getEmptyStateText(todos, core.FILTERS.OVERDUE, null, now - 1), /截止时间且未完成/);
  assert.match(core.getEmptyStateText(todos, core.FILTERS.OVERDUE, "待办", now - 1), /没有逾期未完成/);
});

test("getVisibleTodos 默认/非法筛选返回全部导航副本", () => {
  const todos = makeTodos([
    { id: "a", text: "写代码", completed: false },
    { id: "b", text: "写测试", completed: true }
  ]);

  assert.deepEqual(core.getVisibleTodos(todos, core.FILTERS.ALL), todos);
  assert.deepEqual(core.getVisibleTodos(todos, "bogus"), todos);
  assert.notStrictEqual(core.getVisibleTodos(todos, core.FILTERS.ALL), todos, "应返回副本");
});

/* ---------- sanitizeItems(数据清洗) ---------- */

test("sanitizeItems 过滤非法项,保留合法项", () => {
  const raw = [
    { id: "a", text: "合法" },
    { id: "b", text: 123 },
    null,
    "字符串",
    { id: "c", text: "合法2", completed: true }
  ];

  const clean = core.sanitizeItems(raw);

  assert.equal(clean.length, 2);
  assert.equal(clean[0].text, "合法");
  assert.equal(clean[1].text, "合法2");
});

test("sanitizeItems 非数组入参返回空数组", () => {
  assert.deepEqual(core.sanitizeItems("oops"), []);
  assert.deepEqual(core.sanitizeItems(null), []);
  assert.deepEqual(core.sanitizeItems(undefined), []);
});

/* ---------- getEmptyStateText(空状态提示) ---------- */

test("无任何待办时返回默认空状态文案", () => {
  assert.equal(core.getEmptyStateText([], core.FILTERS.ALL), "暂无待办,添加一条开始吧 ✨");
  assert.equal(core.getEmptyStateText([], core.FILTERS.ACTIVE), "暂无待办,添加一条开始吧 ✨");
});

test("视图非空时不返回空状态文案", () => {
  const todos = makeTodos([{ id: "a", text: "写代码", completed: false }]);
  assert.equal(core.getEmptyStateText(todos, core.FILTERS.ALL), null);
  assert.equal(core.getEmptyStateText(todos, core.FILTERS.ACTIVE), null); // 未完成项可见
});

test("active 筛选下全部已完成时返回未完成语境文案", () => {
  const todos = makeTodos([{ id: "a", text: "写代码", completed: true }]);
  assert.equal(core.getEmptyStateText(todos, core.FILTERS.ACTIVE), "没有未完成的待办 🎉");
});

test("completed 筛选下全部未完成时返回已完成语境文案", () => {
  const todos = makeTodos([{ id: "a", text: "写代码", completed: false }]);
  assert.equal(core.getEmptyStateText(todos, core.FILTERS.COMPLETED), "还没有已完成的待办 💪");
});

test("非法筛选且视图为空时返回兜底文案", () => {
  assert.equal(core.getEmptyStateText([], "bogus"), "暂无待办,添加一条开始吧 ✨");
});

test("非数组入参返回默认空状态文案", () => {
  assert.equal(core.getEmptyStateText(null, core.FILTERS.ALL), "暂无待办,添加一条开始吧 ✨");
});

/* ---------- getVisiblePage / getPaginationState(长列表分页) ---------- */

test("默认每页 20 条", () => {
  assert.equal(core.DEFAULT_PAGE_SIZE, 20);
});

test("getVisiblePage 只返回前 limit 条,不修改入参", () => {
  const items = makeTodos(Array.from({ length: 25 }, (_, i) => ({ text: `任务 ${i}` })));
  const snapshot = JSON.stringify(items);

  const page = core.getVisiblePage(items, 20);

  assert.equal(page.length, 20);
  assert.equal(page[19].text, "任务 19");
  assert.equal(JSON.stringify(items), snapshot, "入参不应被修改");
  assert.notStrictEqual(page, items, "应返回新数组");
});

test("getVisiblePage 条目不足一页时返回完整副本", () => {
  const items = makeTodos([{ text: "a" }, { text: "b" }]);
  const page = core.getVisiblePage(items, 20);

  assert.equal(page.length, 2);
  assert.notStrictEqual(page, items);
  assert.deepEqual(page, items);
});

test("getVisiblePage 非法 limit 回落到默认页大小", () => {
  const items = makeTodos(Array.from({ length: 25 }, (_, i) => ({ text: `任务 ${i}` })));
  assert.equal(core.getVisiblePage(items, 0).length, 20);
  assert.equal(core.getVisiblePage(items, -5).length, 20);
  assert.equal(core.getVisiblePage(items, NaN).length, 20);
  assert.equal(core.getVisiblePage(items, "bogus").length, 20);
});

test("getVisiblePage 非数组入参返回空数组", () => {
  assert.deepEqual(core.getVisiblePage(null, 20), []);
  assert.deepEqual(core.getVisiblePage("oops", 20), []);
});

test("getPaginationState 计算已显示/剩余/是否还有更多", () => {
  assert.deepEqual(core.getPaginationState(25, 20), {
    total: 25,
    shown: 20,
    remaining: 5,
    hasMore: true,
    pageSize: 20
  });

  assert.deepEqual(core.getPaginationState(25, 40), {
    total: 25,
    shown: 25,
    remaining: 0,
    hasMore: false,
    pageSize: 40
  });

  assert.deepEqual(core.getPaginationState(8, 20), {
    total: 8,
    shown: 8,
    remaining: 0,
    hasMore: false,
    pageSize: 20
  });
});

test("getPaginationState 非法总数按 0 处理", () => {
  assert.equal(core.getPaginationState(-3, 20).total, 0);
  assert.equal(core.getPaginationState(NaN, 20).shown, 0);
  assert.equal(core.getPaginationState(undefined, 20).hasMore, false);
});

/* ---------- 优先级 ---------- */

test("createTodo/addTodo 默认优先级为「普通」", () => {
  const next = core.addTodo([], "新任务");
  assert.equal(next[0].priority, core.PRIORITIES.NORMAL);
  assert.equal(core.createTodo("直接创建").priority, core.PRIORITIES.NORMAL);
});

test("toggleTodo / editTodo 保留原有优先级", () => {
  const todos = [
    { id: "a", text: "高优先级", completed: false, priority: core.PRIORITIES.HIGH, createdAt: 1 }
  ];

  const toggled = core.toggleTodo(todos, "a");
  assert.equal(toggled[0].priority, core.PRIORITIES.HIGH);

  const edited = core.editTodo(todos, "a", "改名");
  assert.equal(edited[0].priority, core.PRIORITIES.HIGH);
});

test("setPriority 修改优先级并返回新数组;无效值归一化为普通", () => {
  const todos = [
    { id: "a", text: "任务", completed: false, priority: core.PRIORITIES.NORMAL, createdAt: 1 }
  ];

  const next = core.setPriority(todos, "a", core.PRIORITIES.HIGH);
  assert.notStrictEqual(next, todos);
  assert.equal(next[0].priority, core.PRIORITIES.HIGH);
  assert.equal(todos[0].priority, core.PRIORITIES.NORMAL, "不修改入参");

  // 相同优先级 / 不存在的 id 均返回原引用
  assert.strictEqual(core.setPriority(next, "a", core.PRIORITIES.HIGH), next);
  assert.strictEqual(core.setPriority(todos, "no-such-id", core.PRIORITIES.LOW), todos);

  // 非法优先级按普通处理
  assert.equal(core.setPriority(todos, "a", 99)[0].priority, core.PRIORITIES.NORMAL);
});

test("sortTodos(created):按 createdAt 从新到旧,最新创建的在最前", () => {
  const todos = [
    { id: "oldest", priority: core.PRIORITIES.HIGH, createdAt: 100 },
    { id: "newest", priority: core.PRIORITIES.LOW, createdAt: 300 },
    { id: "middle", priority: core.PRIORITIES.NORMAL, createdAt: 200 }
  ];

  assert.deepEqual(
    core.sortTodos(todos, core.SORT_ORDERS.DESC, core.SORT_MODES.CREATED).map((t) => t.id),
    ["newest", "middle", "oldest"]
  );
  assert.notStrictEqual(core.sortTodos(todos), todos, "返回新数组,不修改入参");
});

test("sortTodos:created 模式忽略 priority,只按 createdAt 倒序", () => {
  const todos = [
    { id: "a", priority: core.PRIORITIES.LOW, createdAt: 100 },
    { id: "b", priority: core.PRIORITIES.HIGH, createdAt: 200 }
  ];

  const sortCreated = (list) =>
    core.sortTodos(list, core.SORT_ORDERS.DESC, core.SORT_MODES.CREATED);
  assert.deepEqual(sortCreated(todos).map((t) => t.id), ["b", "a"]);
  assert.deepEqual(
    sortCreated(todos.map((t) => ({ ...t, priority: core.PRIORITIES.HIGH }))).map((t) => t.id),
    ["b", "a"]
  );
});

test("sortTodos(created):createdAt 相同时按 id 升序兜底,保证顺序稳定", () => {
  const todos = [
    { id: "b", priority: core.PRIORITIES.LOW, createdAt: 100 },
    { id: "c", priority: core.PRIORITIES.HIGH, createdAt: 100 },
    { id: "a", priority: core.PRIORITIES.NORMAL, createdAt: 100 }
  ];

  const sortCreated = (list) =>
    core.sortTodos(list, core.SORT_ORDERS.DESC, core.SORT_MODES.CREATED);
  assert.deepEqual(
    sortCreated(todos).map((t) => t.id),
    ["a", "b", "c"]
  );
  // 重排后再次排序结果一致(稳定)
  assert.deepEqual(
    sortCreated(sortCreated(todos)).map((t) => t.id),
    ["a", "b", "c"]
  );
});

test("sortTodos(asc):优先级从低到高,同级仍按 createdAt 升序", () => {
  const todos = [
    { id: "low", priority: 0, createdAt: 100 },
    { id: "normal-late", priority: 1, createdAt: 300 },
    { id: "high", priority: 2, createdAt: 200 },
    { id: "normal-early", priority: 1, createdAt: 100 }
  ];

  assert.deepEqual(
    core.sortTodos(todos, core.SORT_ORDERS.ASC).map((t) => t.id),
    ["low", "normal-early", "normal-late", "high"]
  );
  assert.deepEqual(
    todos.map((t) => t.id),
    ["low", "normal-late", "high", "normal-early"],
    "排序只作用于副本,不修改入参"
  );

  // 缺省 / 非法方向等价于原有 DESC 行为,保证向后兼容
  const desc = core.sortTodos(todos);
  assert.deepEqual(core.sortTodos(todos, undefined), desc);
  assert.deepEqual(core.sortTodos(todos, "sideways"), desc);
  assert.deepEqual(core.sortTodos(todos, core.SORT_ORDERS.DESC), desc);
  assert.deepEqual(
    desc.map((t) => t.id),
    ["high", "normal-early", "normal-late", "low"]
  );
});

test("normalizeSortOrder:仅接受 asc,其余一律回落到默认 desc", () => {
  assert.equal(core.DEFAULT_SORT_ORDER, core.SORT_ORDERS.DESC);
  assert.equal(core.normalizeSortOrder("asc"), "asc");
  assert.equal(core.normalizeSortOrder("desc"), "desc");
  assert.equal(core.normalizeSortOrder(undefined), "desc");
  assert.equal(core.normalizeSortOrder(null), "desc");
  assert.equal(core.normalizeSortOrder("ASC"), "desc");
  assert.equal(core.normalizeSortOrder(1), "desc");
});

test("sanitizeItems 为缺失/非法 priority 的数据补默认「普通」", () => {
  const clean = core.sanitizeItems([
    { id: "a", text: "无优先级" },
    { id: "b", text: "非法优先级", priority: 7 },
    { id: "c", text: "高优先级", priority: core.PRIORITIES.HIGH }
  ]);

  assert.deepEqual(clean.map((t) => t.priority), [1, 1, 2]);
});

/* ---------- 截止时间(dueAt) ---------- */

test("normalizeDueAt 只接受 0~DUE_AT_MAX 的整数毫秒,其余返回 null", () => {
  assert.equal(core.normalizeDueAt(0), 0);
  assert.equal(core.normalizeDueAt(1700000000000), 1700000000000);
  assert.equal(core.normalizeDueAt(core.DUE_AT_MAX), core.DUE_AT_MAX, "上界本身合法");

  for (const bad of [
    -1,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    "1700000000000",
    null,
    undefined,
    true,
    {},
    core.DUE_AT_MAX + 1,
    8_640_000_000_000_001, // 略微超出 Date 可表示上限
    9_000_000_000_000_000, // 仍在安全整数内,但年份已到五位
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 2
  ]) {
    assert.equal(core.normalizeDueAt(bad), null, `normalizeDueAt(${String(bad)}) 应为 null`);
  }
});

test("isValidDueAt 与 DUE_AT_MAX 边界一致", () => {
  assert.equal(core.isValidDueAt(0), true);
  assert.equal(core.isValidDueAt(core.DUE_AT_MAX), true);
  assert.equal(core.isValidDueAt(core.DUE_AT_MAX + 1), false);
  assert.equal(core.isValidDueAt(-1), false);
  assert.equal(core.isValidDueAt(0.5), false);
  assert.equal(core.isValidDueAt("0"), false);
  assert.equal(core.isValidDueAt(null), false);
  assert.match(core.DUE_AT_ERROR, /dueAt/);
  assert.ok(core.DUE_AT_MAX < 8_640_000_000_000_000, "上界应落在 Date 可表示范围内");
});

test("isOverdue:未完成且 dueAt 严格早于 now 才算过期", () => {
  const now = 1_700_000_000_000;

  assert.equal(core.isOverdue({ completed: false, dueAt: now - 1 }, now), true);
  assert.equal(core.isOverdue({ completed: false, dueAt: now }, now), false, "相等不算过期");
  assert.equal(core.isOverdue({ completed: false, dueAt: now + 1 }, now), false);
  assert.equal(core.isOverdue({ completed: true, dueAt: now - 1 }, now), false, "已完成不算过期");
  assert.equal(core.isOverdue({ completed: false }, now), false, "无截止时间不算过期");
  assert.equal(core.isOverdue({ completed: false, dueAt: "1" }, now), false, "非法值不算过期");
  assert.equal(core.isOverdue(null, now), false);
  assert.equal(core.isOverdue(undefined, now), false);
});

test("isOverdue:now 缺失时使用当前时间", () => {
  const realNow = Date.now();
  assert.equal(core.isOverdue({ completed: false, dueAt: realNow - 60_000 }), true);
  assert.equal(core.isOverdue({ completed: false, dueAt: realNow + 60_000 }), false);
});

test("sortTodos(due):截止时间升序,无截止时间排最后,同值按 createdAt 升序", () => {
  const todos = [
    { id: "none-late", createdAt: 500, priority: 2 },
    { id: "later", createdAt: 100, dueAt: 3000 },
    { id: "earlier-late-created", createdAt: 200, dueAt: 1000 },
    { id: "none-early", createdAt: 100, priority: 0 },
    { id: "earlier-early-created", createdAt: 50, dueAt: 1000 }
  ];

  assert.deepEqual(
    core.sortTodos(todos, core.SORT_ORDERS.DESC, core.SORT_MODES.DUE).map((t) => t.id),
    ["earlier-early-created", "earlier-late-created", "later", "none-early", "none-late"]
  );
  assert.deepEqual(
    core.sortTodos(todos, core.SORT_ORDERS.ASC, core.SORT_MODES.DUE).map((t) => t.id),
    ["earlier-early-created", "earlier-late-created", "later", "none-early", "none-late"],
    "due 模式固定升序,不受 priority 方向影响"
  );
  assert.deepEqual(
    todos.map((t) => t.id),
    ["none-late", "later", "earlier-late-created", "none-early", "earlier-early-created"],
    "排序只作用于副本"
  );
});

test("sortTodos:非法/缺失 mode 回落到原有 priority 行为", () => {
  const todos = [
    { id: "low", priority: 0, createdAt: 100 },
    { id: "high", priority: 2, createdAt: 200 },
    { id: "normal", priority: 1, createdAt: 150 }
  ];

  const legacy = core.sortTodos(todos);
  for (const mode of [undefined, null, "bogus", "", 42]) {
    assert.deepEqual(core.sortTodos(todos, undefined, mode), legacy);
  }
  assert.deepEqual(legacy.map((t) => t.id), ["high", "normal", "low"]);
  assert.deepEqual(
    core.sortTodos(todos, core.SORT_ORDERS.ASC, "bogus").map((t) => t.id),
    ["low", "normal", "high"],
    "非法 mode 时 order 仍按原有 asc 语义生效"
  );
});

test("normalizeSortMode:接受 due/created,其余回落 priority;默认模式为 priority", () => {
  assert.equal(core.DEFAULT_SORT_MODE, core.SORT_MODES.PRIORITY);
  assert.equal(core.normalizeSortMode("due"), "due");
  assert.equal(core.normalizeSortMode("created"), "created");
  assert.equal(core.normalizeSortMode("priority"), "priority");
  assert.equal(core.normalizeSortMode("DESC"), "priority");
  assert.equal(core.normalizeSortMode(undefined), "priority");
  assert.equal(core.normalizeSortMode(null), "priority");
});

test("dueAt 在创建与各种就地更新中透传,不会静默丢失", () => {
  const due = 1_700_000_000_000;
  const created = core.createTodo("带截止时间", core.PRIORITIES.HIGH, due);
  assert.equal(created.dueAt, due);
  assert.equal(core.createTodo("无截止时间").dueAt, null, "缺省为 null");
  assert.equal(core.createTodo("非法截止时间", undefined, "x").dueAt, null);

  const added = core.addTodo([], "新增带截止时间", due);
  assert.equal(added[0].dueAt, due);
  assert.equal(core.addTodo([], "新增无截止时间")[0].dueAt, null);

  const todos = [
    { id: "a", text: "任务", completed: false, priority: 1, dueAt: due, createdAt: 1 }
  ];

  assert.equal(core.toggleTodo(todos, "a")[0].dueAt, due, "切换完成态不应丢失截止时间");
  assert.equal(core.editTodo(todos, "a", "改名")[0].dueAt, due, "编辑文本不应丢失截止时间");
  assert.equal(
    core.setPriority(todos, "a", core.PRIORITIES.LOW)[0].dueAt,
    due,
    "修改优先级不应丢失截止时间"
  );
  assert.equal(core.sanitizeItems(todos)[0].dueAt, due, "sanitizeItems 应保留合法截止时间");
  assert.equal(
    core.sanitizeItems([{ id: "b", text: "非法", dueAt: -5 }])[0].dueAt,
    null,
    "sanitizeItems 应把非法截止时间归一化为 null"
  );
});

test("setDueAt 设置/修改/清除截止时间;未变化或 id 不存在时返回原引用", () => {
  const todos = [
    { id: "a", text: "任务", completed: false, priority: 1, dueAt: 1000, createdAt: 1 },
    { id: "b", text: "另一条", completed: false, priority: 1, dueAt: null, createdAt: 2 }
  ];

  const changed = core.setDueAt(todos, "a", 2000);
  assert.notStrictEqual(changed, todos);
  assert.equal(changed[0].dueAt, 2000);
  assert.equal(changed[1].dueAt, null, "其他项不受影响");
  assert.equal(todos[0].dueAt, 1000, "不修改入参");

  assert.strictEqual(core.setDueAt(changed, "a", 2000), changed, "值未变化返回原引用");
  assert.strictEqual(core.setDueAt(todos, "no-such-id", 1), todos, "id 不存在返回原引用");

  const cleared = core.setDueAt(todos, "a", null);
  assert.equal(cleared[0].dueAt, null, "null 表示清除");
  assert.equal(core.setDueAt(todos, "a", -1)[0].dueAt, null, "非法值等价于清除");
});

test("formatDueAt / dueInputToDueAt / dueAtToInputValue 往返一致", () => {
  assert.equal(core.formatDueAt(null), null);
  assert.equal(core.formatDueAt(1.5), null);

  // 用本地时间构造,断言与时区无关
  const date = new Date(2024, 0, 2, 3, 4, 0, 0);
  assert.equal(core.formatDueAt(date.getTime()), "2024-01-02 03:04");
  assert.equal(core.dueAtToInputValue(date.getTime()), "2024-01-02T03:04");
  assert.equal(core.dueInputToDueAt("2024-01-02T03:04"), date.getTime());
  assert.equal(core.dueInputToDueAt(core.dueAtToInputValue(date.getTime())), date.getTime());
  assert.equal(core.dueAtToInputValue(null), "");

  assert.equal(core.dueInputToDueAt(""), null);
  assert.equal(core.dueInputToDueAt("   "), null);
  assert.equal(core.dueInputToDueAt("2024-02-30T10:00"), null, "不存在的日期应被拒绝");
  assert.equal(core.dueInputToDueAt("not-a-date"), null);
  assert.equal(core.dueInputToDueAt(123), null);
});

test("dueAt 往返对称:含秒/毫秒、年份上界与超范围值", () => {
  // 含秒/毫秒的合法 dueAt:输入框只有分钟精度,往返只能落到整分
  const withSeconds = new Date(2024, 0, 2, 3, 4, 5, 678).getTime();
  assert.equal(core.dueAtToInputValue(withSeconds), "2024-01-02T03:04");
  const minute = core.dueInputToDueAt("2024-01-02T03:04");
  assert.equal(minute, new Date(2024, 0, 2, 3, 4, 0, 0).getTime());
  assert.notEqual(minute, withSeconds, "分钟精度往返会丢弃秒/毫秒,调用方需据此判断是否改动");

  // 上界:年份始终为四位,不会产生 Invalid Date 或五位年份
  const maxText = core.formatDueAt(core.DUE_AT_MAX);
  assert.match(maxText, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  const maxInput = core.dueAtToInputValue(core.DUE_AT_MAX);
  assert.match(maxInput, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "输入值年份必须是四位");
  const roundTrip = core.dueInputToDueAt(maxInput);
  assert.notEqual(roundTrip, null);
  assert.ok(roundTrip <= core.DUE_AT_MAX, "往返后不得超过上界");

  // 超范围值(仍在安全整数/Date 范围内)一律视为无截止时间,
  // 不渲染「截止 null」,也不产生非法输入值
  for (const huge of [
    core.DUE_AT_MAX + 1,
    8_640_000_000_000_001,
    9_000_000_000_000_000
  ]) {
    assert.equal(core.normalizeDueAt(huge), null);
    assert.equal(core.formatDueAt(huge), null);
    assert.equal(core.dueAtToInputValue(huge), "");
  }
  assert.equal(core.formatDueAt(8_640_000_000_000_000), null);
});

test("getDueBadge:过期时无障碍标签同时包含「已过期」与具体时间", () => {
  const due = new Date(2024, 0, 2, 3, 4).getTime();
  const overdue = core.getDueBadge({ completed: false, dueAt: due }, due + 60_000);
  assert.equal(overdue.text, "2024-01-02 03:04");
  assert.equal(overdue.overdue, true);
  assert.match(overdue.ariaLabel, /已过期/);
  assert.match(overdue.ariaLabel, /2024-01-02 03:04/, "读屏也应听到具体截止时间");

  const future = core.getDueBadge({ completed: false, dueAt: due }, due - 1);
  assert.equal(future.overdue, false);
  assert.equal(future.ariaLabel, "截止 2024-01-02 03:04");

  const completed = core.getDueBadge({ completed: true, dueAt: due }, due + 60_000);
  assert.equal(completed.overdue, false, "已完成不算过期");

  assert.equal(core.getDueBadge({ completed: false, dueAt: null }), null);
  assert.equal(core.getDueBadge({ completed: false, dueAt: core.DUE_AT_MAX + 1 }), null);
  assert.equal(core.getDueBadge(null), null);
});

/* ---------- 关键字搜索(与前/后端一致的字面量语义) ---------- */

test("matchesKeyword:大小写不敏感、子串匹配,空关键字命中全部", () => {
  assert.equal(core.matchesKeyword("Buy Milk", "buy"), true);
  assert.equal(core.matchesKeyword("buy milk", "MILK"), true);
  assert.equal(core.matchesKeyword("买牛奶", "牛奶"), true);
  assert.equal(core.matchesKeyword("买牛奶", "面包"), false);
  assert.equal(core.matchesKeyword("任意文本", ""), true);
  assert.equal(core.matchesKeyword("任意文本", "   "), true);
  assert.equal(core.matchesKeyword(null, "x"), false);
});

test("matchesKeyword:% 与 _ 按字面量匹配,不当作通配符", () => {
  assert.equal(core.matchesKeyword("50% off", "50%"), true);
  assert.equal(core.matchesKeyword("50X off", "50%"), false);
  assert.equal(core.matchesKeyword("a_b", "a_b"), true);
  assert.equal(core.matchesKeyword("axb", "a_b"), false);
});

test("normalizeSearchQuery 去掉首尾空白,null/undefined 视为空串", () => {
  assert.equal(core.normalizeSearchQuery("  买牛奶  "), "买牛奶");
  assert.equal(core.normalizeSearchQuery("   "), "");
  assert.equal(core.normalizeSearchQuery(null), "");
  assert.equal(core.normalizeSearchQuery(undefined), "");
});

test("getEmptyStateText 在搜索语境下返回含关键字的专用文案", () => {
  const todos = makeTodos([{ id: "a", text: "买牛奶" }]);

  // 命中集被筛选收窄
  assert.equal(
    core.getEmptyStateText([], core.FILTERS.ALL, "面包"),
    "没有找到包含「面包」的待办 🔍"
  );
  assert.equal(
    core.getEmptyStateText([{ id: "a", text: "买牛奶", completed: true }], core.FILTERS.ACTIVE, "牛奶"),
    "匹配「牛奶」的待办都已完成 🎉"
  );
  assert.equal(
    core.getEmptyStateText([{ id: "a", text: "买牛奶", completed: false }], core.FILTERS.COMPLETED, "牛奶"),
    "匹配「牛奶」的待办中还没有已完成的"
  );

  // 视图非空时不显示空状态
  assert.equal(core.getEmptyStateText(todos, core.FILTERS.ALL, "牛奶"), null);
});
