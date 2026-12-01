# 分支整合报告:todo-web-app 全量 PR 收敛(2026-12-01)

- 日期:2026-12-01
- 工作区:`/workspaces/orchestration/jackycchen-todo-web-app-main__step-integrate-prs-r3`
- 整合基线:`origin/main` = `e9c03f461cb4f3e0fdac57f29b9dbfe0152cda78`
- 交付分支:`agent/wf-plan-snlvbkiryz`(交付钩子负责重命名/推送;本步骤未手动 push、未创建 PR,见 §7)
- 基线测试:`node --test test/*.test.js` → 174 pass / 0 fail / 0 skipped

## 1. 执行过程

```bash
git fetch origin --prune
git rev-parse HEAD origin/main          # 两者都是 e9c03f4, 工作树干净
npm test                                # 基线 174 pass
```

按要求顺序逐个合并,每个分支一个 `--no-ff` merge commit;`5b7rw9b061` /
`xfb6jn4ruf` / `8bfq6tui1l` 都会改动 `server.js`,所以顺序按
「README → 限流 → 优雅关闭 → 删除撤销」由低冲突到高冲突。

| # | 分支 | 功能 | merge commit | 冲突 | 合并后测试 |
|---|---|---|---|---|---|
| 1 | `origin/agent/wf-plan-l32pk8hjxb` | README 增加 Pipeline Smoke 小节 | `bfb3c47` | 无 | 174 pass |
| 2 | `origin/agent/wf-plan-5b7rw9b061` | 写接口按用户滑动窗口限流 | `ed62a49` | 无 | 184 pass |
| 3 | `origin/agent/wf-plan-xfb6jn4ruf` | SIGTERM/SIGINT 优雅关闭 | `1562820` | `server.js`(1 处) | 190 pass |
| 4 | `origin/agent/wf-plan-8bfq6tui1l` | 删除撤销(POST restore + 前端撤销提示) | `b81087e` | 无(见 §3 语义核对) | 199 pass |
| 5 | 本步骤修复 | restore 接入写限流 + 测试 + 文档 | 本步骤尾提交(`fix(server): 撤销删除接口纳入写限流…`) | — | **200 pass** |

## 2. 冲突文件与解决决策

### 2.1 `server.js`(xfb6jn4ruf × 5b7rw9b061)

- 冲突位置:`createApp()` 内 `loginFailures` / `registrationFailures` 之后,
  HEAD 有 `writeAttempts`(写限流桶),分支有 `shutdownState`(关闭状态 + 在途计数)。
- 解决:**两侧全部保留**,`writeAttempts` 在前、`shutdownState` 在后,
  随后 `app.locals.shutdownState = shutdownState` 与在途请求计数中间件照常生效。
  未使用 `--ours/--theirs`,未删除任何一行功能代码。
- 语义核对:
  - 安全头中间件仍排在 `express.json()` 之前,`JSON_BODY_LIMIT = "16kb"` 未变;
  - `rateLimitWrite` 仍位于 `auth` 之后(`401` 优先于 `429`);
  - `/healthz` 的 `shuttingDown` → 503 分支与 `store.ping()` 探测顺序正确;
  - `startServer` 把同一个 `shutdownState` 注入 `createApp`,探活与关闭日志共享状态。

### 2.2 `server.js`(8bfq6tui1l 自动合并,做语义核对而非直接接受)

git 文本层面无冲突,但撤销删除新增的 `POST /api/todos/:id/restore` 是写接口,
初版只挂了 `auth`,会绕开 `5b7rw9b061` 的写限流桶。按「双方功能完整保留」原则:

- 在 `server.js:649` 为 restore 路由补上 `rateLimitWrite`,与
  POST/PATCH/DELETE 共用同一用户桶;
- `test/rate-limit-write.test.js` 新增用例
  「撤销删除 POST /api/todos/:id/restore 也计入同一个写桶」
  (建 → 删 → 恢复 = 3 次,第 4 次返回 429),不放宽任何生产校验;
- README「写接口限流」维度说明与代码注释同步补充 restore。

### 2.3 README.md

三个分支都改 README,ort 自动合并成功。核对后确认以下小节同时存在且互不覆盖:
「Pipeline Smoke」(l32)、「写接口限流」(5b7r)、「优雅关闭」(xfb6)、
「撤销删除」与 restore API 行(8bfq)。

## 3. 功能保留核对表

