(function () {
  "use strict";

  // 核心逻辑(纯函数)独立在 todo-core.js,便于单元测试
  var core = typeof TodoCore !== "undefined" ? TodoCore : require("./todo-core.js");
  var api = typeof TodoApi !== "undefined" ? TodoApi : null;
  var FILTERS = core.FILTERS;

  /** 当前筛选,默认显示全部 */
  var currentFilter = FILTERS.ALL;

  /**
   * 当前排序方向(仅渲染期生效):默认 desc,与服务端 GET /api/todos 的顺序一致。
   * 不持久化,也不回写 todos —— todos 始终按服务端规则维持顺序。
   */
  var currentSortOrder = core.SORT_ORDERS.DESC;

  /**
   * 当前排序维度:created(默认,按创建时间从新到旧,承接 PR #51 的默认视图)/
   * priority(按优先级,配合上方方向按钮)/ due(按截止时间升序)。
   * 同样是视图偏好,不影响 todos 本身或服务端顺序。
   */
  var currentSortMode = core.SORT_MODES.CREATED;

  /** 完成/淡出过渡时长(ms),需与 style.css 中的过渡时长保持一致 */
  var TRANSITION_MS = 350;

  /** 「清除已完成」二次确认超时(ms):超时未再点击则自动恢复为普通按钮 */
  var configuredConfirmMs = typeof window !== "undefined" ? Number(window.TODO_CLEAR_CONFIRM_MS) : NaN;
  var CLEAR_CONFIRM_MS =
    Number.isFinite(configuredConfirmMs) && configuredConfirmMs > 0 ? configuredConfirmMs : 4000;

  /** 清除结果提示的展示时长(ms) */
  var configuredClearStatusMs =
    typeof window !== "undefined" ? Number(window.TODO_CLEAR_STATUS_MS) : NaN;
  var CLEAR_STATUS_MS =
    Number.isFinite(configuredClearStatusMs) && configuredClearStatusMs > 0
      ? configuredClearStatusMs
      : 4000;

  /**
   * 删除撤销提示的窗口(ms):默认 5000,可通过 window.TODO_UNDO_WINDOW_MS 覆盖。
   * 在展示时动态读取,便于测试按用例调整窗口且无需重新加载脚本。
   */
  var DEFAULT_UNDO_WINDOW_MS = 5000;

  function getUndoWindowMs() {
    var configured = typeof window !== "undefined" ? Number(window.TODO_UNDO_WINDOW_MS) : NaN;
    return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_UNDO_WINDOW_MS;
  }

  /**
   * 长列表分页大小:默认每页 20 条,可通过 window.TODO_PAGE_SIZE 覆盖(测试用)。
   * 列表只渲染当前页,DOM 中不会出现全部条目,超长列表滚动更流畅。
   */
  var configuredPageSize = typeof window !== "undefined" ? Number(window.TODO_PAGE_SIZE) : NaN;
  var PAGE_SIZE =
    Number.isFinite(configuredPageSize) && configuredPageSize >= 1
      ? Math.floor(configuredPageSize)
      : core.DEFAULT_PAGE_SIZE;

  /** 当前已加载(已渲染)的可见条目上限;切换筛选或重新登录时重置为一页 */
  var visibleLimit = PAGE_SIZE;

  /**
   * 增量同步轮询间隔(ms)。默认 5s,可通过 window.TODO_POLL_INTERVAL_MS 覆盖
   * (测试用),上限 10s(验收要求 10 秒内同步)。
   */
  var configuredPoll = typeof window !== "undefined" ? Number(window.TODO_POLL_INTERVAL_MS) : NaN;
  var POLL_INTERVAL_MS =
    Number.isFinite(configuredPoll) && configuredPoll > 0
      ? Math.min(configuredPoll, 10000)
      : 5000;

  /**
   * 刷新过期标记与筛选结果的间隔(ms)。默认 30s,可通过 window.TODO_OVERDUE_REFRESH_MS
   * 覆盖(测试用)。页面空闲、数据无变化时轮询不会重绘,由此定时器处理跨过截止时间的条目。
   */
  var configuredOverdueRefresh =
    typeof window !== "undefined" ? Number(window.TODO_OVERDUE_REFRESH_MS) : NaN;
  var OVERDUE_REFRESH_MS =
    Number.isFinite(configuredOverdueRefresh) && configuredOverdueRefresh > 0
      ? configuredOverdueRefresh
      : 30000;

  /**
   * 搜索输入防抖时长(ms):默认 200ms,可通过 window.TODO_SEARCH_DEBOUNCE_MS 覆盖。
   * 每次输入时动态读取:设为 0 时输入即检索(测试用),也可在用例内临时调大,
   * 以便覆盖真实的防抖分支而不必重新加载脚本。
   */
  function readSearchDebounceMs() {
    var configured =
      typeof window !== "undefined" ? Number(window.TODO_SEARCH_DEBOUNCE_MS) : NaN;
    return Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : 200;
  }

  /** 同步提示("已在其他设备更新")的展示时长 */
  var NOTICE_MS = 4000;

  /** 待办数组,每项形如 { id, text, completed, priority, dueAt, createdAt, updatedAt } */
  var todos = [];

  /** 上次成功同步到服务端的快照,用于计算增量 */
  var lastSynced = [];

  /** 增量拉取游标:已见过的最大 updatedAt(服务端毫秒时间戳) */
  var lastSyncAt = 0;

  var pollTimer = null;
  var pollInFlight = false;
  var overdueTimer = null;
  var lastRenderAt = 0;
  var saveInFlight = 0;
  var saveQueue = Promise.resolve();
  var noticeTimer = null;

  /**
   * 搜索状态。
   *  - searchKeyword:当前生效的关键字(空字符串表示未搜索)
   *  - searchResults:服务端返回的搜索结果快照
   *  - searchSeq    :请求序号,用于丢弃过期/已取消的响应
   *  - searchTimer  :输入防抖定时器
   *  - searchError  :最近一次搜索失败的错误(成功或被取消后清空)
   */
  var searchKeyword = "";
  var searchResults = [];
  var searchSeq = 0;
  var searchTimer = null;
  var searchError = null;
  var searchLoading = false;
  var searchComposing = false;

  /** 「清除已完成」的二次确认状态 */
  var clearConfirming = false;
  var clearConfirmCount = 0;
  var clearConfirmTimer = null;
  var clearStatusTimer = null;

  /**
* 删除撤销状态。同时只保留最近一次删除:
   *  - undoId   :可撤销的待办 id(null 表示没有可撤销的删除)
   *  - undoTimer:自动收起提示的定时器
   * 连续删除会复用同一个提示节点,只重置计时器与 undoId,不会堆叠多个提示。
   */
  var undoId = null;
  var undoTimer = null;

  /**
   * 当前编辑态:{ id, value, dueValue, selectionStart, selectionEnd, composing, focusInside }。
   * 保存在模块级而非 DOM 上,以便轮询/保存引起的整表重绘后,
   * 仍能恢复输入框与用户尚未提交的内容。dueValue 为 datetime-local 输入值。
   */
  var editState = null;

  /** 渲染期间标记:避免重建 DOM 时触发的 blur 误提交 */
  var isRendering = false;

  /* ---------- DOM 引用 ---------- */

  var authView = document.getElementById("auth-view");
  var appView = document.getElementById("app-view");
  var currentUser = document.getElementById("current-user");
  var logoutBtn = document.getElementById("logout-btn");
  var authError = document.getElementById("auth-error");
  var authTabs = document.querySelectorAll(".auth-tab");
  var loginForm = document.getElementById("login-form");
  var registerForm = document.getElementById("register-form");

  var form = document.getElementById("todo-form");
  var input = document.getElementById("todo-input");
  var dueInput = document.getElementById("todo-due-input");
  var dueError = document.getElementById("todo-due-error");
  var searchInput = document.getElementById("todo-search");
  var searchClearBtn = document.getElementById("search-clear-btn");
  var searchStatus = document.getElementById("search-status");
  var list = document.getElementById("todo-list");
  var statsCompleted = document.getElementById("stats-completed");
  var statsTotal = document.getElementById("stats-total");
  var emptyState = document.getElementById("empty-state");
  var emptyStateTitle = document.getElementById("empty-state-title");
  var emptyStateHint = document.getElementById("empty-state-text");
  var emptyStateAction = document.getElementById("empty-state-action");
  var pagination = document.getElementById("list-pagination");
  var listStatus = document.getElementById("list-status");
  var loadMoreBtn = document.getElementById("load-more-btn");
  var syncNotice = document.getElementById("sync-notice");
  // 排序按钮同样复用 .filter-btn 样式,但它们在结构上不属于筛选标签:
  // 只保留带 data-filter 的按钮,避免被写入 aria-selected/tabindex/aria-controls,
  // 也避免方向键在筛选标签与排序按钮之间串台。
  var filterButtons = Array.prototype.filter.call(
    document.querySelectorAll(".filter-btn"),
    function (btn) {
      return !!(btn && btn.dataset && typeof btn.dataset.filter === "string");
    }
  );
  var sortButtons = document.querySelectorAll("[data-sort]");
  var todoPanel = document.getElementById("todo-panel");
  var remainingCountNumber = document.getElementById("remaining-count-number");
  var clearCompletedBtn = document.getElementById("clear-completed-btn");
  var clearStatus = document.getElementById("clear-status");
  var undoBar = document.getElementById("undo-toast");
  var undoText = document.getElementById("undo-toast-text");
  var undoBtn = document.getElementById("undo-btn");

  /* ---------- 认证 ---------- */

  function showError(msg) {
    authError.textContent = msg;
    authError.hidden = false;
  }

  function clearError() {
    authError.hidden = true;
    authError.textContent = "";
  }

  /**
   * 新增表单的截止时间错误提示。
   * 只有「非空但无法解析/超出可往返范围」的 datetime-local 值才会走到这里
   * (如 DST 跳过的本地时间、1970 年前或 9999 年后的年份):此时阻断提交,
   * 而不是静默按「无截止时间」创建。
   */
  function showDueError(msg) {
    if (dueError) {
      dueError.textContent = msg;
      dueError.hidden = false;
    }
    if (dueInput) dueInput.setAttribute("aria-invalid", "true");
  }

  function clearDueError() {
    if (dueError) {
      dueError.hidden = true;
      dueError.textContent = "";
    }
    if (dueInput) dueInput.setAttribute("aria-invalid", "false");
  }

  // 修正输入后立即清除错误提示,避免错误状态滞留
  if (dueInput && typeof dueInput.addEventListener === "function") {
    dueInput.addEventListener("input", clearDueError);
  }

  function showAuth() {
    stopPolling();
    stopOverdueRefresh();
    resetClearConfirm(false);
    hideClearStatus();
    // 登出/会话失效后不应保留上一个账号的撤销入口,也要清空搜索状态
    resetUndo();
    // 退出登录后不应在下次进入时恢复上一次的编辑态
    editState = null;
    // 搜索条件属于会话内的临时状态,登出/401 后一律清空
    resetSearchState();
    authView.hidden = false;
    appView.hidden = true;
  }

  function showApp(username) {
    // loadTodos 是异步的:先清空上一账号的数据并立即重绘,
    // 否则登录/注册瞬间主视图会短暂显示上一个账号的待办。
    todos = [];
    lastSynced = [];
    lastSyncAt = 0;
    visibleLimit = PAGE_SIZE;
    authView.hidden = true;
    appView.hidden = false;
    startOverdueRefresh();
    // 每次进入主视图都从未搜索开始
    resetSearchState();
    if (currentUser) currentUser.textContent = username || "";
    // 切换账号后不应沿用上一账号的搜索条件、结果与撤销入口
    resetUndo();
    render();
    return loadTodos().then(function (items) {
      startPolling();
      return items;
    });
  }

  function switchAuthTab(tab) {
    authTabs.forEach(function (btn) {
      var active = btn.dataset.authTab === tab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    loginForm.hidden = tab !== "login";
    registerForm.hidden = tab !== "register";
    clearError();
  }

  /* ---------- 持久化(通过服务端 API) ---------- */

  function cloneItem(t) {
    return {
      id: t.id,
      text: t.text,
      completed: t.completed,
      priority: core.normalizePriority(t.priority),
      dueAt: core.normalizeDueAt(t.dueAt),
      createdAt: t.createdAt,
      updatedAt: t.updatedAt
    };
  }

  function findTodoIndex(id) {
    for (var i = 0; i < todos.length; i++) {
      if (todos[i].id === id) return i;
    }
    return -1;
  }

  function setLastSyncedItem(item) {
    for (var i = 0; i < lastSynced.length; i++) {
      if (lastSynced[i].id === item.id) {
        lastSynced[i] = cloneItem(item);
        return;
      }
    }
    lastSynced.push(cloneItem(item));
  }

  function removeLastSyncedItem(id) {
    lastSynced = lastSynced.filter(function (t) {
      return t.id !== id;
    });
  }

  /** 本地版本是否还有尚未提交到服务端的改动(本地新建也算) */
  function hasUnsyncedChanges(item) {
    for (var i = 0; i < lastSynced.length; i++) {
      if (lastSynced[i].id === item.id) {
        return (
          lastSynced[i].text !== item.text ||
          lastSynced[i].completed !== item.completed ||
          core.normalizePriority(lastSynced[i].priority) !== core.normalizePriority(item.priority) ||
          core.normalizeDueAt(lastSynced[i].dueAt) !== core.normalizeDueAt(item.dueAt)
        );
      }
    }
    return true;
  }

  function trackUpdatedAt(value) {
    if (typeof value === "number" && value > lastSyncAt) lastSyncAt = value;
  }

  function loadTodos() {
    return api.getTodos().then(function (items) {
      // 保留服务端顺序作为基准;展示顺序由 getVisibleTodos 按当前排序偏好计算
      todos = core.sanitizeItems(items);
      lastSynced = todos.map(cloneItem);
      lastSyncAt = 0;
      visibleLimit = PAGE_SIZE;
      todos.forEach(function (t) {
        trackUpdatedAt(t.updatedAt);
      });
      render();
      return todos;
    }).catch(function (err) {
      // 加载失败时回退为空列表,避免整个应用不可用
      console.error("加载待办数据失败:", err);
      todos = [];
      lastSynced = [];
      lastSyncAt = 0;
      visibleLimit = PAGE_SIZE;
      render();
      return [];
    });
  }

  /**
   * 串行保存:计算本地状态与上次已同步快照的差异,逐项调用 CRUD 接口,
   * 并把服务端返回的 updatedAt 合并回本地。串行化避免并发请求互相覆盖,
   * 也让轮询只在没有写入时进行。
   */
  function saveTodos() {
    saveInFlight += 1;
    saveQueue = saveQueue
      .then(doSaveTodos)
      .catch(function (err) {
        console.error("保存待办数据失败:", err);
      })
      .then(function () {
        saveInFlight -= 1;
        // 搜索态下写操作会改变命中集合(新增/改名/完成/删除),
        // 写队列排空后重新检索校准;非搜索态无需额外请求
        if (saveInFlight === 0 && isSearching() && isLoggedIn()) runSearch(searchKeyword, true);
      });
    return saveQueue;
  }

  function doSaveTodos() {
    var prevById = {};
    lastSynced.forEach(function (t) {
      prevById[t.id] = t;
    });
    var currById = {};
    todos.forEach(function (t) {
      currById[t.id] = t;
    });

    var ops = [];
    todos.forEach(function (t) {
      var prev = prevById[t.id];
      var priorityChanged =
        !!prev &&
        core.normalizePriority(prev.priority) !== core.normalizePriority(t.priority);
      var dueChanged =
        !!prev && core.normalizeDueAt(prev.dueAt) !== core.normalizeDueAt(t.dueAt);
      if (!prev) {
        ops.push({ type: "create", id: t.id, sent: cloneItem(t), promise: api.createTodo(t) });
      } else if (prev.text !== t.text || prev.completed !== t.completed || priorityChanged || dueChanged) {
        ops.push({
          type: "update",
          id: t.id,
          sent: cloneItem(t),
          promise: api.updateTodo(t.id, {
            text: t.text,
            completed: t.completed,
            priority: core.normalizePriority(t.priority),
            // 显式提交 dueAt(null 表示清除),否则服务端会保留旧值
            dueAt: core.normalizeDueAt(t.dueAt)
          })
        });
      }
    });
    lastSynced.forEach(function (t) {
      if (!currById[t.id]) {
        ops.push({ type: "delete", id: t.id, sent: null, promise: api.deleteTodo(t.id) });
      }
    });

    if (!ops.length) return Promise.resolve();

    // 服务端是 id 的唯一来源:新建成功后本地 id 可能被替换,需要重绘 DOM 上的 data-id
    var idChanged = false;

    return Promise.all(ops.map(function (op) {
      return op.promise.then(function (res) {
        if (op.type === "delete") {
          removeLastSyncedItem(op.id);
          return;
        }
        var serverItem =
          res && typeof res === "object" && typeof res.id === "string"
            ? {
                id: res.id,
                text: res.text,
                completed: !!res.completed,
                priority: core.normalizePriority(res.priority),
                dueAt: core.normalizeDueAt(res.dueAt),
                createdAt: res.createdAt,
                updatedAt: res.updatedAt
              }
            : cloneItem(op.sent);
        trackUpdatedAt(serverItem.updatedAt);

        var idx = findTodoIndex(op.id);
        if (idx >= 0) {
          // 新建时服务端会生成正式 id,替换掉本地临时 id
          if (todos[idx].id !== serverItem.id) {
            todos[idx].id = serverItem.id;
            idChanged = true;
          }
          todos[idx].updatedAt = serverItem.updatedAt;
          todos[idx].createdAt = serverItem.createdAt;
          todos[idx].priority = serverItem.priority;
          todos[idx].dueAt = serverItem.dueAt;
        }
        // 快照记录"服务端已确认的版本",这样请求期间的新本地改动下次仍会被提交
        setLastSyncedItem(serverItem);
      });
    })).then(function () {
      // createdAt 由服务端时钟生成,可能与本机时钟不同;并发新建时服务端处理
      // 顺序也可能与本地不同。这里按当前排序偏好重排一次,避免刷新前后顺序跳变。
      var sorted = core.sortTodos(todos, currentSortOrder, currentSortMode);
      var orderChanged = sorted.some(function (t, i) {
        return t.id !== todos[i].id;
      });
      if (orderChanged) todos = sorted;
      if (idChanged || orderChanged) {
        // 用户正在行内编辑时不重绘,避免销毁输入框;下次渲染会使用新顺序。
        if (!list.querySelector(".todo-item.is-editing")) render();
      }
    });
  }

  /* ---------- 多端增量同步(轮询,页面隐藏时暂停) ---------- */

  function isLoggedIn() {
    return !!api && api.hasSession() && !appView.hidden;
  }

  function startPolling() {
    // 搜索使用全量检索,期间不得发起 since 增量请求(q 与 since 互斥)
    if (isSearching()) return;
    stopPolling();
    pollTimer = window.setInterval(pollTodos, POLL_INTERVAL_MS);
    // Node 测试环境下避免定时器阻止进程退出
    if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();
  }

  function stopPolling() {
    if (pollTimer != null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  /* ---------- 过期状态定时刷新 ---------- */

  /** 刷新当前视图的过期状态,不发请求。 */
  function refreshOverdueView() {
    if (!list || !list.children) return;
    var now = Date.now();
    if (currentFilter === FILTERS.OVERDUE) {
      // 只有截止时间改变筛选结果时才重绘,避免定时刷新打断焦点或编辑。
      var changed = getActiveTodos().some(function (todo) {
        return core.isOverdue(todo, now) !== core.isOverdue(todo, lastRenderAt);
      });
      if (changed) render(now);
      return;
    }
    for (var i = 0; i < list.children.length; i++) {
      var li = list.children[i];
      if (!li || !li.dataset || !li.dataset.id) continue;
      var idx = findTodoIndex(li.dataset.id);
      if (idx < 0) continue;
      applyOverdueState(li, todos[idx], now);
    }
  }

  function startOverdueRefresh() {
    stopOverdueRefresh();
    if (!(OVERDUE_REFRESH_MS > 0)) return;
    overdueTimer = window.setInterval(refreshOverdueView, OVERDUE_REFRESH_MS);
    // Node 测试环境下避免定时器阻止进程退出
    if (overdueTimer && typeof overdueTimer.unref === "function") overdueTimer.unref();
  }

  function stopOverdueRefresh() {
    if (overdueTimer != null) {
      window.clearInterval(overdueTimer);
      overdueTimer = null;
    }
  }

  function pollTodos() {
    // 搜索态早退:保证 q 与 since 永不同时出现
    if (isSearching()) return;
    if (!api || document.hidden || pollInFlight || saveInFlight > 0 || !isLoggedIn()) return;
    pollInFlight = true;
    api.getTodos(lastSyncAt)
      .then(function (changes) {
        // 请求期间可能已登出/切到登录页,避免把数据写回已关闭的视图
        if (!isLoggedIn()) return;
        // 请求期间可能已进入搜索态:丢弃在途的增量响应,避免污染检索结果集
        if (isSearching()) return;
        applyRemoteChanges(changes);
      })
      .catch(function (err) {
        console.error("增量同步失败:", err);
      })
      .then(function () {
        pollInFlight = false;
      });
  }

  /**
   * 合并增量变更,last-write-wins:
   *  - 服务端 updatedAt 较新:采用服务端版本,并提示"已在其他设备更新"
   *  - 本地 updatedAt 较新:保留本地版本并重新提交
   *  - 删除墓碑:服务端删除时间不早于本地版本时从本地移除
   */
  function applyRemoteChanges(changes) {
    if (!Array.isArray(changes)) return;

    // 用户已把当前列表全部展开(可能不止一页)时,远端新增后继续展开,避免无谓翻页
    var wasShowingAll = visibleLimit >= getVisibleTodos().length;
    var changed = false;
    var conflict = false;
    var needPush = false;

    changes.forEach(function (remote) {
      if (!remote || typeof remote !== "object" || typeof remote.id !== "string") return;

      var remoteUpdatedAt = typeof remote.updatedAt === "number" ? remote.updatedAt : 0;
      trackUpdatedAt(remoteUpdatedAt);

      var idx = findTodoIndex(remote.id);
      var local = idx >= 0 ? todos[idx] : null;

      if (remote.deleted) {
        if (!local) {
          removeLastSyncedItem(remote.id);
          return;
        }
        // 本地版本比墓碑更新(例如刚撤销删除):忽略这条过期墓碑。
        // 不能走到下面的 removeLastSyncedItem/needPush:否则会把已恢复的
        // 条目当成「本地新建」重新提交,产生重复条目。
        if ((local.updatedAt || 0) > remoteUpdatedAt) return;
        // 本地有未提交改动时先提交,避免轮询打断正在进行的操作
        if (hasUnsyncedChanges(local)) {
          needPush = true;
          return;
        }
        removeLastSyncedItem(remote.id);
        if (remoteUpdatedAt >= (local.updatedAt || 0)) {
          todos.splice(idx, 1);
          changed = true;
          conflict = true;
        } else {
          needPush = true;
        }
        return;
      }

      var remoteItem = {
        id: remote.id,
        text: typeof remote.text === "string" ? remote.text : "",
        completed: !!remote.completed,
        priority: core.normalizePriority(remote.priority),
        dueAt: core.normalizeDueAt(remote.dueAt),
        createdAt: remote.createdAt,
        updatedAt: remoteUpdatedAt
      };

      if (!local) {
        todos.push(remoteItem);
        setLastSyncedItem(remoteItem);
        changed = true;
        return;
      }

      var localUpdatedAt = typeof local.updatedAt === "number" ? local.updatedAt : 0;
      if (hasUnsyncedChanges(local)) {
        // 本地改动尚未提交:保留本地版本,稍后提交(本地视角下为更新的写入)
        needPush = true;
      } else if (remoteUpdatedAt > localUpdatedAt) {
        if (
          local.text !== remoteItem.text ||
          local.completed !== remoteItem.completed ||
          core.normalizePriority(local.priority) !== remoteItem.priority ||
          core.normalizeDueAt(local.dueAt) !== remoteItem.dueAt
        ) {
          conflict = true;
        }
        todos[idx] = remoteItem;
        setLastSyncedItem(remoteItem);
        changed = true;
      } else if (remoteUpdatedAt === localUpdatedAt) {
        setLastSyncedItem(remoteItem);
      } else {
        needPush = true;
      }
    });

    if (changed) {
      // 远端新增/修改后按当前排序偏好重排,保证首屏、分页与同步口径一致。
      todos = core.sortTodos(todos, currentSortOrder, currentSortMode);
      // 仅当用户主动加载过不止一页时,才跟随远端新增继续展开;
      // 否则保持一页上限,避免一次同步把大量条目全部塞进 DOM。
      if (wasShowingAll && visibleLimit > PAGE_SIZE) {
        visibleLimit = Math.max(visibleLimit, getVisibleTodos().length);
      }
      render();
    }
    if (conflict) showSyncNotice();
    if (needPush) saveTodos();
  }

  function showSyncNotice() {
    if (!syncNotice) return;
    syncNotice.textContent = "已在其他设备更新";
    syncNotice.hidden = false;
    if (noticeTimer) window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(function () {
      syncNotice.hidden = true;
      noticeTimer = null;
    }, NOTICE_MS);
    if (noticeTimer && typeof noticeTimer.unref === "function") noticeTimer.unref();
  }

  // 页面隐藏时暂停轮询与过期刷新定时器(后台标签页会被节流,继续跑没有收益);
  // 恢复可见时立即刷新过期状态、拉取一次并恢复两个定时器。
  if (typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        stopPolling();
        stopOverdueRefresh();
      } else if (isLoggedIn()) {
        // 页面隐藏期间可能已跨过截止时间:恢复可见时立即刷新
        refreshOverdueView();
        startOverdueRefresh();
        if (!isSearching()) {
          startPolling();
          pollTodos();
        }
      }
    });
  }

  /* ---------- 关键字搜索 ---------- */

  function isSearching() {
    return searchKeyword !== "";
  }

  function clearSearchTimer() {
    if (searchTimer != null) {
      window.clearTimeout(searchTimer);
      searchTimer = null;
    }
  }

  /** 清空搜索状态(不含请求):切换账号、登出、会话失效时调用 */
  function resetSearchState() {
    clearSearchTimer();
    searchSeq += 1; // 丢弃在途搜索结果
    searchKeyword = "";
    searchResults = [];
    searchError = null;
    searchLoading = false;
    searchComposing = false;
    if (searchInput) searchInput.value = "";
    syncSearchClearButton();
    renderSearchStatus();
  }

  /** 清除按钮:输入框有内容或正处于搜索态时可见 */
  function syncSearchClearButton() {
    if (!searchClearBtn) return;
    var typed =
      searchInput && typeof searchInput.value === "string"
        ? core.normalizeSearchQuery(searchInput.value)
        : "";
    searchClearBtn.hidden = !(typed || isSearching());
  }

  /** 更新搜索状态区(aria-live),并同步清除按钮 */
  function renderSearchStatus() {
    syncSearchClearButton();
    if (!searchStatus) return;
    if (!isSearching()) {
      searchStatus.textContent = "";
      return;
    }
    var label = core.normalizeSearchQuery(searchKeyword);
    if (searchError) {
      searchStatus.textContent = "搜索失败:" + ((searchError && searchError.message) || "请求失败");
    } else if (searchLoading) {
      searchStatus.textContent = "正在搜索「" + label + "」…";
    } else {
      searchStatus.textContent =
        "找到 " + projectSearchResults().length + " 项匹配「" + label + "」的待办";
    }
  }

  /**
   * 搜索结果投影为可渲染的待办数组:
   *  - 规范列表(todos)中存在同 id 条目时以本地版本为准(可能含尚未提交的改动)
   *  - 本地已删除(lastSynced 有、todos 无)的条目不再显示,等待写后校准移除
   *  - 仅存在于搜索结果(如另一端新增、轮询已暂停)的条目直接采用
   *
   * 这里只做「结果集 → 可渲染条目」的投影,不排序:排序口径统一由
   * getVisibleTodos 按 currentSortOrder 施加,避免与排序功能各自为政。
   */
  function projectSearchResults() {
    var localById = {};
    todos.forEach(function (t) {
      localById[t.id] = t;
    });
    var syncedById = {};
    lastSynced.forEach(function (t) {
      syncedById[t.id] = t;
    });

    var projected = [];
    searchResults.forEach(function (remote) {
      var local = localById[remote.id];
      if (local) {
        projected.push(local);
      } else if (!syncedById[remote.id]) {
        projected.push(remote);
      }
    });
    return projected;
  }

  /**
   * 执行关键字检索。
   * keepPage 为 true 时保留已加载深度(写操作后校准结果集用)。
   * 搜索期间必须暂停 since 增量轮询:q 与 since 同时出现会被服务端拒绝(400)。
   */
  function runSearch(keyword, keepPage) {
    var next = core.normalizeSearchQuery(keyword);
    if (!next) return exitSearch();

    var keywordChanged = next !== searchKeyword;
    searchKeyword = next;
    searchError = null;
    if (keywordChanged) searchResults = [];
    if (!keepPage) visibleLimit = PAGE_SIZE;
    resetClearConfirm(false);
    stopPolling();

    var seq = ++searchSeq;
    searchLoading = true;
    // 先按当前状态渲染(切换关键字时立即隐藏上一关键字的结果)
    render();

    return api.searchTodos(next).then(function (items) {
      // 期间已退出搜索/换了关键字/登出:丢弃过期响应
      if (seq !== searchSeq || !isLoggedIn()) return;
      searchResults = core.sanitizeItems(items);
      searchError = null;
      searchLoading = false;
      render();
    }).catch(function (err) {
      if (seq !== searchSeq) return;
      console.error("搜索待办失败:", err);
      searchResults = [];
      searchError = err || new Error("请求失败");
      searchLoading = false;
      render();
    });
  }

  /**
   * 退出搜索:丢弃在途响应,立即回退到普通列表,
   * 再拉取不带 q/since 的全量列表并恢复 since 轮询。
   */
  function exitSearch() {
    clearSearchTimer();
    searchSeq += 1; // 使在途搜索响应失效

    var wasSearching = isSearching();
    if (searchInput && searchInput.value != null && String(searchInput.value).trim() === "") {
      // 纯空白输入不留残留字符
      searchInput.value = "";
    }
    if (!wasSearching) {
      searchError = null;
      searchLoading = false;
      syncSearchClearButton();
      renderSearchStatus();
      return Promise.resolve();
    }

    searchKeyword = "";
    searchResults = [];
    searchError = null;
    searchLoading = false;
    visibleLimit = PAGE_SIZE;
    render();

    if (!isLoggedIn()) return Promise.resolve();
    return loadTodos().then(function () {
      // 全量刷新完成后再恢复增量轮询,期间不会出现 q 与 since 混用
      if (!isSearching()) startPolling();
    });
  }

  /** 输入事件:防抖检索;纯空白/清空即退出搜索并恢复普通列表 */
  function onSearchInput() {
    if (!searchInput) return;
    if (searchComposing) return;
    var raw = searchInput.value == null ? "" : String(searchInput.value);
    var keyword = core.normalizeSearchQuery(raw);
    clearSearchTimer();
    syncSearchClearButton();

    if (!keyword) {
      if (raw) searchInput.value = "";
      exitSearch();
      return;
    }

    var debounceMs = readSearchDebounceMs();
    if (debounceMs <= 0) {
      runSearch(keyword);
      return;
    }
    searchTimer = window.setTimeout(function () {
      searchTimer = null;
      runSearch(keyword);
    }, debounceMs);
    if (searchTimer && typeof searchTimer.unref === "function") searchTimer.unref();
  }

  /** Enter 立即检索;Escape 清空并退出搜索 */
  function onSearchKeydown(e) {
    if (!e) return;
    if (e.key === "Enter") {
      if (searchComposing || e.isComposing || e.keyCode === 229) return;
      if (typeof e.preventDefault === "function") e.preventDefault();
      clearSearchTimer();
      var keyword = searchInput && searchInput.value != null
        ? core.normalizeSearchQuery(searchInput.value)
        : "";
      if (keyword) runSearch(keyword);
      else exitSearch();
    } else if (e.key === "Escape") {
      if (typeof e.preventDefault === "function") e.preventDefault();
      clearSearchTimer();
      if (searchInput) searchInput.value = "";
      exitSearch();
    }
  }

  /* ---------- 渲染 ---------- */

  /** 当前渲染的数据源:搜索态为关键字命中集,否则为规范列表 */
  function getActiveTodos() {
    return isSearching() ? projectSearchResults() : todos;
  }

  /**
   * 当前视图的条目:先筛选,再按当前方向排序(返回新数组)。
   * 排序只作用于渲染副本,todos 本身仍维持服务端顺序;
   * 放在这里是为了让分页切片(getVisiblePage)与「加载更多」看到同一顺序。
   * 搜索态同样走这里,保证搜索结果与普通列表共用同一套排序口径。
   */
  function getVisibleTodos(now) {
    return core.sortTodos(
      core.getVisibleTodos(getActiveTodos(), currentFilter, now),
      currentSortOrder,
      currentSortMode
    );
  }

  function render(now) {
    if (now == null) now = Date.now();
    lastRenderAt = now;
    var visible = getVisibleTodos(now);
    // 只渲染当前已加载的一页,剩余条目由「加载更多」按需追加
    var page = core.getVisiblePage(visible, visibleLimit);

    // 整表重绘会移除正在编辑的输入框;先标记渲染中,避免 blur 处理器误提交,
    // 重绘完成后再按 editState 恢复编辑框与未提交输入。
    isRendering = true;
    try {
      list.innerHTML = "";
      page.forEach(function (todo) {
        list.appendChild(createTodoItem(todo, now));
      });
    } finally {
      isRendering = false;
    }

    renderSummary();
    renderClearCompletedButton();
    renderSearchStatus();
    updateEmptyState(visible.length, now);
    renderPagination(visible.length);
    restoreEditMode(page);
  }

  function createTodoItem(todo, now) {
    var li = document.createElement("li");
    var badge = core.getDueBadge(todo, now);
    var overdue = !!badge && badge.overdue;
    li.className =
      "todo-item" +
      (todo.completed ? " is-completed" : "") +
      (overdue ? " is-overdue" : "");
    li.dataset.id = todo.id;

    var checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "todo-checkbox";
    checkbox.checked = todo.completed;
    checkbox.setAttribute("aria-label", todo.completed ? "标记为未完成" : "标记为已完成");

    var text = document.createElement("span");
    text.className = "todo-text";
    text.textContent = todo.text;

    var del = document.createElement("button");
    del.type = "button";
    del.className = "todo-delete-btn";
    del.textContent = "删除";
    del.setAttribute("aria-label", "删除:「" + todo.text + "」");

    // 优先级入口:高 / 普通 / 低。DOM 顺序放在删除按钮之后,
    // 通过 CSS order 在视觉上排到删除按钮之前(见 style.css)。
    var priority = document.createElement("select");
    priority.className = "todo-priority";
    priority.setAttribute("aria-label", "优先级:「" + todo.text + "」");
    priority.title = "设置优先级";
    var currentPriority = core.normalizePriority(todo.priority);
    [
      core.PRIORITIES.HIGH,
      core.PRIORITIES.NORMAL,
      core.PRIORITIES.LOW
    ].forEach(function (value) {
      var option = document.createElement("option");
      option.value = String(value);
      option.textContent = core.PRIORITY_LABELS[value];
      if (value === currentPriority) option.selected = true;
      priority.appendChild(option);
    });
    priority.value = String(currentPriority);

    li.appendChild(checkbox);
    li.appendChild(text);
    li.appendChild(del);
    li.appendChild(priority);

    // 截止时间文案:仅在有可表示的截止时间时展示,避免非法/超范围值
    // 被渲染成「截止 null」。DOM 顺序追加在末尾,视觉位置由 CSS order 控制。
    if (badge) {
      var due = document.createElement("span");
      due.className = "todo-due";
      due.textContent = "截止 " + badge.text;
      due.setAttribute("aria-label", badge.ariaLabel);
      li.appendChild(due);
    }
    return li;
  }

  /**
   * 就地同步某条待办的过期视觉状态(不重建 DOM):
   *  - is-overdue 类
   *  - 截止时间徽标的 aria-label(过期时同时播报「已过期」和具体时间)
   * 供切换完成态、定时刷新与页面重新可见时复用。
   * 文案与 aria-label 统一取自 core.getDueBadge,避免与核心层模板重复维护。
   */
  function applyOverdueState(li, todo, now) {
    if (!li || !todo) return false;
    var badge = core.getDueBadge(todo, now);
    var overdue = !!badge && badge.overdue;
    li.classList.toggle("is-overdue", overdue);
    var due = li.querySelector ? li.querySelector(".todo-due") : null;
    if (due && badge) due.setAttribute("aria-label", badge.ariaLabel);
    return overdue;
  }

  /**
   * 仅当当前视图存在已完成项时,才显示并启用"清除已完成"。
   * 搜索态只统计命中集,清除操作同样只作用于命中项(见 onClearCompletedClick)。
   */
  function renderClearCompletedButton() {
    if (!clearCompletedBtn) return;
    var hasCompleted = getActiveTodos().some(function (t) { return t.completed; });
    clearCompletedBtn.hidden = !hasCompleted;
    clearCompletedBtn.disabled = !hasCompleted;
  }

  function renderSummary() {
    // 搜索态统计按结果集口径展示,与列表内容保持一致
    var stats = core.getStats(getActiveTodos());
    statsCompleted.textContent = stats.completed;
    statsTotal.textContent = stats.total;
    if (remainingCountNumber) remainingCountNumber.textContent = stats.remaining;
    updateClearButton(stats.completed);
  }

  /** 同步「清除已完成」按钮的可用状态、二次确认文案与无障碍属性 */
  function updateClearButton(completedCount) {
    if (!clearCompletedBtn) return;
    var count =
      typeof completedCount === "number"
        ? completedCount
        : core.getStats(getActiveTodos()).completed;

    // 没有可清除项,或确认期间数据发生变化(新增/勾选/同步)时,取消确认态避免误删
    if (count <= 0 || (clearConfirming && count !== clearConfirmCount)) {
      resetClearConfirm(false);
    }

    var confirming = clearConfirming && count > 0;
    clearCompletedBtn.disabled = count <= 0;
    clearCompletedBtn.textContent = confirming ? "确认清除 " + count + " 项?" : "清除已完成";
    clearCompletedBtn.classList.toggle("is-confirming", confirming);
    clearCompletedBtn.setAttribute(
      "aria-label",
      confirming
        ? "确认清除 " + count + " 项已完成待办,再次点击生效"
        : "清除已完成待办" + (count > 0 ? ",共 " + count + " 项" : ",当前没有已完成项")
    );
  }

  function resetClearConfirm(update) {
    clearConfirming = false;
    clearConfirmCount = 0;
    if (clearConfirmTimer != null) {
      window.clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
    if (update) updateClearButton();
  }

  function hideClearStatus() {
    if (clearStatusTimer != null) {
      window.clearTimeout(clearStatusTimer);
      clearStatusTimer = null;
    }
    if (clearStatus) clearStatus.hidden = true;
  }

  function showClearStatus(message) {
    if (!clearStatus) return;
    clearStatus.textContent = message;
    clearStatus.hidden = false;
    if (clearStatusTimer != null) window.clearTimeout(clearStatusTimer);
    clearStatusTimer = window.setTimeout(function () {
      clearStatusTimer = null;
      clearStatus.hidden = true;
    }, CLEAR_STATUS_MS);
    if (clearStatusTimer && typeof clearStatusTimer.unref === "function") {
      clearStatusTimer.unref();
    }
  }

  /* ---------- 删除撤销 ---------- */

  /** 收起撤销提示并清空可撤销的 id(定时器、登出、切换账号时调用) */
  function resetUndo() {
    if (undoTimer != null) {
      window.clearTimeout(undoTimer);
      undoTimer = null;
    }
    undoId = null;
    if (undoBar) undoBar.hidden = true;
  }

  /**
   * 显示单例撤销提示。连续删除时复用同一节点:
   * 只把 undoId 换成最新删除的条目并重置计时器,不会堆叠多个提示。
   */
  function showUndoToast(id) {
    undoId = id;
    // 文案固定为「已删除 · 撤销」:正文与分隔符在 span 上,按钮保持可点击
    if (undoText) undoText.textContent = "已删除 ·";
    if (undoBar) undoBar.hidden = false;
    if (undoTimer != null) window.clearTimeout(undoTimer);
    undoTimer = window.setTimeout(function () {
      undoTimer = null;
      // 窗口到期:提示消失,且此后点击不再发起恢复请求
      undoId = null;
      if (undoBar) undoBar.hidden = true;
    }, getUndoWindowMs());
    if (undoTimer && typeof undoTimer.unref === "function") undoTimer.unref();
  }

  /**
   * 把服务端返回的已恢复条目并回本地列表。
   * 同时写入 lastSynced 并推进 lastSyncAt,这样:
   *  - 下一次增量轮询不会把它当成本地新建重复提交
   *  - 在途轮询带回删除时的旧墓碑时,applyRemoteChanges 的
   *    「本地更新则忽略」规则会挡掉它
   */
  function mergeRestoredItem(serverItem) {
    if (!serverItem || typeof serverItem.id !== "string") return;
    var item = {
      id: serverItem.id,
      text: typeof serverItem.text === "string" ? serverItem.text : "",
      completed: !!serverItem.completed,
      priority: core.normalizePriority(serverItem.priority),
      // 恢复时同样要带回截止时间:否则本地条目缺少 dueAt,
      // 后续任何更新(完成/改名)都会把它当成「已清除」而向服务端提交 dueAt:null
      dueAt: core.normalizeDueAt(serverItem.dueAt),
      createdAt: serverItem.createdAt,
      updatedAt: serverItem.updatedAt
    };
    trackUpdatedAt(item.updatedAt);
    // setLastSyncedItem 内部走 cloneItem,会一并保留 dueAt,
    // 保证下一次 doSaveTodos 的差异计算不会把 dueAt 误判为变更
    setLastSyncedItem(item);

    var idx = findTodoIndex(item.id);
    if (idx >= 0) todos[idx] = item;
    else todos.push(item);
    todos = core.sortTodos(todos, currentSortOrder, currentSortMode);

    // 搜索态下数据源是搜索结果快照:同步投影,保证撤销后立即可见,
    // 随后 write 后的重新检索会再做一次权威校准。
    if (isSearching()) {
      var searchIdx = -1;
      for (var i = 0; i < searchResults.length; i++) {
        if (searchResults[i].id === item.id) {
          searchIdx = i;
          break;
        }
      }
      if (searchIdx >= 0) searchResults[searchIdx] = item;
      else searchResults.push(item);
    }

    // 保持当前筛选与已加载页;仅当条目落在已加载范围之外时补足到能看见它
    ensureTodoVisible(item.id);
    render();
  }

  /**
   * 撤销最近一次删除。
   *
   * 恢复请求必须排在本次 DELETE 之后(否则会先拿到 404 NOT_DELETED,或更糟:
   * DELETE 落地后把刚恢复的条目再次删除),因此复用同一个串行 saveQueue;
   * 期间占用 saveInFlight,让 5 秒增量轮询暂停,避免互相覆盖。
   */
  function undoDelete() {
    if (!api || undoId == null) return Promise.resolve();
    var id = undoId;
    // 先收起提示:一次删除只允许撤销一次,重复点击不会重复发请求
    resetUndo();

    saveInFlight += 1;
    saveQueue = saveQueue
      .then(function () {
        return api.restoreTodo(id);
      })
      .then(function (serverItem) {
        if (!isLoggedIn()) return;
        mergeRestoredItem(serverItem);
      })
      .catch(function (err) {
        console.error("撤销删除失败:", err);
        // 恢复失败(条目已被永久清理/配额已满等):以服务端为准重新加载
        if (isLoggedIn()) loadTodos();
      })
      .then(function () {
        saveInFlight -= 1;
        if (isSearching()) runSearch(searchKeyword, true);
      });
    return saveQueue;
  }

  function updateEmptyState(visibleCount, now) {
    if (visibleCount > 0) {
      emptyState.hidden = true;
      return;
    }

    emptyState.hidden = false;

    // 搜索无匹配:复用现有空状态结构,展示搜索专用文案
    if (isSearching()) {
      var matches = projectSearchResults().length;
      if (emptyStateTitle) emptyStateTitle.textContent = "没有匹配的待办";
      if (emptyStateHint) {
        if (searchError) {
          emptyStateHint.textContent = "搜索失败,请稍后重试";
        } else if (matches > 0) {
          emptyStateHint.textContent =
            "有 " + matches + " 项匹配「" + searchKeyword + "」,换个筛选看看";
        } else {
          emptyStateHint.textContent =
            "没有与「" + searchKeyword + "」匹配的待办,换个关键字试试";
        }
      }
      // 搜索态不引导新增:添加的待办未必命中当前关键字
      if (emptyStateAction) emptyStateAction.hidden = true;
      return;
    }

    if (emptyStateTitle) emptyStateTitle.textContent = getEmptyStateTitle();
    if (emptyStateHint) {
      if (todos.length === 0) {
        emptyStateHint.textContent = "点击上方输入框,添加你的第一条待办吧 ✨";
      } else {
        emptyStateHint.textContent = core.getEmptyStateText(todos, currentFilter, null, now) || "";
      }
    }
    // 列表非空但没有可见条目(筛选无匹配)时,不提供「添加第一个待办」入口
    if (emptyStateAction) {
      emptyStateAction.hidden = todos.length !== 0;
    }
  }

  function getEmptyStateTitle() {
    if (isSearching()) return "没有匹配的待办";
    if (todos.length === 0) return "还没有待办事项";
    if (currentFilter === FILTERS.ACTIVE) return "全部完成啦";
    if (currentFilter === FILTERS.COMPLETED) return "还没有已完成的事项";
    if (currentFilter === FILTERS.OVERDUE) return "没有逾期未完成的事项";
    return "暂无待办";
  }

  /** 分页状态条:总数超过一页时展示,并区分"还有更多"与"已全部加载" */
  function renderPagination(total) {
    if (!pagination) return;
    if (total <= PAGE_SIZE) {
      pagination.hidden = true;
      return;
    }

    var state = core.getPaginationState(total, visibleLimit);
    pagination.hidden = false;
    if (listStatus) {
      listStatus.textContent = state.hasMore
        ? "已显示 " + state.shown + " / " + state.total + " 项"
        : "已全部加载,共 " + state.total + " 项";
    }
    if (!loadMoreBtn) return;
    loadMoreBtn.hidden = !state.hasMore;
    loadMoreBtn.textContent = "加载更多(还剩 " + state.remaining + " 项)";
    loadMoreBtn.setAttribute(
      "aria-label",
      "加载更多待办,当前已显示 " + state.shown + " 项,共 " + state.total + " 项"
    );
  }

  /**
   * 加载下一页。focusFirstNew 为 true 时(用户点击按钮),把焦点移到新出现的
   * 第一条待办上,避免按钮消失后键盘焦点丢失;无限滚动触发时不抢焦点。
   */
  function loadMore(focusFirstNew) {
    var visible = getVisibleTodos();
    var state = core.getPaginationState(visible.length, visibleLimit);
    if (!state.hasMore) return;

    var prevShown = state.shown;
    visibleLimit = prevShown + PAGE_SIZE;
    render();

    if (!focusFirstNew) return;
    var firstNew = list.children[prevShown];
    if (!firstNew || typeof firstNew.querySelector !== "function") return;
    var checkbox = firstNew.querySelector(".todo-checkbox");
    if (checkbox && typeof checkbox.focus === "function") checkbox.focus();
  }

  /** 新添加的待办若落在当前页之外,自动扩展到对应页,保证用户能立刻看到 */
  function ensureTodoVisible(id) {
    var visible = getVisibleTodos();
    for (var i = 0; i < visible.length; i++) {
      if (visible[i].id !== id) continue;
      if (i >= visibleLimit) {
        visibleLimit = Math.ceil((i + 1) / PAGE_SIZE) * PAGE_SIZE;
      }
      return;
    }
  }

  /** 滚动到列表底部附近时自动加载下一页(IntersectionObserver 不可用时退回按钮) */
  function setupInfiniteScroll() {
    if (!loadMoreBtn || typeof window.IntersectionObserver !== "function") return;
    try {
      var observer = new window.IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting) {
            loadMore(false);
            return;
          }
        }
      }, { rootMargin: "160px 0px" });
      observer.observe(loadMoreBtn);
    } catch (err) {
      // 观察器初始化失败时,用户仍可通过「加载更多」按钮分页
      console.error("初始化无限滚动失败:", err);
    }
  }

  /* ---------- 交互 ---------- */

  function addTodo(text, dueAt) {
    var next = core.addTodo(todos, text, dueAt);
    // 空文本/纯空白时不新增,与表单校验保持一致的幂等语义
    if (next.length === todos.length) {
      input.focus();
      return;
    }
    var added = next[next.length - 1];
    // 先记下 id 再按当前排序偏好重排,便于展开到该条目所在的可见页
    todos = core.sortTodos(next, currentSortOrder, currentSortMode);
    ensureTodoVisible(added.id);
    saveTodos();
    render();
  }

  /** 修改优先级:本地按当前排序偏好重排,再提交(提交会刷新 updatedAt) */
  function changePriority(id, priority) {
    var next = core.setPriority(todos, id, priority);
    if (next === todos) return; // id 不存在或优先级未变化
    todos = core.sortTodos(next, currentSortOrder, currentSortMode);
    saveTodos();
    render();
  }

  function toggleTodo(id) {
    var next = core.toggleTodo(todos, id);
    if (next === todos) return; // id 不存在,无变化
    todos = next;
    saveTodos();
    renderSummary();
    renderClearCompletedButton();

    // 原地切换该条的完成状态,让 CSS 的划线 + 淡出过渡动画生效(而非整表重绘)
    var li = list.querySelector('[data-id="' + id + '"]');
    if (!li) return;

    var toggled = null;
    for (var i = 0; i < todos.length; i++) {
      if (todos[i].id === id) {
        toggled = todos[i];
        break;
      }
    }
    if (!toggled) return;

    li.classList.toggle("is-completed", toggled.completed);
    // 完成态变化会影响「是否过期」的视觉标记与 aria-label,同步更新
    applyOverdueState(li, toggled, Date.now());
    var checkbox = li.querySelector(".todo-checkbox");
    if (checkbox) {
      checkbox.checked = toggled.completed;
      checkbox.setAttribute("aria-label", toggled.completed ? "标记为未完成" : "标记为已完成");
    }

    // 切换后不再匹配当前筛选(如"未完成"下勾选)时,过渡结束后移出视图
    var staysInView = getVisibleTodos().some(function (t) {
      return t.id === toggled.id;
    });
    if (!staysInView) {
      li.classList.add("is-leaving");
      window.setTimeout(function () {
        // 过渡结束后重绘,顺带补齐当前页(避免移出后页面出现空位)
        render();
      }, TRANSITION_MS);
    }
  }

  function removeTodo(id) {
    var next = core.removeTodo(todos, id);
    if (next.length === todos.length) return; // id 不存在,无变化
    todos = next;
    saveTodos();
    render();
    // 删除成功后提供一次撤销入口(批量「清除已完成」不在撤销范围内)
    showUndoToast(id);
  }

  function clearCompleted() {
    var next = core.clearCompleted(todos);
    if (next === todos) return; // 没有已完成项:不写入、不重绘
    todos = next;
    saveTodos();
    render();
  }

  /* ---------- 编辑待办 ---------- */

  /** 按 id 找到当前 DOM 中的列表项(重绘后旧引用可能已失效) */
  function findTodoItem(id) {
    return list.querySelector('[data-id="' + id + '"]');
  }

  /**
   * 是否处于输入法组合期(如中文候选词尚未确认)。
   * 组合期的回车属于输入法确认,不能当作「保存」;
   * isComposing 与 keyCode 229 覆盖不同浏览器/旧版行为。
   */
  function isComposingEvent(e, editor) {
    if (!e) return false;
    if (e.isComposing || e.keyCode === 229) return true;
    if (editState && editState.composing) return true;
    return !!(editor && editor.composing);
  }

  /** 记录输入框当前内容与选区,供整表重绘后恢复 */
  function rememberEditValue(editor) {
    if (!editState) return;
    editState.value = editor.value;
    if (typeof editor.selectionStart === "number") editState.selectionStart = editor.selectionStart;
    if (typeof editor.selectionEnd === "number") editState.selectionEnd = editor.selectionEnd;
  }

  /** 记录截止时间输入框的内容(datetime-local 字符串) */
  function rememberEditDueValue(dueEditor) {
    if (!editState || !dueEditor) return;
    editState.dueValue = dueEditor.value;
  }

  /**
   * 失焦保存的延迟提交:焦点只是从文本输入框移到同一行的截止时间输入框时,
   * 不能把它当作「编辑结束」而提前销毁另一个输入框,因此延迟到本轮事件结束,
   * 由 focus 处理器把 focusInside 置回 true 来取消提交。
   */
  function scheduleBlurCommit(li, id, editor) {
    if (!editState || editState.id !== id) return;
    editState.focusInside = false;
    window.setTimeout(function () {
      if (!editState || editState.id !== id) return;
      if (editState.focusInside) return;
      rememberEditValue(editor);
      commitEdit(li, id, editor);
    }, 0);
  }

  /**
   * 编辑态的截止时间错误提示:在列表项内就地展示,并标记输入框 aria-invalid。
   * 与新增表单的错误提示语义一致(阻断提交 + 可见反馈),只是渲染位置贴近输入框。
   */
  function showEditDueError(li, msg) {
    if (!li || typeof li.querySelector !== "function") return;
    var err = li.querySelector(".todo-edit-due-error");
    if (err) {
      err.textContent = msg;
      err.hidden = false;
    }
    var dueEditor = li.querySelector(".todo-edit-due");
    if (dueEditor) dueEditor.setAttribute("aria-invalid", "true");
  }

  function clearEditDueError(li) {
    if (!li || typeof li.querySelector !== "function") return;
    var err = li.querySelector(".todo-edit-due-error");
    if (err) {
      err.textContent = "";
      err.hidden = true;
    }
    var dueEditor = li.querySelector(".todo-edit-due");
    if (dueEditor) dueEditor.setAttribute("aria-invalid", "false");
  }

  /**
   * 在指定列表项上挂载编辑输入框(文本 + 截止时间)。
   * selectionStart/selectionEnd 用于重绘后恢复光标;不传则默认全选。
   */
  function attachEditor(li, id, value, selectionStart, selectionEnd, dueValue) {
    var textEl = li.querySelector(".todo-text");
    if (!textEl) return null;

    var editor = document.createElement("input");
    editor.type = "text";
    editor.className = "todo-edit-input";
    editor.value = value;
    editor.setAttribute("aria-label", "编辑待办:「" + value + "」");

    editor.addEventListener("input", function () {
      rememberEditValue(editor);
    });

    // 输入法组合期:记录状态,期间不响应 Enter/Esc
    editor.addEventListener("compositionstart", function () {
      if (editState) editState.composing = true;
    });
    editor.addEventListener("compositionend", function () {
      if (!editState) return;
      editState.composing = false;
      rememberEditValue(editor);
    });

    editor.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        // 候选词确认时的回车不应提交待办
        if (isComposingEvent(e, editor)) return;
        e.preventDefault();
        commitEdit(li, id, editor);
      } else if (e.key === "Escape") {
        if (isComposingEvent(e, editor)) return;
        e.preventDefault();
        cancelEdit(li);
      }
    });

    editor.addEventListener("focus", function () {
      if (editState && editState.id === id) editState.focusInside = true;
    });

    // 失焦即保存:点击页面其他位置不再丢弃未提交的编辑
    editor.addEventListener("blur", function () {
      if (isRendering) return;
      if (!editState || editState.id !== id) return;
      rememberEditValue(editor);
      scheduleBlurCommit(li, id, editor);
    });

    // 截止时间编辑框:与文本一起编辑,留空表示清除截止时间
    var dueEditor = document.createElement("input");
    dueEditor.type = "datetime-local";
    dueEditor.className = "todo-edit-due";
    dueEditor.value = dueValue || "";
    dueEditor.setAttribute("aria-label", "编辑截止时间(留空表示清除)");
    dueEditor.title = "截止时间(留空表示清除)";

    dueEditor.addEventListener("input", function () {
      rememberEditDueValue(dueEditor);
      clearEditDueError(li);
    });
    dueEditor.addEventListener("focus", function () {
      if (editState && editState.id === id) editState.focusInside = true;
    });
    dueEditor.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        if (isComposingEvent(e, dueEditor)) return;
        e.preventDefault();
        rememberEditValue(editor);
        rememberEditDueValue(dueEditor);
        commitEdit(li, id, editor);
      } else if (e.key === "Escape") {
        if (isComposingEvent(e, dueEditor)) return;
        e.preventDefault();
        cancelEdit(li);
      }
    });
    dueEditor.addEventListener("blur", function () {
      if (isRendering) return;
      if (!editState || editState.id !== id) return;
      rememberEditDueValue(dueEditor);
      scheduleBlurCommit(li, id, editor);
    });

    textEl.hidden = true;
    li.classList.add("is-editing");
    li.insertBefore(editor, textEl.nextSibling);
    li.insertBefore(dueEditor, editor.nextSibling);

    // 编辑态截止时间的错误提示:初始隐藏,只在输入无法解析时展示
    var dueErrorEl = document.createElement("span");
    dueErrorEl.className = "todo-edit-due-error";
    dueErrorEl.setAttribute("role", "alert");
    dueErrorEl.hidden = true;
    dueErrorEl.textContent = "";
    li.insertBefore(dueErrorEl, dueEditor.nextSibling);

    editor.focus();
    if (typeof selectionStart === "number" && typeof selectionEnd === "number") {
      if (typeof editor.setSelectionRange === "function") {
        editor.setSelectionRange(selectionStart, selectionEnd);
      } else {
        editor.selectionStart = selectionStart;
        editor.selectionEnd = selectionEnd;
      }
    } else if (typeof editor.select === "function") {
      editor.select();
    }
    return editor;
  }

  /**
   * 进入编辑态:双击 .todo-text 时把文本替换为输入框。
   * 同一时刻只允许一条待办处于编辑态。
   */
  function startEdit(li, id) {
    if (!li || li.classList.contains("is-editing")) return;
    var idx = findTodoIndex(id);
    if (idx < 0) return;

    // 切换到另一条待办时,先退出上一条的编辑态(不保存)
    if (editState && editState.id !== id) cancelEdit(findTodoItem(editState.id));

    var initialDueValue = core.dueAtToInputValue(todos[idx].dueAt);
    editState = {
      id: id,
      value: todos[idx].text,
      dueValue: initialDueValue,
      // 进入编辑态时的截止时间输入值;提交时用它判断用户是否真的改过,
      // 避免仅进入编辑再失焦就把含秒/毫秒的 dueAt 截断到整分。
      dueInitialValue: initialDueValue,
      selectionStart: null,
      selectionEnd: null,
      composing: false,
      focusInside: false
    };
    attachEditor(li, id, todos[idx].text, null, null, editState.dueValue);
  }

  /**
   * 保存编辑。
   *  - 文本与截止时间都未改动时:数据不变,仅退出编辑态
   *  - 文本为空白:不写文本,但仍允许提交用户实际修改过的截止时间
   *  - 截止时间输入框留空且被用户改过:清除截止时间
   *
   * 关键点:是否写回截止时间以「输入值是否被用户实际修改」为准,
   * 而不是把输入值重新解析后与 dueAt 比较 —— datetime-local 只有分钟精度,
   * 后者会让「仅进入编辑再失焦」把含秒/毫秒的合法 dueAt 静默截断。
   */
  function commitEdit(li, id, editor) {
    // 已提交/取消(如 Enter 后又触发 blur)时直接忽略,避免重复保存
    if (!editState || editState.id !== id) return;

    var idx = findTodoIndex(id);
    if (idx < 0) {
      exitEditMode(li);
      return;
    }

    var raw = editor ? editor.value : editState.value;
    var normalized = raw == null ? "" : String(raw).trim();
    var dueRaw = editState.dueValue == null ? "" : String(editState.dueValue).trim();
    var initialDueRaw =
      editState.dueInitialValue == null ? "" : String(editState.dueInitialValue).trim();
    var currentDue = core.normalizeDueAt(todos[idx].dueAt);
    var dueInputChanged = dueRaw !== initialDueRaw;
    var nextDue = currentDue;
    var dueInvalid = false;
    if (dueInputChanged) {
      if (dueRaw === "") {
        // 用户清空输入框:显式清除截止时间
        nextDue = null;
      } else {
        nextDue = core.dueInputToDueAt(dueRaw);
        if (nextDue === null) {
          // 无法解析/超出可往返范围(如 DST 跳过的本地时间或 1970 前/9999 后):
          // 阻断本次提交并就地提示,保持编辑态让用户修正,而不是静默保留旧值退出。
          dueInvalid = true;
          nextDue = currentDue;
        }
      }
    }

    if (dueInvalid) {
      showEditDueError(li, "截止时间无法识别,请重新选择有效时间");
      var dueEditor = li && li.querySelector ? li.querySelector(".todo-edit-due") : null;
      if (dueEditor && typeof dueEditor.focus === "function") dueEditor.focus();
      return;
    }

    var textChanged = !!normalized && normalized !== todos[idx].text;
    var dueChanged = nextDue !== currentDue;

    if (!textChanged && !dueChanged) {
      // 未改动(或文本空白且截止时间未变):不写入、不整表重绘,
      // 保持其他交互(如点击删除)可用
      exitEditMode(li);
      return;
    }

    // 先清除编辑态,避免 render/失焦重入
    editState = null;
    var next = textChanged ? core.editTodo(todos, id, raw) : todos;
    if (dueChanged) next = core.setDueAt(next, id, nextDue);
    if (next === todos) {
      exitEditMode(li);
      return;
    }
    todos = next;
    saveTodos();
    render();
  }

  /** 取消编辑,恢复原始文本展示(不写入) */
  function cancelEdit(li) {
    exitEditMode(li);
  }

  /** 移除输入框(文本 + 截止时间)、恢复文本展示并清除编辑态 */
  function exitEditMode(li) {
    editState = null;
    if (!li || !li.classList || !li.classList.contains("is-editing")) return;
    var editor = li.querySelector(".todo-edit-input");
    if (editor && editor.parentNode) editor.parentNode.removeChild(editor);
    var dueEditor = li.querySelector(".todo-edit-due");
    if (dueEditor && dueEditor.parentNode) dueEditor.parentNode.removeChild(dueEditor);
    var dueErrorEl = li.querySelector(".todo-edit-due-error");
    if (dueErrorEl && dueErrorEl.parentNode) dueErrorEl.parentNode.removeChild(dueErrorEl);
    var textEl = li.querySelector(".todo-text");
    if (textEl) textEl.hidden = false;
    li.classList.remove("is-editing");
  }

  /**
   * 整表重绘后恢复编辑态:条目仍可见时重建输入框并还原未提交内容与选区;
   * 条目被筛选/远端删除时放弃编辑态。
   */
  function restoreEditMode(page) {
    if (!editState) return;

    var stillVisible = false;
    for (var i = 0; i < page.length; i++) {
      if (page[i].id === editState.id) {
        stillVisible = true;
        break;
      }
    }
    if (!stillVisible) {
      editState = null;
      return;
    }

    var li = findTodoItem(editState.id);
    if (!li) {
      editState = null;
      return;
    }
    if (li.classList.contains("is-editing")) return;

    var editor = attachEditor(
      li,
      editState.id,
      editState.value,
      editState.selectionStart,
      editState.selectionEnd,
      editState.dueValue
    );
    if (!editor) editState = null;
  }

  /** 同步筛选标签的选中态、tabindex 与关联的 tabpanel 标签 */
  function syncFilterTabs() {
    filterButtons.forEach(function (btn) {
      var active = btn.dataset.filter === currentFilter;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
      btn.setAttribute("tabindex", active ? "0" : "-1");
      btn.setAttribute("aria-controls", "todo-panel");
    });
    if (todoPanel) {
      todoPanel.setAttribute("aria-labelledby", "filter-tab-" + currentFilter);
    }
  }

  /** 同步排序控件的选中态(复用 .is-active 样式)与 aria-pressed */
  function syncSortControls() {
    // 截止时间/创建时间模式固定高亮对应按钮;优先级模式按当前方向高亮
    var activeKey =
      currentSortMode === core.SORT_MODES.DUE
        ? "due"
        : currentSortMode === core.SORT_MODES.CREATED
          ? "created"
          : currentSortOrder;
    sortButtons.forEach(function (btn) {
      var active = btn.dataset.sort === activeKey;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  /** 方向键 / Home / End 在标签间移动焦点并切换筛选(ARIA tabs 键盘模式) */
  function onFilterKeydown(e) {
    var key = e.key;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;

    var currentIndex = 0;
    for (var i = 0; i < filterButtons.length; i++) {
      if (filterButtons[i].dataset.filter === currentFilter) {
        currentIndex = i;
        break;
      }
    }

    var nextIndex = currentIndex;
    if (key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + filterButtons.length) % filterButtons.length;
    } else if (key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % filterButtons.length;
    } else if (key === "Home") {
      nextIndex = 0;
    } else if (key === "End") {
      nextIndex = filterButtons.length - 1;
    }

    var next = filterButtons[nextIndex];
    if (!next) return;
    if (typeof e.preventDefault === "function") e.preventDefault();
    setFilter(next.dataset.filter);
    if (typeof next.focus === "function") next.focus();
  }

  function setFilter(filter) {
    if (
      filter !== FILTERS.ALL && filter !== FILTERS.ACTIVE &&
      filter !== FILTERS.COMPLETED && filter !== FILTERS.OVERDUE
    ) {
      return;
    }
    currentFilter = filter;
    // 切换筛选后从第一页开始,避免沿用上个筛选的加载深度
    visibleLimit = PAGE_SIZE;
    // 切换标签时取消未完成的「清除已完成」二次确认
    resetClearConfirm(false);
    syncFilterTabs();
    render();
  }

  /**
   * 切换排序方式:仅改变渲染顺序,不改动 todos、不发写请求、不持久化。
   * sortKey 为按钮的 data-sort 值:desc / asc 表示优先级方向,due 表示截止
   * 时间升序,created 表示创建时间从新到旧。
   * 回到第一页;若正在编辑的条目被排到页外,自动展开到其所在页,
   * 以便 restoreEditMode 仍能恢复输入框与未提交文本。
   */
  function setSort(sortKey) {
    var nextMode =
      sortKey === "due"
        ? core.SORT_MODES.DUE
        : sortKey === "created"
          ? core.SORT_MODES.CREATED
          : core.SORT_MODES.PRIORITY;
    var nextOrder = core.normalizeSortOrder(sortKey);
    if (nextMode === currentSortMode && nextOrder === currentSortOrder) return;
    currentSortMode = nextMode;
    currentSortOrder = nextOrder;
    visibleLimit = PAGE_SIZE;
    if (editState) ensureTodoVisible(editState.id);
    syncSortControls();
    render();
  }

  /**
   * 「清除已完成」二次确认:
   * 第一次点击只进入确认态(不删数据),再次点击才真正清除;
   * 超时或数据变化会自动退出确认态,避免误删。
   */
  function onClearCompletedClick() {
    // 只清除当前视图(搜索态为命中集)中的已完成项,避免误删未命中的服务端条目
    var completedIds = getActiveTodos()
      .filter(function (t) { return t.completed; })
      .map(function (t) { return t.id; });
    var completedCount = completedIds.length;
    if (completedCount <= 0) {
      updateClearButton(completedCount);
      return;
    }

    if (!clearConfirming) {
      clearConfirming = true;
      clearConfirmCount = completedCount;
      updateClearButton(completedCount);
      if (clearConfirmTimer != null) window.clearTimeout(clearConfirmTimer);
      clearConfirmTimer = window.setTimeout(function () {
        clearConfirmTimer = null;
        resetClearConfirm(true);
      }, CLEAR_CONFIRM_MS);
      if (clearConfirmTimer && typeof clearConfirmTimer.unref === "function") {
        clearConfirmTimer.unref();
      }
      return;
    }

    resetClearConfirm(false);
    var next = todos.filter(function (t) {
      return completedIds.indexOf(t.id) < 0;
    });
    if (next.length === todos.length) {
      updateClearButton(0);
      return;
    }

    todos = next;
    // 搜索结果同步移除被清除的条目,否则投影仍会显示它们
    searchResults = searchResults.filter(function (t) {
      return completedIds.indexOf(t.id) < 0;
    });
    // 清除后从第一页重新开始,避免保留过大的已加载深度
    visibleLimit = PAGE_SIZE;
    saveTodos();
    render();
    showClearStatus("已清除 " + completedCount + " 项已完成待办");
  }

  /* ---------- 事件绑定 ---------- */

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text) {
      input.focus();
      return;
    }
    // datetime-local 为空表示不设截止时间;非空按浏览器本地时区转为毫秒。
    // 无法解析的值(DST 跳过的本地时间、超出可往返范围的年份等)阻断提交
    // 并提示,避免静默按「无截止时间」创建后清空输入。
    var rawDue = dueInput ? String(dueInput.value == null ? "" : dueInput.value).trim() : "";
    var dueAt = null;
    if (rawDue !== "") {
      dueAt = core.dueInputToDueAt(rawDue);
      if (dueAt === null) {
        showDueError("截止时间无法识别,请重新选择有效时间");
        if (dueInput && typeof dueInput.focus === "function") dueInput.focus();
        return;
      }
    }
    clearDueError();
    addTodo(text, dueAt);
    input.value = "";
    if (dueInput) dueInput.value = "";
    input.focus();
  });

  list.addEventListener("click", function (e) {
    var li = e.target.closest(".todo-item");
    if (!li) return;
    var id = li.dataset.id;

    if (e.target.classList.contains("todo-delete-btn")) {
      removeTodo(id);
    } else if (e.target.classList.contains("todo-checkbox")) {
      toggleTodo(id);
    }
  });

  // 优先级下拉框变更(事件委托):立即重排并持久化
  list.addEventListener("change", function (e) {
    var target = e.target;
    if (!target || !target.classList || !target.classList.contains("todo-priority")) return;
    var li = target.closest(".todo-item");
    if (!li) return;
    changePriority(li.dataset.id, Number(target.value));
  });

  // 双击文本进入编辑态(复选框/删除按钮等不受影响)
  list.addEventListener("dblclick", function (e) {
    var target = e.target;
    if (!target || !target.classList || !target.classList.contains("todo-text")) return;
    var li = target.closest(".todo-item");
    if (!li) return;
    startEdit(li, li.dataset.id);
  });

  filterButtons.forEach(function (btn) {
    btn.addEventListener("click", function () {
      setFilter(btn.dataset.filter);
    });
    btn.addEventListener("keydown", onFilterKeydown);
  });

  sortButtons.forEach(function (btn) {
    btn.addEventListener("click", function () {
      setSort(btn.dataset.sort);
    });
  });

  if (clearCompletedBtn) {
    clearCompletedBtn.addEventListener("click", onClearCompletedClick);
  }

  if (undoBtn) {
    undoBtn.addEventListener("click", function () {
      undoDelete();
    });
  }

  if (loadMoreBtn) {
    loadMoreBtn.addEventListener("click", function () {
      loadMore(true);
    });
  }

  if (searchInput) {
    searchInput.addEventListener("input", onSearchInput);
    searchInput.addEventListener("keydown", onSearchKeydown);
  }

  if (emptyStateAction) {
    emptyStateAction.addEventListener("click", function () {
      input.focus();
    });
  }

  if (searchInput) {
    // 输入法组合期间(如中文候选词)不检索,确认后再统一处理
    searchInput.addEventListener("compositionstart", function () {
      searchComposing = true;
    });

    searchInput.addEventListener("compositionend", function () {
      searchComposing = false;
      onSearchInput();
    });
  }

  if (searchClearBtn) {
    searchClearBtn.addEventListener("click", function () {
      if (searchInput) searchInput.value = "";
      exitSearch();
      if (searchInput && typeof searchInput.focus === "function") searchInput.focus();
    });
  }

  loginForm.addEventListener("submit", function (e) {
    e.preventDefault();
    clearError();
    var username = document.getElementById("login-username").value.trim();
    var password = document.getElementById("login-password").value;
    if (!username || !password) {
      showError("请输入用户名和密码");
      return;
    }
    api.login(username, password).then(function (data) {
      input.value = "";
      return showApp(data.username);
    }).catch(function (err) {
      showError(err.message);
    });
  });

  registerForm.addEventListener("submit", function (e) {
    e.preventDefault();
    clearError();
    var username = document.getElementById("register-username").value.trim();
    var password = document.getElementById("register-password").value;
    if (!username) {
      showError("请输入用户名");
      return;
    }
    if (!password || password.length < 12) {
      showError("密码长度至少 12 位");
      return;
    }
    api.register(username, password).then(function (data) {
      input.value = "";
      return showApp(data.username);
    }).catch(function (err) {
      showError(err.message);
    });
  });

  authTabs.forEach(function (btn) {
    btn.addEventListener("click", function () {
      switchAuthTab(btn.dataset.authTab);
    });
  });

  logoutBtn.addEventListener("click", function () {
    api.logout().catch(function () {
      // 即使服务端失败也退出登录
    }).then(function () {
      resetSearchState();
      todos = [];
      lastSynced = [];
      lastSyncAt = 0;
      visibleLimit = PAGE_SIZE;
      render();
      showAuth();
    });
  });

  /* ---------- 会话失效:统一 401 处理,清 token 回登录页 ---------- */
  if (api) {
    api.onUnauthorized = function () {
      resetSearchState();
      todos = [];
      lastSynced = [];
      lastSyncAt = 0;
      visibleLimit = PAGE_SIZE;
      render();
      showAuth();
    };
  }

  /* ---------- 深色模式 ---------- */

  var THEME_KEY = "todo-app.theme";
  var themeToggle = document.getElementById("theme-toggle");

  // 手动选择优先,否则取系统 prefers-color-scheme
  function resolveTheme() {
    var current = document.documentElement.dataset.theme;
    if (current === "dark" || current === "light") return current;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  themeToggle.addEventListener("click", function () {
    var next = resolveTheme() === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    themeToggle.classList.toggle("is-dark", next === "dark");
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch (err) {
      console.error("保存主题偏好失败:", err);
    }
  });

  /* 初始图标:跟随当前生效的主题(含系统默认) */
  themeToggle.classList.toggle("is-dark", resolveTheme() === "dark");

  /* 长列表:滚动到底部自动加载下一页(按钮始终保留,便于键盘/不支持时降级) */
  setupInfiniteScroll();

  /* 初始化筛选标签的选中态与可访问性属性 */
  syncFilterTabs();

  /* 初始化排序按钮的选中态(默认高→低,与服务端顺序一致) */
  syncSortControls();

  /* ---------- 启动 ---------- */
  // 会话由 HttpOnly cookie 承载:直接问服务端,200 进主视图,401 显示登录页
  if (api) {
    api.getMe().then(function (data) {
      input.value = "";
      return showApp(data.username);
    }).catch(function () {
      showAuth();
    });
  } else {
    showAuth();
  }
})();
