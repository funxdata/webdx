import type {
  CallDisconnectPolicy,
  CallOptions,
  CallResult,
  ClientCommand,
  DxSocketState,
  DxSocketType,
  dyncfgType,
  SocketConfig,
  SocketEvent,
  TaskCallback,
  TaskStatus,
  WebSocketConstructor,
} from "./types.ts";
import { normalizeServerMessage } from "./types.ts";
import {
  SharedConnection,
  type SharedConnectionConfig,
  type SharedConnectionSubscriber,
} from "./shared.ts";

const DEFAULT_CONFIG: Required<
  Omit<SocketConfig, "webSocket">
> = {
  maxReconnectAttempts: 5,
  reconnectDelay: 1000,
  maxReconnectDelay: 30000,
  reconnectFactor: 1.5,
  reconnectJitter: 0.2,
  autoReconnect: true,
  autoConnect: true,
  connectTimeout: 10000,
  maxPendingCalls: 1000,
  bindTimeout: 10000,
  debug: false,
};

interface TaskEntry {
  lib: string;
  callback?: TaskCallback;
  status: string;
  /** `bind()` 正在等待服务端 ack。 */
  bindWaiter?: BindWaiter;
}

interface BindWaiter {
  resolve: (status: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PendingCall {
  resolve: (result: CallResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  lib: string;
  symbol: string;
  args: unknown;
  timeoutMs: number;
  /** 绝对超时时间；0 表示不超时。 */
  deadline: number;
  disconnectPolicy: CallDisconnectPolicy;
  /** 断线后等待重连重发的标记。 */
  waitingForReconnect: boolean;
}

/**
 * 面向 webdx 数据交换服务的 WebSocket 客户端。
 *
 * 协议：
 * - 绑定：`bind(uuid, lib)` -> `{ cmd: "bind", uuid, lib }`
 * - 发消息：`send(uuid, data)` -> `{ cmd: "msg", uuid, data }`
 * - 查询状态：`requestStatus()` -> `{ cmd: "status" }`
 * - 移除：`remove(uuid)` -> `{ cmd: "remove", uuid }`
 *
 * 特性：
 * - 断线自动重连（指数退避 + 抖动），重连后自动重新绑定所有任务；
 * - 同一 URL 的多个实例共享一条底层 WebSocket（cyctron 只支持单连接），
 *   任务表与 pending 调用彼此独立；
 * - 同时兼容服务端新旧两种回包格式；
 * - 可注入 WebSocket 实现，便于测试与服务端 / Worker 使用；
 * - 事件订阅：`on("data" | "bind" | "status" | "system" | ...)`。
 */
export class DxSocket implements DxSocketType, SharedConnectionSubscriber {
  private readonly config: Required<Omit<SocketConfig, "webSocket">>;
  private readonly ctor: WebSocketConstructor;
  private connection: SharedConnection;
  private released = false;
  private readonly tasks = new Map<string, TaskEntry>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private callSeq = 0;
  private readonly listeners = new Map<
    SocketEvent,
    Set<(payload: unknown) => void>
  >();

  constructor(readonly url: string, config: SocketConfig = {}) {
    const { webSocket, ...rest } = config;
    this.config = { ...DEFAULT_CONFIG, ...rest };
    assertMaxPendingCalls(this.config.maxPendingCalls);
    assertBindTimeout(this.config.bindTimeout);

    if (webSocket) {
      this.ctor = webSocket;
    } else {
      const native = (globalThis as { WebSocket?: WebSocketConstructor })
        .WebSocket;
      if (!native) {
        throw new Error("WebSocket is not supported in this environment");
      }
      this.ctor = native;
    }

    this.connection = SharedConnection.acquire(
      this.url,
      this.connectionConfig(),
      this.ctor,
      this,
    );

    if (this.config.autoConnect) {
      // 自动连接失败不应产生未处理的 rejection；错误通过 "error" 事件暴露。
      void this.connect().catch(() => {});
    }
  }

  get state(): DxSocketState {
    return this.released ? "closed" : this.connection.state;
  }

  get isConnected(): boolean {
    return !this.released && this.connection.isConnected;
  }

  /** 建立连接；已连接或正在连接时复用同一个 Promise。 */
  async connect(): Promise<void> {
    if (this.released) {
      this.released = false;
      this.connection = SharedConnection.acquire(
        this.url,
        this.connectionConfig(),
        this.ctor,
        this,
      );
    }

    await this.connection.connect();

    // close() 可能在等待连接期间被调用。
    if (this.released) throw new Error("Socket closed");
  }

  // ============ 公共 API ============

  /**
   * 绑定一个任务，并等待服务端 ack。
   *
   * 发送 `{ cmd: "bind", uuid, lib }` 后最多等待 `bindTimeout` 毫秒：
   * - 收到 `success` / `ok` / `bound`：resolve，状态为 `bound`；
   * - 收到失败状态或超时：状态为 `bind_failed` 并 reject；
   * - `bindTimeout: 0`：发送成功即标记 `bound`，不等待 ack（兼容旧行为）。
   */
  async bind(
    uuid: string,
    lib: string,
    callback?: TaskCallback,
  ): Promise<void> {
    if (!uuid) throw new Error("bind requires a non-empty uuid");
    if (!lib) throw new Error("bind requires a non-empty lib");

    await this.ensureConnected();

    // 同一 uuid 的旧 bind 仍在等待 ack 时，先拒绝旧调用。
    const previous = this.tasks.get(uuid)?.bindWaiter;
    if (previous) {
      this.cancelBindWaiter(uuid, previous, "superseded");
    }

    const task: TaskEntry = { lib, callback, status: "binding" };
    this.tasks.set(uuid, task);

    let ackPromise: Promise<void> | null = null;

    if (this.config.bindTimeout > 0) {
      ackPromise = new Promise<void>((resolve, reject) => {
        const waiter: BindWaiter = {
          resolve: () => resolve(),
          reject,
          timer: null,
        };
        waiter.timer = setTimeout(() => {
          if (task.bindWaiter !== waiter) return;
          task.bindWaiter = undefined;
          task.status = "bind_failed";
          reject(
            new Error(
              `bind ${uuid} timed out after ${this.config.bindTimeout}ms`,
            ),
          );
        }, this.config.bindTimeout);
        task.bindWaiter = waiter;
      });
    }

    try {
      this.sendRaw({ cmd: "bind", uuid, lib });
    } catch (error) {
      this.clearBindWaiter(uuid, task);
      task.status = "bind_failed";
      this.emit("error", error);
      throw error;
    }

    if (!ackPromise) {
      task.status = "bound";
      this.emit("bind", { uuid, lib, status: task.status });
      return;
    }

    try {
      await ackPromise;
    } catch (error) {
      // 超时或服务端拒绝：状态已由 waiter / 消息处理更新。
      this.emit("error", error);
      throw error;
    }
  }

  /** 向已绑定的任务发送数据。 */
  async send(uuid: string, data: unknown): Promise<void> {
    if (!this.tasks.has(uuid)) {
      throw new Error(`Task ${uuid} is not bound`);
    }
    await this.ensureConnected();
    this.sendRaw({ cmd: "msg", uuid, data });
  }

  /**
   * 一次请求 → 一次 FFI 调用。
   *
   * 发送 `{ id, cmd: "call", lib, symbol, args }`，按 `id` 等待服务端回包。
   * 服务端业务失败（`ok: false`）也会 resolve，调用方检查 `ok` / `code`。
   * 只有网络断开、发送失败、取消或超时才 reject。
   */
  async call<T = unknown>(
    lib: string,
    symbol: string,
    args: unknown = {},
    options: CallOptions = {},
  ): Promise<CallResult<T>> {
    if (!lib) throw new Error("call requires a non-empty lib");
    if (!symbol) throw new Error("call requires a non-empty symbol");

    const timeoutMs = options.timeoutMs ?? 10000;
    assertCallTimeout(timeoutMs);
    const disconnectPolicy: CallDisconnectPolicy = options.disconnectPolicy ??
      "reject";
    assertDisconnectPolicy(disconnectPolicy);

    const limit = this.config.maxPendingCalls;
    if (limit > 0 && this.pendingCalls.size >= limit) {
      throw new Error(
        `Too many pending calls: ${this.pendingCalls.size} pending, limit ${limit}`,
      );
    }
    const signal = options.signal;
    if (signal?.aborted) {
      throw createAbortError(`call ${lib}.${symbol} aborted`);
    }

    await this.ensureConnected();

    if (signal?.aborted) {
      throw createAbortError(`call ${lib}.${symbol} aborted`);
    }

    const id = `call-${++this.callSeq}-${Date.now().toString(36)}`;
    // 超时按绝对截止时间计算：断线重发不会重置计时。
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;

    return new Promise<CallResult<T>>((resolve, reject) => {
      // 并发调用时，前面的同步检查可能同时通过；这里在真正登记 pending 前
      // 再检查一次，保证上限严格生效。
      if (limit > 0 && this.pendingCalls.size >= limit) {
        reject(
          new Error(
            `Too many pending calls: ${this.pendingCalls.size} pending, limit ${limit}`,
          ),
        );
        return;
      }

      const settleResolve = (result: CallResult) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(result as CallResult<T>);
      };
      const settleReject = (error: Error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      };

      const onAbort = () => {
        const pending = this.pendingCalls.get(id);
        if (!pending) return;
        this.pendingCalls.delete(id);
        if (pending.timer !== null) clearTimeout(pending.timer);
        settleReject(createAbortError(`call ${lib}.${symbol} aborted`));
      };

      const pending: PendingCall = {
        resolve: settleResolve,
        reject: settleReject,
        timer: null,
        lib,
        symbol,
        args,
        timeoutMs,
        deadline,
        disconnectPolicy,
        waitingForReconnect: false,
      };

      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this.pendingCalls.has(id)) return;
          this.pendingCalls.delete(id);
          settleReject(createTimeoutError(lib, symbol, timeoutMs));
        }, timeoutMs);
      }

      this.pendingCalls.set(id, pending);
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        this.sendRaw(buildCallCommand(id, lib, symbol, args, timeoutMs));
      } catch (error) {
        this.pendingCalls.delete(id);
        if (pending.timer !== null) clearTimeout(pending.timer);
        settleReject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  /** 查询服务端任务状态（结果通过 `status` 事件返回）。 */
  async requestStatus(): Promise<void> {
    await this.ensureConnected();
    this.sendRaw({ cmd: "status" });
  }

  /** 移除任务并删除本地绑定。 */
  async remove(uuid: string): Promise<void> {
    const task = this.tasks.get(uuid);
    if (!task) return;

    await this.ensureConnected();
    task.status = "removing";

    try {
      this.sendRaw({ cmd: "remove", uuid });
      this.clearBindWaiter(uuid, task);
      this.tasks.delete(uuid);
      this.emit("remove", { uuid });
    } catch (error) {
      task.status = "error";
      this.emit("error", error);
      throw error;
    }
  }

  /** 订阅事件，返回取消订阅函数。 */
  on(event: SocketEvent, handler: (payload: unknown) => void): () => void {
    let handlers = this.listeners.get(event);
    if (!handlers) {
      handlers = new Set();
      this.listeners.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  }

  /**
   * 关闭连接，停止自动重连。
   *
   * 同一 URL 还有其他实例时，只把当前实例从共享连接上移除；最后一个实例
   * 关闭时才会真正关闭底层 WebSocket。关闭后再次调用 `connect()` 可复用实例。
   */
  close(): void {
    if (this.released) return;

    this.released = true;
    this.rejectPendingCalls(new Error("Socket closed"), true);
    this.emit("close", { code: 1000, reason: "client closed" });
    this.connection.release(this);
  }

  // ============ 兼容旧 API ============

  /** @deprecated 使用 `bind(uuid, lib, callback)`。 */
  bindTask(
    name: string,
    dyn: dyncfgType,
    callback: TaskCallback,
  ): Promise<void> {
    const lib = dyn.lib ?? dyn.uri ?? "";
    if (!lib) {
      return Promise.reject(
        new Error(`Task ${name} requires dyn.lib or dyn.uri`),
      );
    }
    return this.bind(name, lib, callback);
  }

  /** @deprecated 使用 `send(uuid, data)`。 */
  taskSendMessage(name: string, data: unknown): Promise<void> {
    return this.send(name, data);
  }

  /** @deprecated 使用 `remove(uuid)`。 */
  removeTask(name: string): Promise<void> {
    return this.remove(name);
  }

  updateTaskCallBack(name: string, callback: TaskCallback): void {
    const task = this.tasks.get(name);
    if (!task) {
      this.debug(`Task ${name} does not exist`);
      return;
    }
    task.callback = callback;
  }

  getTaskStatus(name: string): TaskStatus {
    return (this.tasks.get(name)?.status as TaskStatus) ?? "unknown";
  }

  // ============ 共享连接回调 ============

  onConnectionState(state: DxSocketState): void {
    this.emit("state", state);
  }

  onConnectionOpen(): void {
    this.emit("open", { url: this.url });
    this.rebindAll();
    this.resendPendingCalls();
  }

  onConnectionClose(event: { code?: number; reason?: string }): void {
    this.rejectPendingCalls(new Error("Socket closed"), false);
    this.emit("close", event);
  }

  onConnectionError(error: unknown): void {
    this.emit("error", error);
  }

  onConnectionMessage(data: unknown): void {
    this.handleMessage({ data });
  }

  // ============ 消息处理 ============

  private handleMessage(event: { data: unknown }): void {
    let raw: unknown = event.data;

    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw);
      } catch {
        // 非 JSON 文本原样投递给 "message" 订阅者。
        this.emit("message", raw);
        return;
      }
    }

