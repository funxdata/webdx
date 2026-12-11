import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  DxSocket,
  type SocketConfig,
  type WebSocketConstructor,
} from "../client/dxsoket.ts";
import { SharedConnection } from "../client/soket/shared.ts";
import {
  FakeWebSocket,
  FakeWebSocketCtor,
  waitFor,
} from "./_fake_websocket.ts";

const TEST_URL = "ws://test/lifecycle";

function createSocket(config: Partial<SocketConfig> = {}): DxSocket {
  FakeWebSocket.reset();
  SharedConnection.reset(TEST_URL);
  return new DxSocket(TEST_URL, {
    autoConnect: false,
    connectTimeout: 0,
    reconnectDelay: 5,
    reconnectJitter: 0,
    webSocket: FakeWebSocketCtor,
    ...config,
  });
}

async function openSocket(socket: DxSocket): Promise<FakeWebSocket> {
  const connecting = socket.connect();
  const ws = FakeWebSocket.last;
  ws.open();
  await connecting;
  return ws;
}

/* =========================
   bind 等待服务端 ack
========================= */

Deno.test("bind: 收到 success ack 后 resolve 并标记 bound", async () => {
  const socket = createSocket({ bindTimeout: 200 });

  try {
    const ws = await openSocket(socket);
    const binding = socket.bind("task-1", "lib-1");

    await waitFor(() => ws.commands().length > 0);
    assertEquals(socket.getTaskStatus("task-1"), "binding");

    ws.receive({
      type: "realtime",
      data: { action: "bind", uuid: "task-1", status: "success" },
    });

    await binding;
    assertEquals(socket.getTaskStatus("task-1"), "bound");
  } finally {
    socket.close();
  }
});

Deno.test("bind: 服务端 failed ack 时 reject 并标记 bind_failed", async () => {
  const socket = createSocket({ bindTimeout: 200 });

  try {
    const ws = await openSocket(socket);
    const binding = socket.bind("task-1", "lib-1");

    await waitFor(() => ws.commands().length > 0);
    ws.receive({
      type: "realtime",
      data: {
        action: "bind",
        uuid: "task-1",
        status: "failed",
        error: "missing_process_init",
        message: "library does not export process_init",
      },
    });

    await assertRejects(() => binding, Error, "missing_process_init");
    assertEquals(socket.getTaskStatus("task-1"), "bind_failed");
  } finally {
    socket.close();
  }
});

Deno.test("bind: 超时后 reject 并标记 bind_failed", async () => {
  const socket = createSocket({ bindTimeout: 20 });

  try {
    await openSocket(socket);
    await assertRejects(
      () => socket.bind("task-1", "lib-1"),
      Error,
      "timed out",
    );
    assertEquals(socket.getTaskStatus("task-1"), "bind_failed");
  } finally {
    socket.close();
  }
});

Deno.test("bind: 同一 uuid 重复 bind 会拒绝旧调用", async () => {
  const socket = createSocket({ bindTimeout: 200 });

  try {
    const ws = await openSocket(socket);
    const first = socket.bind("task-1", "lib-1");
    const firstRejected = assertRejects(() => first, Error, "superseded");

    await waitFor(() => ws.commands().length === 1);

    const second = socket.bind("task-1", "lib-2");
    await firstRejected;

    await waitFor(() => ws.commands().length === 2);
    ws.receive({
      type: "realtime",
      data: { action: "bind", uuid: "task-1", status: "success" },
    });

    await second;
    assertEquals(socket.getTaskStatus("task-1"), "bound");
  } finally {
    socket.close();
  }
});

/* =========================
   pending 上限
========================= */

Deno.test("call: 超过 maxPendingCalls 时立即 reject", async () => {
  const socket = createSocket({ maxPendingCalls: 1 });

  try {
    const ws = await openSocket(socket);
    const first = socket.call("lib", "sym", {}, { timeoutMs: 1000 });

    await waitFor(() => ws.commands().length === 1);
    const sent = ws.commands()[0];

    await assertRejects(
      () => socket.call("lib", "sym", {}, { timeoutMs: 1000 }),
      Error,
      "Too many pending calls",
    );

    ws.receive({
      type: "call",
      id: sent.id,
      ok: true,
      code: 0,
      result: { ok: 1 },
    });
    const result = await first;
    assertEquals(result.ok, true);

    // 释放后又可以发起新的 call。
    const again = socket.call("lib", "sym", {}, { timeoutMs: 1000 });
    await waitFor(() => ws.commands().length === 2);
    ws.receive({
      type: "call",
      id: ws.commands()[1].id,
      ok: true,
      code: 0,
    });
    assertEquals((await again).ok, true);
  } finally {
    socket.close();
  }
});

