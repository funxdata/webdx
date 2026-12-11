# GitHub Issues 同步

> 处理进展（2026-12-11）：三个 issue 的代码与测试已落地。
>
> - #3：fragment query 拼接、HTTP 外部 `signal`、`timeout: 0` 语义、
>   SSE 空消息块、`DxSseUrlError`、文档对齐。
> - #1：`call` 支持 `signal` / `disconnectPolicy`（reject/retry/notify）/
>   `timeoutMs` 校验。
> - #2：`maxPendingCalls`、`bind()` 等待 ack、同 URL 共享底层连接。
> - 验证：`deno task check`、`deno task lint`、`deno test --allow-net --allow-env tests/`
>   通过；`CYCTRON_URL=http://127.0.0.1:44945 deno test --allow-net --allow-env tests/cyctron_socket_test.ts`
>   通过（需先在 `.dytes/` 启动 cyctron）。
>
> 后续验证（2026-12-11）：cyctron 1.0.24 已修复 #11。
> - `libary_demo` bind → `success`（新增 `process_init`）；
> - 无 `process_init` 的库 → `error:"missing_process_init"`；
> - 重复 uuid → `error:"task_exists"`；
> - webdx `DxSocket.bind()` 已透传 `error` / `message`；
> - 真实 cyctron 集成测试 5/5 通过。

> 同步时间：2026-12-11 13:37 (+08:00)
> 仓库：<https://github.com/funxdata/webdx>
> 来源：GitHub REST API（`GET /repos/funxdata/webdx/issues?state=all`）
> 结果：共 **3 个 issue，全部 open**，无 PR、无 label、状态列均为 Backlog。
> 本文件是快照，权威内容与讨论以 GitHub 为准；处理完请回写状态到对应 issue。

## 索引

