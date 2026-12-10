/**
 * todo 应用核心逻辑(纯函数,无 DOM/localStorage 依赖)
 *
 * 为了让 addTodo / toggleTodo / removeTodo 等核心逻辑可以被单元测试,
 * 将其与 DOM 渲染和 localStorage 持久化解耦。
 * 同时兼容两种加载方式:
 *  - 浏览器:<script> 加载,暴露全局 TodoCore
 *  - Node  :require() 加载,module.exports 导出
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.TodoCore = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /** 筛选状态 */
  var FILTERS = { ALL: "all", ACTIVE: "active", COMPLETED: "completed", OVERDUE: "overdue" };

  /**
   * 优先级取值:数值越大越靠前。
   *  - 0 低
   *  - 1 普通(默认,保证旧数据/未设置时列表观感不变)
   *  - 2 高
   * 使用小整数而非字符串:排序可在 SQL 直接完成(ORDER BY priority DESC),
   * 也便于后续插入中间档位。
   */
  var PRIORITIES = { LOW: 0, NORMAL: 1, HIGH: 2 };
  var DEFAULT_PRIORITY = PRIORITIES.NORMAL;
  var PRIORITY_LABELS = { 0: "低", 1: "普通", 2: "高" };

  /** 长列表分页:每页默认条数 */
  var DEFAULT_PAGE_SIZE = 20;

  /**
   * 列表排序方向(仅前端视图偏好,不参与持久化):
   *  - desc 优先级高→低(默认,与服务端 ORDER BY priority DESC 一致)
   *  - asc  优先级低→高
   * 两个方向内部同优先级一律按 createdAt 升序,保证顺序稳定。
   */
  var SORT_ORDERS = { DESC: "desc", ASC: "asc" };
  var DEFAULT_SORT_ORDER = SORT_ORDERS.DESC;

  /**
   * 列表排序维度(仅前端视图偏好,不参与持久化):
   *  - priority 按优先级排序,方向由 SORT_ORDERS 决定(默认)
   *  - due      按截止时间升序:有截止时间的在前(由早到晚),无截止时间的排在末尾;
   *             同一截止时间仍按 createdAt 升序,保证顺序稳定。
   *  - created  按创建时间从新到旧,同一时间按 id 升序,保证顺序稳定。
   * 缺省/非法模式一律回落到 priority(desc),即仓库既有的默认列表观感。
   * 注意:应用层(todo.js)的初始视图是 created(按创建时间倒序),调用方
   * 始终显式传入 mode;这里保留 priority 仅为兼容既有纯函数语义。
   */
  var SORT_MODES = { PRIORITY: "priority", DUE: "due", CREATED: "created" };
  var DEFAULT_SORT_MODE = SORT_MODES.PRIORITY;

  /**
   * 截止时间可表示范围上界:9999-01-01T00:00:00.000Z 的前 1 毫秒。
   * 之所以不用 Date 的理论上限(8.64e15)或 2^53-1:datetime-local 输入
   * 只接受四位年份,而 Date 会为更大的时间戳产生五位年份甚至 Invalid Date。
   * 收紧到该上界后,任意时区下本地年份都落在 9998~9999,
   * normalize -> format -> dueAtToInputValue -> dueInputToDueAt 全程对称,
   * 不会渲染出「截止 null」或在未改动编辑时被静默截断/清空。
   */
  var DUE_AT_MAX = 253370764799999;

  var DUE_AT_ERROR = "dueAt 必须是毫秒时间戳(0 到 " + DUE_AT_MAX + " 的整数)或 null";

  /**
   * 是否为合法的截止时间:非负整数毫秒,且不超过 DUE_AT_MAX。
   * 不接受字符串(含数字字符串)、小数、负数、NaN/Infinity。
   */
  function isValidDueAt(value) {
    return (
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= DUE_AT_MAX
    );
  }

  /**
   * 归一化截止时间:合法值原样返回,其余一律视为「没有截止时间」(null),
   * 避免非法值混入排序、格式化与持久化。
   */
  function normalizeDueAt(value) {
    return isValidDueAt(value) ? value : null;
  }

  /** 把任意输入归一化为合法优先级;非法/缺失一律视为「普通」 */
  function normalizePriority(value) {
    return value === PRIORITIES.LOW ||
      value === PRIORITIES.NORMAL ||
      value === PRIORITIES.HIGH
      ? value
      : DEFAULT_PRIORITY;
  }

  /**
   * 生成新待办的 id。
   * 时间戳基数 + 随机后缀,保证同毫秒内多次创建也不冲突。
   */
  function generateId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  /** 创建一条新待办(不改动传入的 todos,交由 addTodo 处理) */
  function createTodo(text, priority, dueAt) {
    return {
      id: generateId(),
      text: text,
      completed: false,
      priority: normalizePriority(priority),
      dueAt: normalizeDueAt(dueAt),
      createdAt: Date.now()
    };
  }

  /** 追加一条待办,返回新数组(不修改入参);dueAt 可选,缺失/非法视为无截止时间 */
  function addTodo(todos, text, dueAt) {
    var normalized = text == null ? "" : String(text).trim();
    if (!normalized) return todos.slice();
    return todos.concat([createTodo(normalized, undefined, dueAt)]);
  }

  /**
   * 切换某条待办的完成状态。
   * 返回新数组(id 命中时对应项 completed 取反);id 不存在时原样返回。
   */
  function toggleTodo(todos, id) {
    var found = false;
    var next = todos.map(function (t) {
      if (t.id === id) {
        found = true;
        return {
          id: t.id,
          text: t.text,
          completed: !t.completed,
          priority: normalizePriority(t.priority),
          dueAt: normalizeDueAt(t.dueAt),
          createdAt: t.createdAt,
          updatedAt: t.updatedAt
        };
      }
      return t;
    });
    return found ? next : todos;
  }

  /**
   * 修改指定 id 的待办文本,返回新数组(不修改入参)。
   * 文本去除首尾空白后为空,或 id 不存在时,原样返回(同一引用)。
   */
  function editTodo(todos, id, text) {
    var normalized = text == null ? "" : String(text).trim();
    if (!normalized) return todos;

    var found = false;
    var next = todos.map(function (t) {
      if (t.id === id) {
        found = true;
        return {
          id: t.id,
          text: normalized,
          completed: t.completed,
          priority: normalizePriority(t.priority),
          dueAt: normalizeDueAt(t.dueAt),
          createdAt: t.createdAt,
          updatedAt: t.updatedAt
        };
      }
      return t;
    });
    return found ? next : todos;
  }

  /** 删除指定 id 的待办,返回新数组;id 不存在时原样返回 */
  function removeTodo(todos, id) {
    var next = todos.filter(function (t) { return t.id !== id; });
    return next.length === todos.length ? todos : next;
  }

  /**
   * 修改指定 id 的优先级,返回新数组。
   * 优先级非法时归一化为「普通」;id 不存在或优先级未变化时原样返回(同一引用)。
   */
  function setPriority(todos, id, priority) {
    var normalized = normalizePriority(priority);
    var found = false;
    var changed = false;
    var next = todos.map(function (t) {
      if (t.id !== id) return t;
      found = true;
      if (normalizePriority(t.priority) === normalized) return t;
      changed = true;
      return {
        id: t.id,
        text: t.text,
        completed: t.completed,
        priority: normalized,
        dueAt: normalizeDueAt(t.dueAt),
        createdAt: t.createdAt,
        updatedAt: t.updatedAt
      };
    });
    return found && changed ? next : todos;
  }

  /**
   * 修改指定 id 的截止时间,返回新数组。
   * dueAt 为 null/非法值时表示清除截止时间;值与当前一致或 id 不存在时
   * 原样返回(同一引用),便于调用方用引用相等判断「无需写入」。
   */
  function setDueAt(todos, id, dueAt) {
    var normalized = normalizeDueAt(dueAt);
    var found = false;
    var changed = false;
    var next = todos.map(function (t) {
      if (t.id !== id) return t;
      found = true;
      if (normalizeDueAt(t.dueAt) === normalized) return t;
      changed = true;
      return {
        id: t.id,
        text: t.text,
        completed: t.completed,
        priority: normalizePriority(t.priority),
        dueAt: normalized,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt
      };
    });
    return found && changed ? next : todos;
  }

  /**
   * 优先级从高到低,同级按 createdAt 升序(与服务端 SELECT 排序一致)。
   * 返回新数组(稳定排序),不改动入参。
   */
  function compareTodos(a, b) {
    var pa = normalizePriority(a && a.priority);
    var pb = normalizePriority(b && b.priority);
    if (pa !== pb) return pb - pa;
    var ca = a && typeof a.createdAt === "number" ? a.createdAt : 0;
    var cb = b && typeof b.createdAt === "number" ? b.createdAt : 0;
    return ca - cb;
  }

  /**
   * 创建时间从新到旧(最新创建的在最前),createdAt 相同时按 id 升序兜底,
   * 保证首屏、分页、增量同步与保存后重排的结果一致且稳定。
   * 返回新数组(稳定排序),不改动入参。
   */
  function compareTodosByCreated(a, b) {
    var ca = a && typeof a.createdAt === "number" && isFinite(a.createdAt) ? a.createdAt : 0;
    var cb = b && typeof b.createdAt === "number" && isFinite(b.createdAt) ? b.createdAt : 0;
    if (ca !== cb) return cb - ca;
    var ia = a && a.id != null ? a.id : "";
    var ib = b && b.id != null ? b.id : "";
    if (typeof ia === "number" && typeof ib === "number") return ia - ib;
    var sa = String(ia);
    var sb = String(ib);
    if (sa < sb) return -1;
    if (sa > sb) return 1;
    return 0;
  }

  /** 优先级从低到高,同级仍按 createdAt 升序(前端 asc 视图排序) */
  function compareTodosAsc(a, b) {
    var pa = normalizePriority(a && a.priority);
    var pb = normalizePriority(b && b.priority);
    if (pa !== pb) return pa - pb;
    var ca = a && typeof a.createdAt === "number" ? a.createdAt : 0;
    var cb = b && typeof b.createdAt === "number" ? b.createdAt : 0;
    return ca - cb;
  }

  /** 把任意输入归一化为合法排序方向;非法/缺失一律回落到默认的 desc */
  function normalizeSortOrder(order) {
    return order === SORT_ORDERS.ASC ? SORT_ORDERS.ASC : SORT_ORDERS.DESC;
  }

  /** 把任意输入归一化为合法排序维度;非法/缺失一律回落到默认的 priority */
  function normalizeSortMode(mode) {
    if (mode === SORT_MODES.DUE) return SORT_MODES.DUE;
    if (mode === SORT_MODES.CREATED) return SORT_MODES.CREATED;
    return SORT_MODES.PRIORITY;
  }

  /**
   * 截止时间升序:有截止时间的在前(由早到晚),无截止时间的排在最后;
   * 同一截止时间(含都无截止时间)按 createdAt 升序,保证顺序稳定。
   */
  function compareTodosByDue(a, b) {
    var da = normalizeDueAt(a && a.dueAt);
    var db = normalizeDueAt(b && b.dueAt);
    if (da !== db) {
      if (da === null) return 1;
      if (db === null) return -1;
      return da - db;
    }
    var ca = a && typeof a.createdAt === "number" ? a.createdAt : 0;
    var cb = b && typeof b.createdAt === "number" ? b.createdAt : 0;
    return ca - cb;
  }

  /**
   * 是否已过期:未完成、且存在合法截止时间、且截止时间严格早于 now。
   * 截止时间恰好等于 now 不算过期(边界取「已到点」而非「已超时」)。
   * now 缺省/非法时取当前时间。
   */
  function isOverdue(todo, now) {
    if (!todo || todo.completed) return false;
    var dueAt = normalizeDueAt(todo.dueAt);
    if (dueAt === null) return false;
    var current = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
    return dueAt < current;
  }

  function pad2(value) {
    return (value < 10 ? "0" : "") + value;
  }

  /** 把截止时间格式化为本地时间文案(YYYY-MM-DD HH:mm);无截止时间返回 null */
  function formatDueAt(dueAt) {
    var value = normalizeDueAt(dueAt);
    if (value === null) return null;
    var date = new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    var year = date.getFullYear();
    // 防御性检查:合法范围内年份必为四位;无法用 datetime-local 表示时
    // 宁可当作「没有截止时间」,也不要渲染出「截止 null」。
    if (year < 0 || year > 9999) return null;
    return (
      year +
      "-" +
      pad2(date.getMonth() + 1) +
      "-" +
      pad2(date.getDate()) +
      " " +
      pad2(date.getHours()) +
      ":" +
      pad2(date.getMinutes())
    );
  }

  /**
   * 截止时间徽标:渲染文案与无障碍标签的统一来源。
   * 返回 { dueAt, overdue, text, ariaLabel } 或 null(无截止时间)。
   * ariaLabel 同时包含「是否过期」和具体时间,避免读屏只听到「已过期」
   * 而丢失截止时间信息。
   */
  function getDueBadge(todo, now) {
    var dueAt = normalizeDueAt(todo && todo.dueAt);
    if (dueAt === null) return null;
    var text = formatDueAt(dueAt);
    if (text === null) return null;
    var overdue = isOverdue(todo, now);
    return {
      dueAt: dueAt,
      overdue: overdue,
      text: text,
      ariaLabel: overdue ? "已过期,截止 " + text : "截止 " + text
    };
  }

  /**
   * 把 datetime-local 输入值("YYYY-MM-DDTHH:mm",按浏览器本地时区解释)
   * 转换为毫秒时间戳。空字符串/非法值返回 null;不存在的日期(如 2 月 30 日)
   * 也会被拒绝,而不是让 Date 自动进位。
   */
  function dueInputToDueAt(value) {
    if (typeof value !== "string") return null;
    var raw = value.trim();
    if (!raw) return null;
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
    if (!m) return null;
    var year = Number(m[1]);
    var month = Number(m[2]);
    var day = Number(m[3]);
    var hour = Number(m[4]);
    var minute = Number(m[5]);
    var second = m[6] ? Number(m[6]) : 0;
    var date = new Date(year, month - 1, day, hour, minute, second, 0);
    if (
      date.getFullYear() !== year ||
      date.getMonth() !== month - 1 ||
      date.getDate() !== day ||
      date.getHours() !== hour ||
      date.getMinutes() !== minute ||
      date.getSeconds() !== second
    ) {
      return null;
    }
    return normalizeDueAt(date.getTime());
  }

  /**
   * 把毫秒时间戳转为 datetime-local 输入值(本地时间,分钟精度);无截止时间返回 ""。
   * 输入框只有分钟精度,调用方必须以「输入值是否被用户实际修改」判断是否写回,
   * 未改动时保留原始 dueAt(含秒/毫秒),避免静默精度丢失。
   * DUE_AT_MAX 保证年份始终为四位;无法表示时返回 "" 而不是非法输入值。
   */
  function dueAtToInputValue(dueAt) {
    var value = normalizeDueAt(dueAt);
    if (value === null) return "";
    var date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "";
    var year = date.getFullYear();
    if (year < 0 || year > 9999) return "";
    return (
      year +
      "-" +
      pad2(date.getMonth() + 1) +
      "-" +
      pad2(date.getDate()) +
      "T" +
      pad2(date.getHours()) +
      ":" +
      pad2(date.getMinutes())
    );
  }

  /**
   * 按指定方向/维度排序(视图用,返回新数组,不改动入参)。
   *  - mode=due:始终按截止时间升序,null 末尾(忽略 order 方向)
   *  - mode=created:始终按创建时间从新到旧(忽略 order 方向)
   *  - 其余/缺省:沿用原有 priority DESC/ASC 语义,保持向后兼容
   */
  function sortTodos(todos, order, mode) {
    var normalizedMode = normalizeSortMode(mode);
    var compare;
    if (normalizedMode === SORT_MODES.DUE) {
      compare = compareTodosByDue;
    } else if (normalizedMode === SORT_MODES.CREATED) {
      compare = compareTodosByCreated;
    } else {
      compare =
        normalizeSortOrder(order) === SORT_ORDERS.ASC ? compareTodosAsc : compareTodos;
    }
    return (Array.isArray(todos) ? todos.slice() : []).sort(compare);
  }

  /**
   * 统计待办数量,供「还剩 N 项未完成」等实时计数使用。
   * 非数组入参按空列表处理;返回新对象,不修改入参。
   */
  function getStats(todos) {
    var list = Array.isArray(todos) ? todos : [];
    var completed = list.filter(function (t) {
      return !!t && t.completed;
    }).length;
    return {
      total: list.length,
      completed: completed,
      remaining: list.length - completed
    };
  }

  /**
   * 移除所有已完成项,返回新数组(不修改入参)。
   * 非数组入参按空列表处理;没有任何已完成项时原样返回入参,
   * 便于调用方用引用相等判断"无需写入"。
   */
  function clearCompleted(todos) {
    if (!Array.isArray(todos)) return [];
    var next = todos.filter(function (t) {
      return !(t && t.completed);
    });
    return next.length === todos.length ? todos : next;
  }

  /** 按筛选状态过滤 */
  function getVisibleTodos(todos, filter, now) {
    switch (filter) {
      case FILTERS.ACTIVE:
        return todos.filter(function (t) { return !t.completed; });
      case FILTERS.COMPLETED:
        return todos.filter(function (t) { return t.completed; });
      case FILTERS.OVERDUE:
        var current = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
        return todos.filter(function (t) { return isOverdue(t, current); });
      default:
        return todos.slice();
    }
  }

  /** 归一化搜索关键字:null/undefined 视为空串,并去掉首尾空白 */
  function normalizeSearchQuery(value) {
    return value == null ? "" : String(value).trim();
  }

  /**
   * 判断文本是否命中关键字,语义与后端 GET /api/todos?q= 保持一致:
   *  - 英文大小写不敏感
   *  - 子串匹配,不做分词
   *  - % 与 _ 按字面量处理(使用 indexOf 而非正则/SQL LIKE 通配)
   *  - 空关键字命中所有条目(等价于不检索)
   */
  function matchesKeyword(text, keyword) {
    var query = normalizeSearchQuery(keyword);
    if (!query) return true;
    var haystack = (text == null ? "" : String(text)).toLowerCase();
    return haystack.indexOf(query.toLowerCase()) !== -1;
  }

  /**
   * 校验并清洗从存储读到的数据。
   * 非数组、含非法项时丢弃非法项;合法项补齐默认优先级,
   * 保证后续逻辑只面对结构一致的数据(旧数据/旧服务端缺 priority 时按普通处理)。
   */
  function sanitizeItems(items) {
    if (!Array.isArray(items)) return [];
    return items
      .filter(function (item) {
        return item && typeof item === "object" && typeof item.text === "string";
      })
      .map(function (item) {
        return {
          id: item.id,
          text: item.text,
          completed: !!item.completed,
          priority: normalizePriority(item.priority),
          dueAt: normalizeDueAt(item.dueAt),
          createdAt: item.createdAt,
          updatedAt: item.updatedAt
        };
      });
  }

  /**
   * 计算空状态提示文案。
   * 视图(即筛后的可见列表)非空时返回 null(不显示空状态);
   * 否则据数据与筛选返回对应提示,区分"完全无待办"与"筛选无匹配"。
   * 传入 keyword 时按搜索语境措辞(搜索结果为空 / 结果集被筛选收窄)。
   */
  function getEmptyStateText(todos, filter, keyword, now) {
    var query = normalizeSearchQuery(keyword);
    var list = Array.isArray(todos) ? todos : [];

    if (getVisibleTodos(list, filter, now).length > 0) return null;

    if (query) {
      if (list.length === 0) return "没有找到包含「" + query + "」的待办 🔍";
      if (filter === FILTERS.ACTIVE) return "匹配「" + query + "」的待办都已完成 🎉";
      if (filter === FILTERS.COMPLETED) return "匹配「" + query + "」的待办中还没有已完成的";
      if (filter === FILTERS.OVERDUE) return "匹配「" + query + "」的待办中没有逾期未完成的";
      return "没有找到包含「" + query + "」的待办 🔍";
    }

    if (!Array.isArray(todos)) return "暂无待办,添加一条开始吧 ✨";
    if (todos.length === 0) return "暂无待办,添加一条开始吧 ✨";
    if (filter === FILTERS.ACTIVE) return "没有未完成的待办 🎉";
    if (filter === FILTERS.COMPLETED) return "还没有已完成的待办 💪";
    if (filter === FILTERS.OVERDUE) return "待办超过截止时间且未完成时会显示在这里";
    return "暂无符合条件的待办";
  }

  /**
   * 归一化每页条数。
   * 非数字、NaN、小于 1 时回落到 DEFAULT_PAGE_SIZE,避免调用方误传导致一次渲染全部条目。
   */
  function normalizePageSize(limit) {
    var n = Number(limit);
    if (!Number.isFinite(n) || n < 1) return DEFAULT_PAGE_SIZE;
    return Math.max(1, Math.floor(n));
  }

  /**
   * 取可见列表的前 limit 项(返回新数组,不修改入参)。
   * 列表不超过一页时返回完整副本。
   */
  function getVisiblePage(items, limit) {
    var list = Array.isArray(items) ? items : [];
    var size = normalizePageSize(limit);
    return list.length > size ? list.slice(0, size) : list.slice();
  }

  /**
   * 计算分页状态。
   * @param {number} total 当前筛选下的可见总数
   * @param {number} limit 已加载条数上限
   * @returns {{total:number, shown:number, remaining:number, hasMore:boolean, pageSize:number}}
   */
  function getPaginationState(total, limit) {
    var count = Number(total);
    if (!Number.isFinite(count) || count < 0) count = 0;
    count = Math.floor(count);
    var size = normalizePageSize(limit);
    var shown = Math.min(count, size);
    return {
      total: count,
      shown: shown,
      remaining: count - shown,
      hasMore: shown < count,
      pageSize: size
    };
  }

  return {
    FILTERS: FILTERS,
    PRIORITIES: PRIORITIES,
    DEFAULT_PRIORITY: DEFAULT_PRIORITY,
    PRIORITY_LABELS: PRIORITY_LABELS,
    DEFAULT_PAGE_SIZE: DEFAULT_PAGE_SIZE,
    SORT_ORDERS: SORT_ORDERS,
    DEFAULT_SORT_ORDER: DEFAULT_SORT_ORDER,
    SORT_MODES: SORT_MODES,
    DEFAULT_SORT_MODE: DEFAULT_SORT_MODE,
    DUE_AT_MAX: DUE_AT_MAX,
    DUE_AT_ERROR: DUE_AT_ERROR,
    isValidDueAt: isValidDueAt,
    normalizePriority: normalizePriority,
    normalizeDueAt: normalizeDueAt,
    generateId: generateId,
    createTodo: createTodo,
    addTodo: addTodo,
    toggleTodo: toggleTodo,
    editTodo: editTodo,
    removeTodo: removeTodo,
    setPriority: setPriority,
    setDueAt: setDueAt,
    isOverdue: isOverdue,
    formatDueAt: formatDueAt,
    getDueBadge: getDueBadge,
    dueInputToDueAt: dueInputToDueAt,
    dueAtToInputValue: dueAtToInputValue,
    compareTodos: compareTodos,
    compareTodosAsc: compareTodosAsc,
    compareTodosByDue: compareTodosByDue,
    compareTodosByCreated: compareTodosByCreated,
    normalizeSortOrder: normalizeSortOrder,
    normalizeSortMode: normalizeSortMode,
    sortTodos: sortTodos,
    getStats: getStats,
    clearCompleted: clearCompleted,
    getVisibleTodos: getVisibleTodos,
    normalizeSearchQuery: normalizeSearchQuery,
    matchesKeyword: matchesKeyword,
    getVisiblePage: getVisiblePage,
    getPaginationState: getPaginationState,
    sanitizeItems: sanitizeItems,
    getEmptyStateText: getEmptyStateText
  };
});