    this.emit("message", raw);
    const message = normalizeServerMessage(raw);

    switch (message.kind) {
      case "bind": {
        if (message.uuid) {
          const task = this.tasks.get(message.uuid);
          if (task) {
            const status = mapRemoteStatus(message.status) ?? "bound";
            task.status = status;

            const waiter = task.bindWaiter;
            if (waiter) {
              task.bindWaiter = undefined;
              if (waiter.timer !== null) clearTimeout(waiter.timer);
              if (status === "bind_failed") {
                waiter.reject(
                  new Error(bindFailureMessage(message.uuid, message.raw)),
                );
              } else {
                waiter.resolve(status);
              }
            }
          }
        }
        this.emit("bind", message);
        break;
      }
      case "remove": {
        if (message.uuid) this.tasks.delete(message.uuid);
        this.emit("remove", message);
        break;
      }
      case "status": {
        if (message.uuid) {
          const task = this.tasks.get(message.uuid);
          if (task) {
            task.status = mapRemoteStatus(message.status) ?? task.status;
          }
        }
        this.emit("status", message);
        break;
      }
      case "data": {
        const callback = message.uuid
          ? this.tasks.get(message.uuid)?.callback
          : undefined;
        // 任务回调不应影响其他订阅者：单个回调抛错只上报 error 事件。
        try {
          callback?.(message.data);
        } catch (error) {
          this.emit("error", error);
          this.debug("task callback threw", error);
        }
        this.emit("data", message);
        break;
      }
      case "call": {
        const pending = message.id
          ? this.pendingCalls.get(message.id)
          : undefined;
        if (pending) {
          this.pendingCalls.delete(message.id);
          if (pending.timer !== null) clearTimeout(pending.timer);

          const raw = message.raw as Record<string, unknown>;
          const code = typeof raw.code === "number"
            ? raw.code
            : (raw.ok === true ? 0 : -1);
          pending.resolve({
            ok: raw.ok === true,
            code,
            result: raw.result,
            error: typeof raw.error === "string" ? raw.error : undefined,
            elapsed_ms: typeof raw.elapsed_ms === "number"
              ? raw.elapsed_ms
              : undefined,
          });
        }
        this.emit("call", message);
        break;
      }
      case "system":
        this.emit("system", message);
        break;
      default:
        this.debug("unhandled message", raw);
    }
  }

  // ============ 工具方法 ============

  private connectionConfig(): SharedConnectionConfig {
    const { autoConnect: _autoConnect, ...connectionConfig } = this.config;
    return connectionConfig;
  }

  private async ensureConnected(): Promise<void> {
    if (!this.isConnected) {
      await this.connect();
    }
    if (!this.isConnected) {
      throw new Error("WebSocket is not connected");
    }
  }

  private sendRaw(command: ClientCommand): void {
    this.connection.send(command);
  }

  /** 重连成功后重新绑定所有仍然存在的任务。 */
  private rebindAll(): void {
    for (const [uuid, task] of this.tasks) {
      if (task.status === "removing" || task.status === "removed") continue;
      try {
        this.sendRaw({ cmd: "bind", uuid, lib: task.lib });
        task.status = "bound";
        this.emit("bind", { uuid, lib: task.lib, status: task.status });
      } catch (error) {
        task.status = "bind_failed";
        this.emit("error", error);
      }
    }
  }

  /**
   * 重连成功后重发 `disconnectPolicy: "retry"` 的 pending 调用。
   *
   * 超时按原截止时间继续，不会因为重连而续期；发送失败则保留等待下一次重连。
   */
  private resendPendingCalls(): void {
    for (const [id, pending] of this.pendingCalls) {
      if (!pending.waitingForReconnect) continue;

      if (pending.deadline > 0 && pending.deadline <= Date.now()) {
        this.pendingCalls.delete(id);
        if (pending.timer !== null) clearTimeout(pending.timer);
        pending.reject(
          createTimeoutError(pending.lib, pending.symbol, pending.timeoutMs),
        );
        continue;
      }

      try {
        this.sendRaw(
          buildCallCommand(
            id,
            pending.lib,
            pending.symbol,
            pending.args,
            pending.timeoutMs,
          ),
        );
        pending.waitingForReconnect = false;
      } catch {
        // 连接再次不可用：保留标记，等下一次重连。
      }
    }
  }

  private rejectPendingCalls(error: Error, force = false): void {
    for (const [id, pending] of this.pendingCalls) {
      if (!force) {
        if (pending.disconnectPolicy === "retry") {
          pending.waitingForReconnect = true;
          continue;
        }
        if (pending.disconnectPolicy === "notify") {
          pending.waitingForReconnect = true;
          this.emit("call-disconnect", {
            id,
            lib: pending.lib,
            symbol: pending.symbol,
            error,
          });
          continue;
        }
      }

      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingCalls.delete(id);
    }
  }

  private clearBindWaiter(uuid: string, task: TaskEntry): void {
    const waiter = task.bindWaiter;
    if (!waiter) return;
    task.bindWaiter = undefined;
    if (waiter.timer !== null) clearTimeout(waiter.timer);
    waiter.reject(new Error(`bind ${uuid} cancelled`));
  }

  private cancelBindWaiter(
    uuid: string,
    waiter: BindWaiter,
    reason: string,
  ): void {
    const task = this.tasks.get(uuid);
    if (task?.bindWaiter === waiter) {
      task.bindWaiter = undefined;
    }
    if (waiter.timer !== null) clearTimeout(waiter.timer);
    waiter.reject(new Error(`bind ${uuid} ${reason}`));
  }

  private emit(event: SocketEvent, payload: unknown): void {
    const handlers = this.listeners.get(event);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      try {
        handler(payload);
      } catch (error) {
        this.debug(`listener for "${event}" threw`, error);
      }
    }
  }

  private debug(...args: unknown[]): void {
    if (this.config.debug) {
      console.log("[DxSocket]", ...args);
    }
  }
}

