# 分支整合报告:todo-web-app 4 个功能 PR 收敛(2026-12-02)

- 日期:2026-12-02
- 工作区:`/workspaces/orchestration/jackycchen-todo-web-app-main__step-integrate-r2`
- 整合基线:`origin/main` = `5e430ac3e61da020f6c24d97caddefa734722b4b`
- 交付分支:`agent/wf-plan-4rw3grdk4v`(交付钩子负责推送并创建最终 PR;
  本步骤未 push、未创建/评论任何远端 PR)
- 基线测试:`npm test`(即 `node --test test/*.test.js`)

## 1. 合并顺序与结果

严格按指定顺序逐个执行 `git merge --no-ff`,每个来源分支一个独立 merge commit:

| # | 来源分支 | PR | 功能 | merge commit | 合并后测试 |
|---|---|---|---|---|---|
| 1 | `origin/agent/wf-plan-v8v6p7lcmn` | #56 | 截止时间 `dueAt`(创建/编辑/过期提示/排序) | `24704ff` | 226 pass / 0 fail |
| 2 | `origin/agent/wf-plan-8yavy1s2fo` | #51 | 列表默认按 `createdAt` 倒序 | `b6a0851` | 229 pass / 0 fail |
| 3 | `origin/agent/wf-plan-0g2d6vwlvl` | #49 | 关键字搜索(清除按钮/状态区/搜索态统计) | `c455a53` | 240 pass / 0 fail |
| 4 | `origin/agent/wf-plan-x3ij1ggb1y` | #48 | 关键字搜索(回车检索/搜索态写操作/分页) | `6a59782` | 244 pass / 0 fail |

