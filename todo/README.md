# webdx 任务清单

> 更新时间：2026-12-11 状态：版本 **1.1.10**；库、文档站、CI 与发布链路均已完成，
> 仅剩 `DxSocket.call()` 的后续能力。

## 一、项目是什么

`@funxdata/webdx` 是一个基于 Deno 的 **Web 数据交换框架**，提供四个能力：

| 模块   | 入口                                  | 实现                                 | 说明                                                                                      |
| ------ | ------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------- |
| HTTP   | `client/dxhttp.ts` → `client/http/`   | `fetch` 封装                         | `DxHttp` 类：get/post/put/patch/delete、超时、token、按 Content-Type 自动解析             |
| SSE    | `client/dxsse.ts` → `client/sse/`     | `@microsoft/fetch-event-source` 移植 | `fetchEventSource` + 字节流解析（getBytes/getLines/getMessages）                          |
| Socket | `client/dxsoket.ts` → `client/soket/` | 原生 `WebSocket`                     | `DxSocket` 类：bind/send/call、自动重连、任务状态表、同 URL 共享连接                      |
| Tools  | `client/dxtools.ts` → `client/tools/` | 浏览器 API                           | `Storage`（带过期时间的 localStorage）、`DxDate`（格式化/相对判断）、`isJSONSerializable` |

`src/` + `assets/` + `index.html` 是**官方文档站/演示站**：由 CDN 上的
`uxpages`（`TplToHtml`、`GlobalPagesRouter`）驱动，`assets/router.json`
声明路由，页面模板在 `src/views/`，数据请求在 `src/apis/`。

```
deno.json (exports)
  ├── ./dxhttp   -> client/dxhttp.ts
  ├── ./dxsse    -> client/dxsse.ts
  ├── ./dxsoket  -> client/dxsoket.ts
  ├── ./tools    -> client/dxtools.ts
  └── ./types    -> client/types.ts

client/  ── 唯一库布局（client/http、client/sse、client/soket、client/tools）
src/     ── 演示站（不对外导出）
tests/   ── Deno.test 用例；cyctron 集成测试需 CYCTRON_URL
```

## 二、当前状态（2026-12-11）

- ✅ 版本 **1.1.10**；JSR 发布链路（CI）已就绪。
- ✅ `client/**` 为唯一库布局；旧 `http/`、`sse/`、`soket/`、`tools/`、
  `types/` 已删除；`deno.lock` 已停止跟踪。
- ✅ HTTP / SSE / Socket / Tools 文档与实现对齐；2026-12-11 完成 GitHub issues
  #1 / #2 / #3 的修复（见 [github-issues.md](./github-issues.md)）。
- ✅ Socket：`call` 取消（AbortSignal）、断线策略（reject/retry/notify）、
  `maxPendingCalls`、`bind()` 等待 ack、同 URL 共享底层连接。
- ✅ 测试：**192 passed / 6 ignored**；`deno fmt --check`、`deno lint`、
  `deno task check` 通过；CI 覆盖同一入口。
- ✅ 真实 cyctron **1.0.24** 验证：`libary_demo` bind、`missing_process_init`、
  `task_exists`、HTTP/SSE/call 集成全部通过。
- ✅ `.dytes/` 本地测试环境（cyctron 1.0.23 → 1.0.24 更新中），二进制不入库。

## 三、任务索引（仅剩未完成项）

| 文件                                     | 剩余内容                                    |
| ---------------------------------------- | ------------------------------------------- |
| [06-socket-call.md](./06-socket-call.md) | WC-03 `batch`、WC-07 事件测试、WC-08 示例站 |
| [github-issues.md](./github-issues.md)   | GitHub issues 快照与处理进展                |

已移除：`01-merge-conflicts.md`、`02-library-client.md`、`03-demo-site.md`、
`04-testing-ci.md`、`05-docs-release.md`（全部完成）、`decisions.md`
（7 个决策已拍板并在代码中落实）。

## 四、剩余问题

1. **WC-03 `batch` 批量调用**：依赖服务端支持，暂不实现。
2. **WC-07 事件顺序测试**：实现已稳定（先 `message` 后 `call`），缺
   `tests/socket_call_event_test.ts`。
3. **WC-08 示例站**：`docs/soket.md` 已更新；`src/apis/` 的 `call` 演示未做。

## 五、书写约定

- 每个任务都有唯一编号（`T-xx` / `D-xx` / `WC-xx`），可直接在 PR/commit
  message 中引用。
- 完成一个任务就把对应条目的 `[ ]` 改成 `[x]`，并在该文件末尾「完成记录」
  追加日期与 commit。
- 「验收」是可执行命令或可观察结果，不写「改好了」这种描述。
