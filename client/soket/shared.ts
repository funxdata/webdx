import type {
  ClientCommand,
  DxSocketState,
  SocketConfig,
  WebSocketConstructor,
  WebSocketLike,
} from "./types.ts";

const WS_OPEN = 1;

/** 共享连接使用的归一化配置。 */
export type SharedConnectionConfig = Required<
  Omit<SocketConfig, "webSocket" | "autoConnect">
>;

/** 共享连接的订阅者（一个 `DxSocket` 实例）。 */
export interface SharedConnectionSubscriber {
  onConnectionState(state: DxSocketState): void;
  onConnectionOpen(): void;
  onConnectionClose(event: { code?: number; reason?: string }): void;
  onConnectionError(error: unknown): void;
  onConnectionMessage(data: unknown): void;
}

/**
 * 同一 URL 的 `DxSocket` 共享的底层 WebSocket 连接。
 *
 * cyctron 只维护一个全局 WebSocket 连接（后连接会覆盖前一个），因此多个
 * `DxSocket` 实例直接各连一次会互相顶掉。这里按 URL 复用同一个连接：
 *
 * - 每个实例的任务表与 pending 调用仍然独立；
 * - 连接、重连、状态由共享连接统一管理，并向所有实例广播；
 * - 引用计数归零时关闭底层连接并从注册表移除。
 */
export class SharedConnection {
  private static readonly registry = new Map<string, SharedConnection>();

  /** 获取（或创建）某个 URL 的共享连接，并登记订阅者。 */
  static acquire(
    url: string,
    config: SharedConnectionConfig,
    ctor: WebSocketConstructor,
    subscriber: SharedConnectionSubscriber,
  ): SharedConnection {
    let connection = SharedConnection.registry.get(url);
    if (!connection) {
      connection = new SharedConnection(url, config, ctor);
      SharedConnection.registry.set(url, connection);
    } else if (connection.ctor !== ctor) {
      throw new Error(
        `DxSocket ${url} is already using a different WebSocket constructor; ` +
          "all instances sharing a URL must pass the same `webSocket`",
      );
    }
    connection.subscribers.add(subscriber);
    return connection;
  }

  /**
   * 销毁共享连接（仅供测试清理）。
   *
   * 传入 `url` 时只清理该 URL，避免并行执行的测试文件互相影响；
   * 不广播 close，避免产生未处理的回调。
   */
  static reset(url?: string): void {
    const targets = url
      ? [SharedConnection.registry.get(url)]
      : [...SharedConnection.registry.values()];
    for (const connection of targets) {
      connection?.destroy();
    }
    if (url) {
      SharedConnection.registry.delete(url);
    } else {
      SharedConnection.registry.clear();
    }
  }

  readonly subscribers = new Set<SharedConnectionSubscriber>();
  private socket: WebSocketLike | null = null;
  private currentState: DxSocketState = "idle";
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectPromise: Promise<void> | null = null;
  private connectResolve: (() => void) | null = null;
  private connectReject: ((err: Error) => void) | null = null;
  private disposed = false;
  private readonly stateWaiters = new Set<(state: DxSocketState) => void>();

  private constructor(
    readonly url: string,
    private readonly config: SharedConnectionConfig,
    private readonly ctor: WebSocketConstructor,
  ) {}

  get state(): DxSocketState {
    return this.currentState;
  }

  get isConnected(): boolean {
    return this.currentState === "open" &&
      this.socket !== null &&
      this.socket.readyState === WS_OPEN;
  }

  /** 建立连接；已连接或正在连接时复用同一个 Promise。 */
  async connect(): Promise<void> {
    if (this.disposed) {
      throw new Error("Shared connection is closed");
    }
    if (this.isConnected) return;

    // 已经排期重连时，等待既有重连完成，避免创建第二个 socket。
    if (this.currentState === "reconnecting" && this.reconnectTimer !== null) {
      await this.waitForOpenOrClosed();
      if (!this.isConnected) {
        throw new Error("WebSocket is not connected");
      }
      return;
    }

    if (!this.connectPromise) {
      this.connectPromise = new Promise<void>((resolve, reject) => {
        this.connectResolve = resolve;
        this.connectReject = reject;
        this.open();
      });
    }

    await this.connectPromise;
  }