| # | 标题 | 状态 | 评论 | 创建 | 对应本地任务 |
| --- | --- | --- | --- | --- | --- |
| [#1](https://github.com/funxdata/webdx/issues/1) | DxSocket.call 缺少取消/断线重试与 timeoutMs 校验 | open | 0 | 2026-12-11 | WC-02 / WC-04 / WC-06 |
| [#2](https://github.com/funxdata/webdx/issues/2) | DxSocket pending/绑定生命周期缺少上限与多实例隔离 | open | 0 | 2026-12-11 | WC-05（另含绑定 ack、多实例两项新任务） |
| [#3](https://github.com/funxdata/webdx/issues/3) | DxHttp/DxSSE 参数、错误与文档一致性问题 | open | 1 | 2026-12-11 | 无对应（P1/P3 收尾后新增） |

---

## #1 DxSocket.call 缺少取消/断线重试与 timeoutMs 校验

- 状态：open（Backlog）｜作者：dowell2020｜更新：2026-12-11 05:20 UTC
- 对应：`todo/06-socket-call.md` 的 WC-02、WC-04、WC-06

### 背景

`@funxdata/webdx@1.1.8` 的 `DxSocket.call()` 没有取消能力，且断线/超时语义对业务侧不友好。ui 仓库的 chat_ui 在发送消息时使用 `call(..., { timeoutMs: 120000 })`，页面卸载或用户点击“停止”时无法释放 pending 调用。

### 1. `call()` 缺少 `AbortSignal`

- `client/soket/types.ts` 的 `CallOptions` 只有 `timeoutMs`；
- `client/soket/dxsoket.ts` 的 `call()` 没有 `signal` 参数；
- `docs/soket.md` 也标注“单次请求暂不支持外部 AbortSignal（仅超时）”。

建议增加 `signal?: AbortSignal`：中止时从 `pendingCalls` 删除、清理定时器并 reject `AbortError`。

### 2. 断线时 pending 调用直接失败，没有重试/恢复策略

`handleClose()` 调用 `rejectPendingCalls(new Error("Socket closed"))`。短暂网络抖动会让正在执行的 FFI 调用全部失败，即使随后重连成功；业务侧只能自行重试。

建议提供可配置策略（`reject` / `retry` / `notify`），默认保持 `reject`，并在文档中说明。

### 3. `timeoutMs` 未校验，连接/重连等待不计入超时

`call()` 中 `timeoutMs = options.timeoutMs ?? 10000`，只有 `timeoutMs > 0` 才创建定时器；负数与 `NaN` 会被静默当作“不超时”，连接/重连等待也不计入超时。

建议校验参数（正数、有限值），并明确超时是否覆盖连接/重连阶段。

### 验收

- 可用 `AbortSignal` 取消 pending 调用；
- 断线重连策略可配置，文档与实现一致；
- 非法 `timeoutMs` 立即报错，不会静默变成无限等待。

---

## #2 DxSocket pending/绑定生命周期缺少上限与多实例隔离

- 状态：open（Backlog）｜作者：dowell2020｜更新：2026-12-11 05:20 UTC
- 对应：WC-05；第 2、3 点暂无本地任务编号

### 现象

`DxSocket` 的 pending 调用和连接绑定缺少上限/隔离：

1. `pendingCalls` 是无上限的 `Map`，高并发或服务端不响应时，在超时窗口内可以无限堆积 pending 与定时器，存在内存增长风险；建议增加 `maxPendingCalls` 并在超限时立即 reject。
2. `bind()` 在发送成功后就标记 `bound`，不等待服务端 ack；服务端拒绝/超时时，本地状态与真实绑定状态不一致。
3. 多个 `DxSocket` 实例共享同一个 cyctron 单连接时会互相覆盖连接/回调（`docs/soket.md`/`client/soket` 的实现需要明确单例约束或连接隔离）。

### 建议

- 增加 pending 数量和定时器上限，超限返回明确错误；
- `bind()` 等待服务端确认后再切换 `bound` 状态；
- 明确多实例是“共享单连接”还是“每实例独立连接”，并在 API 层阻止不支持的用法。

### 验收

- 服务端不响应时 pending 不会无限增长；
- bind 失败/超时不会把实例标记为已绑定；
- 多实例行为与文档一致，不会静默覆盖彼此的回调。

---

## #3 DxHttp/DxSSE 参数、错误与文档一致性问题

- 状态：open（Backlog）｜作者：dowell2020｜更新：2026-12-11 05:23 UTC｜评论：1
- 对应：暂无本地任务编号（`todo/02-library-client.md` 已收尾）

### 现象

`DxHttp` / `DxSSE` 存在一组参数、错误和文档一致性问题：

1. `DxHttp` 不支持外部 `AbortSignal`，只能等超时；页面卸载/切换筛选时无法取消请求（`docs/http.md` 也标注）。
2. `params` 在 URL 带 fragment 时拼接错误，应把 query 插入 `?` 之前并保留 `#fragment`。
3. 文档与实现不一致：
   - `RequestTimeoutError` 的导出/类型说明；
   - 非 JSON 响应体的错误类型。
4. `DxSSE` 空消息块也会触发 `onmessage`，调用方需要额外过滤。
5. `buildSseUrl` 对循环引用的 `args` 抛出原生 `TypeError`，应抛业务可识别的错误。
6. `timeout: 0` 在 `DxHttp` 与 `DxSocket` 中语义不一致，需要统一并写入文档。

### 建议

- 为 HTTP 请求补充 `AbortSignal`；
- 修复 fragment 场景的 query 拼接；
- 对齐文档中的错误类型与导出；
- SSE 忽略空消息块；
- 循环引用参数给出明确错误；
- 统一 `timeout: 0` 的语义（禁用超时或立即超时），并在两个客户端文档中保持一致。

### 验收

- 请求可被外部 signal 取消；
- `params` + fragment 的 URL 正确；
- 文档与实现一致；
- SSE 不产生空消息；
- 非法参数有明确错误；
- `timeout: 0` 行为在 HTTP/Socket 中一致。

### 评论（dowell2020，2026-12-11 05:23 UTC）

> 补充核对：在 **webdx 1.1.10** 中，`DxHttp` 已支持外部
> `AbortSignal`（`client/http/core.ts`），本条中对应项可视为已修复。
>
> 仍需关注：
>
> - `get_url()` 对带 `#fragment` 的 URL 仍直接追加 `?query`，query 会落到 fragment 之后；
> - `DxSSE` 空消息块、`buildSseUrl` 循环引用、`timeout: 0` 语义等仍需核对；
> - 文档中的错误类型/导出状态需要与 1.1.10 实现对齐。
>
> 本仓库已将依赖升级到 `@funxdata/webdx@^1.1.10`，后续按剩余项继续验证。
