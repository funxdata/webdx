# Socket · `DxSocket`

`@funxdata/webdx/dxsoket` 是对 WebSocket 的任务化封装：用 `uuid`
绑定任务、收发消息、查询状态、移除任务，并内置重连与重绑。

```ts
import { DxSocket } from "@funxdata/webdx/dxsoket";
```

## 目录

- [状态机](#状态机)
- [创建与配置](#创建与配置)
- [API](#api)
- [事件](#事件)
- [协议](#协议)
- [重连策略](#重连策略)
- [兼容旧 API](#兼容旧-api)
- [示例](#示例)
- [测试与注入](#测试与注入)
- [限制](#限制)

---

## 状态机

```text
idle ──connect()──▶ connecting ──onopen──▶ open
                         │                  │
                         │ onclose/error    │ onclose
                         ▼                  ▼
                    reconnecting ◀──────────┘
                         │
                         ├── 重连成功 ──▶ open
                         └── 达到上限 ──▶ closed

任意状态 ──close()──▶ closed ──connect()──▶ connecting
```

`state` 的取值：

| 状态           | 含义                                          |
| -------------- | --------------------------------------------- |
| `idle`         | 尚未连接（`autoConnect: false` 时的初始状态） |
| `connecting`   | 首次连接中                                    |
| `open`         | 已连接，可发送命令                            |
| `reconnecting` | 已排期重连，等待 `reconnectDelay`             |
| `closed`       | 已关闭 / 达到最大重连次数                     |

---

## 创建与配置

```ts
const socket = new DxSocket("ws://127.0.0.1:44944/soket", {
  maxReconnectAttempts: 5,
  reconnectDelay: 1000,
  autoConnect: true,
});
```

| 配置                   | 类型                   | 默认             | 说明                             |
| ---------------------- | ---------------------- | ---------------- | -------------------------------- |
| `maxReconnectAttempts` | `number`               | `5`              | 最大重连次数；`0` 表示不重连     |
| `reconnectDelay`       | `number`               | `1000`           | 首次重连延迟（毫秒）             |
| `maxReconnectDelay`    | `number`               | `30000`          | 延迟上限（毫秒）                 |
| `reconnectFactor`      | `number`               | `1.5`            | 指数退避因子                     |
| `reconnectJitter`      | `number`               | `0.2`            | 抖动比例（0–1）                  |
| `autoReconnect`        | `boolean`              | `true`           | 断线后是否自动重连               |
| `autoConnect`          | `boolean`              | `true`           | 构造后是否立即连接               |
| `connectTimeout`       | `number`               | `10000`          | 连接超时（毫秒）；`0` 表示不限制 |
| `maxPendingCalls`      | `number`               | `1000`           | 同时未完成的 `call` 上限；`0` 表示不限制 |
| `bindTimeout`          | `number`               | `10000`          | `bind()` 等待服务端 ack 的超时；`0` 表示不等待 |
| `debug`                | `boolean`              | `false`          | 输出调试日志                     |
| `webSocket`            | `WebSocketConstructor` | 全局 `WebSocket` | 注入自定义实现                   |

> `autoConnect: true` 时构造即连接。连接失败的 Promise 在内部被捕获，错误通过
> `"error"` 事件暴露，不会产生未处理的 rejection。

### 多实例共享连接

cyctron 只维护一个全局 WebSocket 连接（后连接会覆盖前一个），因此**同一 URL**
的多个 `DxSocket` 实例会复用同一条底层连接：

- 只有第一个实例真正创建 WebSocket；后续实例加入同一连接；
- 每个实例的任务表、pending 调用、事件监听彼此独立；
- `close()` 只把当前实例从共享连接上移除，最后一个实例关闭时才真正断开；
- 同一 URL 的实例必须使用相同的 `webSocket` 构造器，否则构造第二个实例时抛错；
- 连接级配置（重连参数、`connectTimeout` 等）以创建该连接的第一个实例为准。

```ts
const a = new DxSocket(url);
const b = new DxSocket(url); // 复用 a 的连接
await b.connect(); // 不会创建第二个 WebSocket
```

---

## API

### `connect(): Promise<void>`

建立连接：

```ts
await socket.connect();
```

- 已连接时立即 resolve；
- 正在连接时复用同一个 Promise；
- 处于 `reconnecting` 时等待既有重连，不会创建第二个 socket；
- 连接关闭 / 达到上限时 reject。

### `bind(uuid, lib, callback?)`

```ts
await socket.bind("task-001", "libsoket_demo", (data) => {
  console.log(data);
});
```

- 发送 `{ cmd: "bind", uuid, lib }`；
- 未连接时自动 `connect()`；
- 默认等待服务端 ack（`bindTimeout`，默认 `10000ms`）：
  - `success` / `ok` / `bound` / `running` → resolve，状态为 `bound`；
  - `failed` / `fail` / `error` → reject，状态为 `bind_failed`；cyctron 1.0.24+
    的失败回包会带上 `error`（如 `missing_process_init`）与 `message`，错误信息
    会原样包含这两项；
  - 超时 → reject，状态为 `bind_failed`；
- `bindTimeout: 0` 表示不等待 ack，发送成功即标记 `bound`（兼容旧行为）；
- 同一 `uuid` 重复 `bind()` 会拒绝仍在等待 ack 的旧调用（`superseded`）；
- 发送失败时状态为 `bind_failed`，并抛出错误；
- `uuid` / `lib` 不能为空。

任务回调收到服务端 `msg` 消息中的 `data`。

### `send(uuid, data)`

```ts
await socket.send("task-001", { action: "getData" });
```

- 发送 `{ cmd: "msg", uuid, data }`；
- 任务必须已 `bind`，否则抛 `Task <uuid> is not bound`；
- 未连接时会等待连接。

### `call(lib, symbol, args?, options?)`

```ts
const result = await socket.call("chatllm", "post_chat", {
  prompt: "你好",
}, { timeoutMs: 120000 });

if (!result.ok) throw new Error(result.error);
if (result.result?.code !== 200) throw new Error(result.result?.msg);
```

- 发送 `{ id, cmd: "call", lib, symbol, args, timeout_ms }`；
- `lib` / `symbol` 不能为空；自动 `ensureConnected()`；
- `args` 必须是 JSON 对象或 `null`（cyctron 会拒绝数组、字符串等其它类型）；
- 按 `id` 等待响应，默认超时 `10000 ms`；服务端 `timeout_ms` 只对排队和
  总耗时生效，插件开始执行后无法抢占；
- `code` 由服务端定义：`-6` 表示 worker 忙、`-7` 表示超时；
- **业务失败（`ok:false`）也 resolve**，调用方检查 `ok` / `code`；
- 网络断开、发送失败、超时 reject；
- 每次响应同时触发 `"call"` 事件。

`options`：

| 选项               | 默认       | 说明                                                              |
| ------------------ | ---------- | ----------------------------------------------------------------- |
| `timeoutMs`        | `10000`    | `0` 表示不超时；负数、`NaN`、`Infinity` 立即抛 `RangeError`       |
| `signal`           | —          | 中止时清理 pending/定时器，并以 `AbortError` reject               |
| `disconnectPolicy` | `"reject"` | 断线时未完成调用的处理：`reject` / `retry` / `notify`             |

`disconnectPolicy` 语义：

- `"reject"`：断线立即以 `Socket closed` reject（默认，与旧行为一致）；
- `"retry"`：保留 pending，重连成功后按原 `id` 重发；超时按原截止时间继续，
  不会因为重连续期；
- `"notify"`：保留 pending，触发 `"call-disconnect"` 事件
  （`{ id, lib, symbol, error }`），由调用方决定后续处理；超过 `timeoutMs`
  仍会 reject。

```ts
const controller = new AbortController();
const pending = socket.call("chatllm", "post_chat", { prompt: "hi" }, {
  timeoutMs: 120000,
  signal: controller.signal,
  disconnectPolicy: "retry",
});

// 页面卸载 / 点击“停止”
controller.abort(); // pending -> AbortError
```

### `requestStatus()`

```ts
await socket.requestStatus();
```

发送 `{ cmd: "status" }`。结果通过 `"status"` 事件返回，不会直接返回 Promise
值。

### `remove(uuid)`

```ts
await socket.remove("task-001");
```

- 发送 `{ cmd: "remove", uuid }`；
- 成功后从本地任务表删除；
- 未绑定的 `uuid` 直接返回；
- 发送失败时状态为 `error` 并抛出。

### `on(event, handler)`

```ts
const off = socket.on("data", (payload) => {
  console.log(payload);
});

off(); // 取消订阅
```

### `close()`

```ts
socket.close();
```

- 设置为手动关闭，停止重连；
- 关闭底层 socket；
- 状态变为 `closed`；
- **不会清空已绑定任务**；再次 `connect()` 成功后会自动重新绑定。

### 只读属性

| 属性          | 类型            | 说明                                       |
| ------------- | --------------- | ------------------------------------------ |
| `state`       | `DxSocketState` | 当前状态                                   |
| `isConnected` | `boolean`       | 状态为 `open` 且底层 `readyState === OPEN` |

---

## 事件

| 事件      | payload                                           | 触发时机                       |
| --------- | ------------------------------------------------- | ------------------------------ |
| `state`   | `DxSocketState`                                   | 状态变化                       |
| `open`    | `{ url }`                                         | 连接建立                       |
| `close`   | `{ code?, reason? }`                              | 连接关闭                       |
| `error`   | `unknown`                                         | 底层错误 / 重连上限 / 发送失败 |
| `message` | 原始消息（已尝试 JSON.parse）                     | 每收到一条消息                 |
| `bind`    | 归一化消息 `{ kind: "bind", uuid, status?, raw }` | 绑定相关回包                   |
| `remove`  | `{ kind: "remove", uuid, raw }`                   | 移除相关回包                   |
| `status`  | `{ kind: "status", uuid?, status?, raw }`         | 状态回包                       |
| `data`    | `{ kind: "data", uuid, data, raw }`               | 任务数据                       |
| `system`  | `{ kind: "system", status?, data?, raw }`         | 系统消息                       |

同一个消息会同时触发 `message` 和对应的具体事件。

```ts
socket.on("bind", (msg) => {
  const { uuid, status } = msg as { uuid: string; status?: string };
  console.log(uuid, status);
});

socket.on("data", (msg) => {
  const { uuid, data } = msg as { uuid: string; data: unknown };
  console.log(uuid, data);
});
```

---

## 协议

### 客户端命令

```json
{ "cmd": "bind",   "uuid": "task-001", "lib": "libsoket_demo" }
{ "cmd": "msg",    "uuid": "task-001", "data": { "action": "getData" } }
{ "cmd": "status" }
{ "cmd": "remove", "uuid": "task-001" }
{ "id": "req-1", "cmd": "call", "lib": "chatllm", "symbol": "post_chat", "args": {} }
```

### 服务端回包

```json
{ "type": "realtime", "data": { "action": "bind", "uuid": "task-001", "status": "success" } }
{ "type": "realtime", "data": { "action": "status", "uuid": "task-001", "status": "running" } }
{ "type": "realtime", "data": { "action": "remove", "uuid": "task-001" } }
{ "type": "msg", "uuid": "task-001", "data": { "value": 1 } }
{ "type": "system", "data": { "status": "ready" } }
{ "type": "call", "id": "req-1", "ok": true, "code": 0, "result": { "code": 200 } }
```

### 状态映射

`DxSocket` 会归一化服务端状态：

| 服务端 `status`             | 本地任务状态  |
| --------------------------- | ------------- |
| `success` / `ok` / `bound`  | `bound`       |
| `failed` / `fail` / `error` | `bind_failed` |
| `binding`                   | `binding`     |
| `removing`                  | `removing`    |
| `removed`                   | `removed`     |
| 其他字符串                  | 原样保存      |
| 缺失                        | 不改变        |

`getTaskStatus(uuid)` 返回本地状态；未绑定返回 `"unknown"`。

### uuid 解析优先级

服务端回包中的任务标识按以下顺序取第一个非空字符串：

```text
data.uuid → uuid → data.name → name → taskName
→ data.task_uid → task_uid → data.taskUID → taskUID
```

### 旧协议兼容

以下格式同样能被识别：

```json
{ "action": "bind", "name": "task-001", "taskUID": "uid", "taskStatus": "bound" }
{ "action": "message", "name": "task-001", "data": { "value": 1 } }
{ "taskName": "task-001", "taskData": { "value": 1 } }
{ "action": "remove", "taskName": "task-001" }
```

协议归一化逻辑由 `normalizeServerMessage` 实现，也可以单独导入用于自定义处理：

```ts
import { normalizeServerMessage } from "@funxdata/webdx/dxsoket";

const message = normalizeServerMessage(raw);
// { kind: "bind" | "remove" | "status" | "data" | "system" | "unknown", ... }
```

---

## 重连策略

第 `n` 次重连（从 0 开始）的延迟：

```text
delay = min(maxReconnectDelay, reconnectDelay × reconnectFactor^n)
delay = delay × (1 ± reconnectJitter)
```

默认值下：

| 次数 | 约延迟   |
| ---- | -------- |
| 1    | 0.8–1.2s |
| 2    | 1.2–1.8s |
| 3    | 1.8–2.7s |
| 4    | 2.7–4.1s |
| 5    | 4.1–6.1s |

超过 `maxReconnectAttempts` 后：

- 状态变为 `closed`；
- 触发 `"error"` 事件（`Max reconnect attempts reached`）；
- 不再重连。

### 重连后自动重绑

连接成功后，`DxSocket` 会遍历所有未移除的任务，重新发送：

```json
{ "cmd": "bind", "uuid": "...", "lib": "..." }
```

因此服务端重启后，客户端不需要重新调用 `bind()`。

### 连接超时

`connectTimeout` 内没有触发 `onopen` 时，会关闭当前 socket 并按重连策略处理。

---

## 兼容旧 API

| 旧 API                               | 等价新 API                                 | 说明                     |
| ------------------------------------ | ------------------------------------------ | ------------------------ |
| `bindTask(name, dyn, callback)`      | `bind(name, dyn.lib ?? dyn.uri, callback)` | `dyn` 支持 `lib` / `uri` |
| `taskSendMessage(name, data)`        | `send(name, data)`                         | —                        |
| `removeTask(name)`                   | `remove(name)`                             | —                        |
| `updateTaskCallBack(name, callback)` | —                                          | 更新本地回调，不发送消息 |
| `getTaskStatus(name)`                | —                                          | 返回本地状态             |

```ts
await socket.bindTask(
  "legacy",
  { uri: "libsoket_demo", type: "json", task_uid: "" },
  (data) => console.log(data),
);
```

---

## 示例

### 完整生命周期

```ts
import { DxSocket } from "@funxdata/webdx/dxsoket";

const socket = new DxSocket("ws://127.0.0.1:44944/soket", {
  maxReconnectAttempts: 5,
  reconnectDelay: 1000,
  debug: false,
});

socket.on("open", () => console.log("connected"));
socket.on("close", (event) => console.log("closed", event));
socket.on("error", (error) => console.error("socket error", error));
socket.on("system", (message) => console.log("system", message));

await socket.connect();

await socket.bind("task-001", "libsoket_demo", (data) => {
  console.log("task data", data);
});

await socket.send("task-001", { action: "getData" });
await socket.requestStatus();

console.log(socket.state, socket.isConnected);
console.log(socket.getTaskStatus("task-001"));

await socket.remove("task-001");
socket.close();
```

### 只等待连接，不自动连接

```ts
const socket = new DxSocket(url, { autoConnect: false });

await socket.connect();
```

### 手动控制重连

```ts
const socket = new DxSocket(url, {
  autoReconnect: false,
});

socket.on("close", () => {
  setTimeout(() => socket.connect().catch(console.error), 3000);
});
```

---

## 测试与注入

`DxSocket` 不要求真实网络。仓库使用 `tests/_fake_websocket.ts`：

```ts
import { DxSocket } from "@funxdata/webdx/dxsoket";

class FakeWebSocket {
  static OPEN = 1;
  readyState = 0;
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  sent: string[] = [];
  constructor(readonly url: string) {}
  send(data: string) {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error("not open");
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
}

const socket = new DxSocket("ws://test", {
  webSocket: FakeWebSocket as never,
  autoConnect: false,
  connectTimeout: 0,
  reconnectJitter: 0,
});
```

测试技巧：

- `autoConnect: false` 控制连接时机；
- `connectTimeout: 0` 避免测试中的超时定时器；
- `reconnectJitter: 0` 让重连延迟可预测；
- 通过 `instances` 数组模拟断线与重连；
- 测试结束务必 `socket.close()`，否则 Deno 的 op sanitizer 会报泄漏。

仓库测试：

| 文件                             | 内容                             |
| -------------------------------- | -------------------------------- |
| `tests/socket_protocol_test.ts`  | 新旧协议归一化                   |
| `tests/socket_test.ts`           | 连接、命令、消息、事件、兼容 API |
| `tests/socket_reconnect_test.ts` | 重连、重绑、超时、取消           |

---

## 限制

- `call` 依赖服务端支持 `cmd: "call"`（cyctron ≥ 1.0.8）；旧服务端会返回
  unknown command。
- `timeoutMs = 0` 表示客户端不超时（不发送 `timeout_ms`），与 `DxHttp` 的
  `timeout: 0` 语义一致；负数、`NaN`、`Infinity` 直接抛 `RangeError`。
- cyctron 1.0.21+ 默认只监听 loopback 并校验 token。浏览器 WebSocket 无法
  自定义请求头，需要把 token 放到 URL：`ws://127.0.0.1:44944/soket?token=...`。
- 服务端可能在主循环内同步执行 FFI，长调用会延迟同连接的其他命令。
- 同一连接的 `call` 由 worker 串行执行；`code: -6` 表示 worker 忙。
- `bind()` 默认等待服务端 ack（见 `bindTimeout`）；重连后的自动重绑不阻塞，
  先乐观标记为 `bound`，收到失败 ack 再改为 `bind_failed`。
- `bindTimeout: 0` 可恢复旧行为：发送成功即认为 `bound`，需要确认时监听
  `"bind"` 事件。
- 同一 URL 的多个实例共享一条底层连接（cyctron 单连接限制）；任务表与
  pending 调用彼此独立，最后一个实例 `close()` 时才真正断开。
- 没有离线消息队列：断线期间调用 `send()` 会等待重连，但不会缓存消息。
- `close()` 不清空任务；如果希望彻底丢弃，请重新创建实例。
- 任务状态是本地视图，可能与服务端短暂不一致，以 `"status"` 回包为准。
- 消息必须是 JSON；非 JSON 文本只会触发 `"message"`，不会分发到任务回调。