  /** 发送命令；连接不可用时抛错。 */
  send(command: ClientCommand): void {
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      throw new Error("WebSocket is not connected");
    }
    const payload = JSON.stringify(command);
    this.debug("send", payload);
    this.socket.send(payload);
  }

  /** 移除订阅者；最后一个订阅者离开时关闭底层连接。 */
  release(subscriber: SharedConnectionSubscriber): void {
    this.subscribers.delete(subscriber);
    if (this.subscribers.size === 0) {
      this.destroy();
    }
  }

  private destroy(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.clearReconnectTimer();
    this.clearConnectTimer();

    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, "client closed");
      } catch {
        // 忽略关闭时的底层异常。
      }
    }

    this.settleConnect(new Error("Socket closed"));
    this.subscribers.clear();
    this.currentState = "closed";
    for (const waiter of [...this.stateWaiters]) waiter("closed");
    this.stateWaiters.clear();
    SharedConnection.registry.delete(this.url);
  }

  // ============ 连接管理 ============

  private open(): void {
    if (this.disposed) return;

    this.clearConnectTimer();
    this.setState(
      this.reconnectAttempts > 0 ? "reconnecting" : "connecting",
    );

    let socket: WebSocketLike;
    try {
      socket = new this.ctor(this.url);
    } catch (error) {
      this.handleOpenFailure(error);
      return;
    }

    this.socket = socket;
    socket.onopen = () => this.handleOpen(socket);
    socket.onmessage = (event) => this.handleMessage(event);
    socket.onclose = (event) => this.handleClose(socket, event);
    socket.onerror = (event) => this.broadcastError(event);

    if (this.config.connectTimeout > 0) {
      this.connectTimer = setTimeout(() => {
        this.connectTimer = null;
        if (this.socket !== socket || this.currentState === "open") return;
        this.debug("connect timeout");
        try {
          socket.close(4000, "connect timeout");
        } catch {
          // 忽略底层异常。
        }
        this.handleClose(socket, { code: 4000, reason: "connect timeout" });
      }, this.config.connectTimeout);
    }
  }

  private handleOpen(socket: WebSocketLike): void {
    if (this.socket !== socket || this.disposed) return;

    this.clearConnectTimer();
    this.reconnectAttempts = 0;
    this.setState("open");
    this.settleConnect();
    for (const subscriber of [...this.subscribers]) {
      subscriber.onConnectionOpen();
    }
  }

  private handleClose(
    socket: WebSocketLike,
    event: { code?: number; reason?: string },
  ): void {
    if (this.socket !== socket || this.disposed) return;

    this.socket = null;
    this.clearConnectTimer();
    for (const subscriber of [...this.subscribers]) {
      subscriber.onConnectionClose(event);
    }

    this.settleConnect(
      new Error(
        `Socket closed before open (code ${event.code ?? "unknown"})`,
      ),
    );

    if (this.config.autoReconnect) {
      this.scheduleReconnect();
    } else {
      this.setState("closed");
    }
  }

  private handleOpenFailure(error: unknown): void {
    this.broadcastError(error);
    this.settleConnect(
      error instanceof Error ? error : new Error(String(error)),
    );
    if (this.config.autoReconnect) {
      this.scheduleReconnect();
    } else {
      this.setState("closed");
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;

    if (this.reconnectAttempts >= this.config.maxReconnectAttempts) {
      const error = new Error(
        `Max reconnect attempts reached (${this.config.maxReconnectAttempts})`,
      );
      this.setState("closed");
      this.broadcastError(error);
      this.settleConnect(error);
      return;
    }

    const delay = this.nextReconnectDelay();
    this.reconnectAttempts += 1;
    this.setState("reconnecting");
    this.debug(
      `reconnect ${this.reconnectAttempts}/${this.config.maxReconnectAttempts} in ${delay}ms`,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private nextReconnectDelay(): number {
    const attempt = this.reconnectAttempts;
    const base = Math.min(
      this.config.maxReconnectDelay,
      this.config.reconnectDelay *
        Math.pow(this.config.reconnectFactor, attempt),
    );
    const jitter = this.config.reconnectJitter;
    const factor = jitter > 0 ? 1 + (Math.random() * 2 - 1) * jitter : 1;
    return Math.max(0, Math.round(base * factor));
  }

  // ============ 消息与状态 ============

  private handleMessage(event: { data: unknown }): void {
    if (this.disposed) return;
    for (const subscriber of [...this.subscribers]) {
      subscriber.onConnectionMessage(event.data);
    }
  }

  private broadcastError(error: unknown): void {
    for (const subscriber of [...this.subscribers]) {
      subscriber.onConnectionError(error);
    }
  }

  private waitForOpenOrClosed(): Promise<void> {
    if (this.currentState === "open" || this.currentState === "closed") {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      const check = (state: DxSocketState) => {
        if (state === "open" || state === "closed") {
          this.stateWaiters.delete(check);
          resolve();
        }
      };
      this.stateWaiters.add(check);
    });
  }

  private settleConnect(error?: Error): void {
    const resolve = this.connectResolve;
    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    this.connectPromise = null;

    if (error) reject?.(error);
    else resolve?.();
  }

  private setState(state: DxSocketState): void {
    if (this.currentState === state) return;
    this.currentState = state;
    for (const subscriber of [...this.subscribers]) {
      subscriber.onConnectionState(state);
    }
    for (const waiter of [...this.stateWaiters]) waiter(state);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private debug(...args: unknown[]): void {
    if (this.config.debug) {
      console.log("[DxSocket]", ...args);
    }
  }
}