| 回归点 | 状态 | 证据 |
|---|---|---|
| 12 位密码 `PASSWORD_MIN_LENGTH = 12` | 保留 | `server.js:35`;注册接口 400「至少 12 位」;冒烟用 9 位密码返回 400 |
| 16kb 请求体限制 | 保留 | `JSON_BODY_LIMIT="16kb"`、`express.json({limit})`;冒烟 20KB → 413 |
| 静态资源白名单 | 保留 | `STATIC_ASSETS` 6 项;`/server.js` → 404,`/todo.js` → 200 |
| CSP / 安全头 | 保留 | 冒烟校验 CSP 与 `X-Content-Type-Options: nosniff` |
| `q` 与 `since` 互斥 | 保留 | `server.js:553-570`;`?q=a&since=1` → 400 |
| 关键字搜索 × 三态筛选 × 优先级排序 | 保留 | `index.html` 同时存在筛选 tab、排序按钮、搜索框;`todo.js` `visibleTodos()` 组合 `getVisibleTodos(filter)` + `sortTodos(order)`;`test/frontend.test.js` 组合用例通过 |
| 轮询重绘 × 行内编辑 | 保留 | `todo.js:411` 存在 `.todo-item.is-editing` 时跳过重绘;frontend 用例「轮询重绘后编辑输入框应被恢复」通过 |
| 分页 / 空状态 / 清除已完成 / 筛选标签并存 | 保留 | `index.html` 同时含 `list-pagination`、`empty-state`、`clear-completed-btn`、`filter-tab-*` |
| 删除撤销 × 搜索/分页/轮询 | 保留 | `mergeRestoredItem` 同步 `searchResults`、`ensureTodoVisible` 保持分页可见性、`saveInFlight` 暂停轮询;`undoDelete` 结束时重跑搜索 |
| 写限流 | 保留并补全 | 新增 restore 计数用例;冒烟第 5 次写(含 restore)→ 429 |
| 优雅关闭 | 保留 | 子进程 SIGTERM 冒烟:exit code 0,输出 `server_shutdown_complete` |

## 4. 测试结果

```
node --test test/*.test.js
ℹ tests 200
ℹ pass 200
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

测试数量演进:174(基线)→ 174(l32)→ 184(+10 写限流)→ 190(+6 优雅关闭)
→ 199(+9 删除撤销)→ 200(+1 restore 写限流用例)。全部用例为真实执行,
没有 `skip`、没有 `todo`。

冲突标记扫描:

```bash
git grep -n -E '^(<<<<<<<|=======|>>>>>>>)' -- . ':!node_modules'
# 无输出(NO_CONFLICT_MARKERS)
```

## 5. 独立进程冒烟(非单元测试)

临时脚本(仓库外)对合并后代码实测:

```
healthz 200 / CSP 存在 / nosniff
register 201,  9 位密码 400
20KB 请求体 413
创建 201(priority=2 保留)
GET ?q=第一 → 1 条
GET ?q=a&since=1 → 400
DELETE 204 → restore 200(priority 仍为 2)
第 4 次写 201,第 5 次写 429,restore 在超限后同样 429
/todo.js 200,/server.js 404
子进程 SIGTERM → exit 0 + server_shutdown_complete 日志
SMOKE_ALL_PASS
```

## 6. 未合并分支及原因

基线 `origin/main` 下共 38 个 `origin/agent/*` ref(以本轮 `fetch --prune` 后的
ref 为准;分析规格快照为 27/11,ref 数量随后续推送变化):26 个已包含在 main 中,
12 个未合并。本次合并分析规格认定的 4 个真增量分支;其余 8 个未合并:

| 分支 | 结论 | 原因 |
|---|---|---|
| `wf-plan-0g2d6vwlvl` | 排除 | 前端关键字搜索的另一实现,已被 main 上 PR #52(`8e77088`)的搜索+排序+筛选组合取代;重复合入会产生两套搜索状态机 |
| `wf-plan-6st56p3woi` | 排除 | 同上,搜索/投影渲染的早期实现,被 PR #52 取代 |
| `wf-plan-x3ij1ggb1y` | 排除 | 同上,搜索实现(含另一套前端测试),被 PR #52 取代 |
| `wf-plan-8yavy1s2fo` | 排除 | 把默认排序改为「创建时间倒序」,与 main 已落地的优先级排序(PR #50)产品决策冲突;需产品定调后单独 PR |
| `task-ab556562` | 排除 | 筛选栏+创建时间/优先级排序的旧实现,已被 PR #50 / #52 与 main 现有三态筛选覆盖;`localStorage` 容错不在本轮范围 |
| `task-f41b8bbf` | 排除 | P0 请求体/配额上限,其内容已通过 PR #44 等价落地(16kb、413/400、409 配额),重复合并会出现两套配额检查 |
| `fms-fms-20261102-todo-inline-edit-pr-1793627814394-d4c160` | 排除 | 行内编辑功能已在 main 中(todo.js `.is-editing` 状态、轮询保留草稿),该分支为早期版本 |
| `wf-plan-v8v6p7lcmn` | **延期,非丢弃** | `dueAt` 截止时间是一组独立新功能(15 文件、1809 行),与本次 4 个分支无交集;建议单独评审、单独 PR,避免在整合 PR 中引入未评审的大特性 |

未关闭、未评论任何既有 PR,未修改任何远端分支。

## 7. 交付说明与剩余风险

1. 按环境策略,`git push` 由交付钩子执行,agent 不直接推送;任务文字中的
   `agent/merge-all-prs-20261201` 由钩子统一命名/推送,本地提交位于
   `agent/wf-plan-snlvbkiryz`(基线即 `origin/main`)。最终 PR 由钩子创建,
   未对 main 做任何直接修改。
2. 写限流与登录/注册限流仍是**进程内内存**实现,多实例不共享(README 已注明)。
3. 优雅关闭的 `startServer().close()` 会关闭 SQLite 连接;老代码里只调用
   `server.close(cb)` 的用法保持可用(不经过控制器时不关库)。
4. `undoDelete` 在恢复失败时会回落到全量加载;配额已满的恢复返回 409,
   前端提示后重新拉取,不会静默丢数据。