`agent/wf-plan-6st56p3woi`(PR #47)**未被合并**。校验:

```bash
git merge-base --is-ancestor e8ec75a HEAD   # 非 0(PR #47 提交不在本分支)
git log --oneline origin/main..HEAD          # 仅上述 4 个 merge commit 及其来源提交
```

## 2. 产品决策(语义冲突)

两个排序 PR 对「默认顺序」给出不同结论:#51 要求默认 `createdAt` 倒序,#56 的
`dueAt` 分支沿用优先级排序。本整合采用**默认 `createdAt` 倒序**(保留 #51 的
产品结论),同时保留优先级「高→低 / 低→高」与「截止时间」视图;服务端 SQL 顺序
`ORDER BY priority DESC, created_at ASC` 不变,排序仍只是前端渲染期变换。

## 3. 冲突文件与解决决策

冲突解决一律保留双方功能,未使用 `--ours` / `--theirs` 整体取舍,未删除或跳过
任何测试,未放宽生产校验。

### 3.1 `todo-core.js` / `todo.js`(排序 × 搜索 × 截止时间)

- 排序:统一 `SORT_MODES = { priority, due, created }`;`compareTodos` 恢复为
  优先级倒序 + 同级 `createdAt` 升序,新增 `compareTodosByCreated`
  (`createdAt` 倒序、`id` 兜底);`sortTodos(todos, order, mode)` 按模式分派,
  兼容旧的 `asc/desc` 调用。
- 搜索:三份搜索实现(main / #49 / #48)收敛为**单一架构**——服务端
  `GET /api/todos?q=` 检索 + `todos` 全量数据 + `searchResults` 投影:
  - `searchKeyword/searchResults/searchSeq/searchTimer/searchError/searchLoading`;
  - `projectSearchResults()` 只做结果投影,不另排序;
  - `runSearch/exitSearch/onSearchInput/onSearchKeydown` 统一防抖、Escape、
    Enter 立即检索、过期响应丢弃、`q` 与 `since` 互斥(搜索期间暂停轮询);
  - 吸收 #49 的 UI 行为:清除按钮、`search-status` aria-live、输入法组合处理、
    搜索态空状态文案;统计(总数/已完成/剩余)与「清除已完成」按当前命中集口径;
    搜索态「清除已完成」只删除命中且已完成的条目,不影响未命中的服务端数据;
  - 保留 #48 的用例覆盖:搜索态新增/删除/勾选/编辑不误伤未命中项、迟到响应
    丢弃、登出/切换账号重置搜索、搜索结果同样分页并支持「加载更多」。
- 截止时间:`dueAt` 校验、过期标记 30 秒自动刷新、`datetime-local` 编辑无损
  (秒/毫秒)均保留;排序与搜索视图共用同一 `dueAt` 数据。

### 3.2 `api.js`、`index.html`、`style.css`

- `api.js`:保留单一 `searchTodos(keyword)`;trim 后为空走普通列表,否则
  `?q=`;q 与 since 互斥的注释合并保留。
- `index.html`:筛选标签 + 4 个排序按钮(高→低 / 低→高 / 截止时间 / 创建时间)
  + 搜索框(可见 label、`aria-label`、`maxlength=200`)+ 清除按钮 + 搜索状态区
  并存;默认高亮「创建时间」。
- `style.css`:合并三份搜索样式,统一 `.search-bar/.search-box/.search-input/
  .todo-search`、自定义清除按钮、`.visually-hidden`、原生清除按钮隐藏;
  保留 #48 的 `min-width: 0` 以避免窄屏溢出。

### 3.3 `test/frontend.test.js`

三份搜索测试套件全部保留,并按最终产品决策修正**预期**(非删除/放宽):

- 默认视图为 `createdAt` 倒序,相关期望顺序随之反转;搜索命中集同样按该视图排序。
- 搜索态统计按命中集口径(#49 决策);#48 原「全局统计」断言改为命中集断言。
- 搜索空状态标题统一为「没有匹配的待办」,文案保留关键字。
- #48 的「防抖期内不发请求」断言适配测试环境 `TODO_SEARCH_DEBOUNCE_MS = 0`
  (输入即检索);回车断言改为验证「回车会再发起一次带 q 的检索」。
- 服务端列表断言按服务端真实顺序(优先级 DESC、`createdAt` ASC),不与前端
  视图顺序混用。
- #48 的 `seedUser` 用户重命名为 `kate48/liam48/mia48/nina48`,避免与其他
  套件已注册用户冲突。

## 4. 最终测试

```bash
npm test
# ℹ tests 244
# ℹ pass 244
# ℹ fail 0
# ℹ cancelled 0
# ℹ skipped 0
# ℹ todo 0
```

连续执行两次结果一致。测试数量演进:基线 → 226(#56)→ 229(#51)→ 240(#49)
→ 244(#48),全部为真实执行,无 `skip`/`todo`。

冲突标记扫描:

```bash
grep -rn '^<<<<<<<\|^>>>>>>>' --include='*.js' --include='*.html' \
  --include='*.css' --include='*.md' . --exclude-dir=node_modules
# 无输出
```

## 5. 功能组合验证

- 搜索 × 三态筛选 × 排序:筛选在命中集上 AND 过滤,排序在渲染期施加,
  切换筛选/排序不重新请求,关键字不丢失。
- 搜索 × 轮询:搜索期间无 `since` 请求;清空搜索后请求不带 `q` 的全量列表
  并恢复轮询;任何请求都不会同时携带 `q` 与 `since`。
- 搜索 × 写操作:搜索态删除/改名/新增不会误删未命中的服务端条目;
  「清除已完成」只清除命中项。
- 截止时间 × 搜索/排序/编辑:`dueAt` 在新增、编辑、过期标记、截止时间视图下
  均正确;纯完成状态变更不跳位。

## 6. 交付说明

- `git push` 由交付钩子执行,本步骤只在当前分支提交;未推送、未创建/评论 PR、
  未修改任何远端分支或 main。
- 最终整合 PR(由钩子创建)应列出 4 个来源 PR:#56、#51、#49、#48,
  并明确 **不包含 PR #47(`agent/wf-plan-6st56p3woi`)**。