Deno.test("call: 并发调用也会严格受 maxPendingCalls 限制", async () => {
  const socket = createSocket({ maxPendingCalls: 1 });

  try {
    const ws = await openSocket(socket);
    const first = socket.call("lib", "sym", {}, { timeoutMs: 1000 });
    const second = socket.call("lib", "sym", {}, { timeoutMs: 1000 });
    const secondRejected = assertRejects(
      () => second,
      Error,
      "Too many pending calls",
    );

    await secondRejected;
    await waitFor(() => ws.commands().length === 1);

    ws.receive({
      type: "call",
      id: ws.commands()[0].id,
      ok: true,
      code: 0,
    });
    assertEquals((await first).ok, true);
  } finally {
    socket.close();
  }
});

Deno.test("call: maxPendingCalls 非法配置立即报错", () => {
  assertThrows(
    () =>
      new DxSocket(TEST_URL, {
        webSocket: FakeWebSocketCtor,
        autoConnect: false,
        maxPendingCalls: -1,
      }),
    RangeError,
    "maxPendingCalls",
  );
});

/* =========================
   多实例共享连接
========================= */

function createSharedInstance(): DxSocket {
  return new DxSocket(TEST_URL, {
    autoConnect: false,
    connectTimeout: 0,
    reconnectDelay: 5,
    reconnectJitter: 0,
    webSocket: FakeWebSocketCtor,
    bindTimeout: 0,
  });
}

Deno.test("多实例: 同 URL 只创建一个 WebSocket 并广播消息", async () => {
  FakeWebSocket.reset();
  SharedConnection.reset(TEST_URL);
  const a = createSharedInstance();
  const b = createSharedInstance();

  try {
    const connecting = a.connect();
    assertEquals(FakeWebSocket.instances.length, 1);
    FakeWebSocket.last.open();
    await connecting;

    await b.connect();
    // b 复用 a 的连接，不会新建 socket。
    assertEquals(FakeWebSocket.instances.length, 1);
    assertEquals(b.isConnected, true);

    const seen: unknown[] = [];
    b.on("data", (payload) => seen.push(payload));

    FakeWebSocket.last.receive({
      type: "msg",
      uuid: "u1",
      data: { value: 1 },
    });
    assertEquals(seen.length, 1);
  } finally {
    a.close();
    b.close();
  }

  // 最后一个实例关闭后才真正关闭底层连接。
  assertEquals(FakeWebSocket.last.closed?.code, 1000);
});

Deno.test("多实例: 关闭一个实例不影响其他实例", async () => {
  FakeWebSocket.reset();
  SharedConnection.reset(TEST_URL);
  const a = createSharedInstance();
  const b = createSharedInstance();

  try {
    const connecting = a.connect();
    FakeWebSocket.last.open();
    await connecting;
    await b.connect();

    a.close();
    assertEquals(b.isConnected, true);
    assertEquals(FakeWebSocket.last.closed, null);

    // b 仍然可以收发。
    const result = b.call("lib", "sym", {}, { timeoutMs: 1000 });
    await waitFor(() => FakeWebSocket.last.commands().length === 1);
    const sent = FakeWebSocket.last.commands()[0];
    FakeWebSocket.last.receive({
      type: "call",
      id: sent.id,
      ok: true,
      code: 0,
    });
    assertEquals((await result).ok, true);
  } finally {
    a.close();
    b.close();
  }
});

Deno.test("多实例: 任务表与回调彼此独立", async () => {
  FakeWebSocket.reset();
  SharedConnection.reset(TEST_URL);
  const a = createSharedInstance();
  const b = createSharedInstance();

  try {
    const connecting = a.connect();
    const ws = FakeWebSocket.last;
    ws.open();
    await connecting;
    await b.connect();

    const dataA: unknown[] = [];
    const dataB: unknown[] = [];
    await a.bind("task-a", "lib-a", (data) => dataA.push(data));
    await b.bind("task-b", "lib-b", (data) => dataB.push(data));

    ws.receive({ type: "msg", uuid: "task-a", data: { from: "a" } });
    assertEquals(dataA, [{ from: "a" }]);
    assertEquals(dataB, []);

    ws.receive({ type: "msg", uuid: "task-b", data: { from: "b" } });
    assertEquals(dataB, [{ from: "b" }]);
    assertEquals(a.getTaskStatus("task-b"), "unknown");
    assertEquals(b.getTaskStatus("task-a"), "unknown");
  } finally {
    a.close();
    b.close();
  }
});

Deno.test("多实例: 同 URL 使用不同 WebSocket 构造器时报错", () => {
  FakeWebSocket.reset();
  SharedConnection.reset(TEST_URL);
  const a = createSharedInstance();

  try {
    assertThrows(
      () =>
        new DxSocket(TEST_URL, {
          webSocket: class OtherWebSocket {} as unknown as WebSocketConstructor,
          autoConnect: false,
        }),
      Error,
      "different WebSocket constructor",
    );
  } finally {
    a.close();
  }
});