function mapRemoteStatus(status?: string): string | undefined {
  if (!status) return undefined;
  switch (status) {
    case "success":
    case "ok":
    case "bound":
    case "running":
      return "bound";
    case "failed":
    case "fail":
    case "error":
      return "bind_failed";
    default:
      return status;
  }
}

/** 构造 `call` 命令；`timeoutMs = 0` 时不发送 `timeout_ms`（表示不超时）。 */
function buildCallCommand(
  id: string,
  lib: string,
  symbol: string,
  args: unknown,
  timeoutMs: number,
): ClientCommand {
  return timeoutMs > 0
    ? { id, cmd: "call", lib, symbol, args, timeout_ms: timeoutMs }
    : { id, cmd: "call", lib, symbol, args };
}

function assertCallTimeout(timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(
      `timeoutMs must be a finite non-negative number, got ${timeoutMs}; 0 disables the timeout`,
    );
  }
}

function assertDisconnectPolicy(policy: string): void {
  if (
    policy !== "reject" && policy !== "retry" && policy !== "notify"
  ) {
    throw new RangeError(
      `disconnectPolicy must be "reject", "retry" or "notify", got ${policy}`,
    );
  }
}

function assertMaxPendingCalls(limit: number): void {
  if (!Number.isFinite(limit) || limit < 0) {
    throw new RangeError(
      `maxPendingCalls must be a finite non-negative number, got ${limit}; 0 disables the limit`,
    );
  }
}

function assertBindTimeout(timeout: number): void {
  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new RangeError(
      `bindTimeout must be a finite non-negative number, got ${timeout}; 0 disables waiting for ack`,
    );
  }
}

/**
 * 构造 bind 失败错误信息。
 *
 * cyctron 1.0.24+ 在失败回包中提供 `error`（机器码）与 `message`（可读说明）；
 * 旧服务端只有 `status: "failed"`，此时退化为通用信息。
 */
function bindFailureMessage(uuid: string, raw: unknown): string {
  const record = typeof raw === "object" && raw !== null
    ? raw as Record<string, unknown>
    : {};
  const data = typeof record.data === "object" && record.data !== null
    ? record.data as Record<string, unknown>
    : record;
  const code = typeof data.error === "string" ? data.error : undefined;
  const detail = typeof data.message === "string" ? data.message : undefined;

  if (!code) return `bind ${uuid} failed`;
  return `bind ${uuid} failed (${code}${detail ? `: ${detail}` : ""})`;
}

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function createTimeoutError(
  lib: string,
  symbol: string,
  timeoutMs: number,
): Error {
  return new Error(
    `call ${lib}.${symbol} timed out after ${timeoutMs}ms`,
  );
}
