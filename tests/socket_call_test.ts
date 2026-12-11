import { assertEquals, assertRejects } from "@std/assert";
import { SharedConnection } from "../client/soket/shared.ts";
import { DxSocket } from "../client/dxsoket.ts";
import {
  FakeWebSocket,
  FakeWebSocketCtor,
  waitFor,
} from "./_fake_websocket.ts";

function createSocket(): DxSocket {
  FakeWebSocket.reset();
  SharedConnection.reset("ws://test/socket_call");
  FakeWebSocket.reset();
  return new DxSocket("ws://test/socket_call", {
    webSocket: FakeWebSocketCtor,
    autoConnect: false,
    connectTimeout: 0,
    reconnectDelay: 5,
    reconnectJitter: 0,
  });
}

async function openSocket(socket: DxSocket): Promise<void> {
  const connecting = socket.connect();
  FakeWebSocket.last.open();
  await connecting;
}

Deno.test("call 发送命令并按 id 解析结果", async () => {
  const socket = createSocket();
  await openSocket(socket);

  const pending = socket.call("chatllm", "post_dialogue_list", { page: 1 });
  await waitFor(() => FakeWebSocket.last.sent.length > 0);
  const sent = FakeWebSocket.last.commands().at(-1)!;
  assertEquals(sent.cmd, "call");
  assertEquals(sent.lib, "chatllm");
  assertEquals(sent.symbol, "post_dialogue_list");
  assertEquals(sent.args, { page: 1 });
  assertEquals(typeof sent.id, "string");

  FakeWebSocket.last.receive({
    type: "call",
    id: sent.id,
    ok: true,
    code: 0,
    elapsed_ms: 3,
    result: { code: 200, data: { list: [] } },
  });

  const result = await pending;
  assertEquals(result.ok, true);
  assertEquals(result.code, 0);
  assertEquals(result.result, { code: 200, data: { list: [] } });
  socket.close();
});

Deno.test("call 业务失败仍 resolve", async () => {
  const socket = createSocket();
  await openSocket(socket);

  const pending = socket.call("bad", "post_x", {});
  await waitFor(() => FakeWebSocket.last.sent.length > 0);
  const sent = FakeWebSocket.last.commands().at(-1)!;
  FakeWebSocket.last.receive({
    type: "call",
    id: sent.id,
    ok: false,
    code: -5,
    error: "Invalid lib or symbol",
  });

  const result = await pending;
  assertEquals(result.ok, false);
  assertEquals(result.code, -5);
  assertEquals(result.error, "Invalid lib or symbol");
  socket.close();
});

Deno.test("call 超时 reject", async () => {
  const socket = createSocket();
  await openSocket(socket);

  await assertRejects(
    () => socket.call("chatllm", "post_chat", {}, { timeoutMs: 10 }),
    Error,
    "timed out",
  );
  socket.close();
});

Deno.test("连接断开时 reject 未完成的 call", async () => {
  const socket = createSocket();
  await openSocket(socket);

  const pending = socket.call("chatllm", "post_chat", {});
  await waitFor(() => FakeWebSocket.last.sent.length > 0);
  FakeWebSocket.last.serverClose();

  await assertRejects(() => pending, Error, "Socket closed");
  socket.close();
});

Deno.test("call 在未连接时自动连接", async () => {
  const socket = createSocket();
  const pending = socket.call("chatllm", "post_dialogue_list", {});
  await waitFor(() => FakeWebSocket.instances.length > 0);
  FakeWebSocket.last.open();
  await waitFor(() => FakeWebSocket.last.sent.length > 0);

  const sent = FakeWebSocket.last.commands().at(-1)!;
  FakeWebSocket.last.receive({
    type: "call",
    id: sent.id,
    ok: true,
    code: 0,
    result: { code: 200 },
  });

  const result = await pending;
  assertEquals(result.ok, true);
  socket.close();
});

Deno.test("call 可被外部 AbortSignal 取消", async () => {
  const socket = createSocket();
  await openSocket(socket);

  const controller = new AbortController();
  const pending = socket.call("chatllm", "post_chat", {
    prompt: "hi",
  }, { signal: controller.signal });

  await waitFor(() => FakeWebSocket.last.sent.length > 0);
  controller.abort();

  const error = await assertRejects(() => pending);
  assertEquals((error as Error).name, "AbortError");
  // pending 已清理：随后关闭连接不应再次 reject（也不应抛未处理异常）。
  socket.close();
});

Deno.test("call 使用已经 aborted 的 signal 立即 reject", async () => {
  const socket = createSocket();
  await openSocket(socket);

  const controller = new AbortController();
  controller.abort();

  const error = await assertRejects(
    () =>
      socket.call("chatllm", "post_chat", {}, { signal: controller.signal }),
  );
  assertEquals((error as Error).name, "AbortError");
  // 已经 aborted 时不应发出命令。
  assertEquals(FakeWebSocket.last.sent.length, 0);

  socket.close();
});

Deno.test("call 校验 timeoutMs：负数 / NaN / Infinity", async () => {
  const socket = createSocket();
  await openSocket(socket);

  for (const timeoutMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assertRejects(
      () => socket.call("lib", "sym", {}, { timeoutMs }),
      RangeError,
      "non-negative",
    );
  }

  socket.close();
});

Deno.test("call timeoutMs=0 表示不超时且不发送 timeout_ms", async () => {
  const socket = createSocket();
  await openSocket(socket);

  const pending = socket.call("lib", "sym", {}, { timeoutMs: 0 });
  await waitFor(() => FakeWebSocket.last.sent.length > 0);

  const sent = FakeWebSocket.last.commands().at(-1)!;
  assertEquals("timeout_ms" in sent, false);

  await new Promise((resolve) => setTimeout(resolve, 20));
  FakeWebSocket.last.receive({
    type: "call",
    id: sent.id,
    ok: true,
    code: 0,
    result: { code: 200 },
  });

  const result = await pending;
  assertEquals(result.ok, true);
  socket.close();
});

Deno.test("call 校验 disconnectPolicy 非法值", async () => {
  const socket = createSocket();
  await openSocket(socket);

  await assertRejects(
    () =>
      socket.call("lib", "sym", {}, {
        disconnectPolicy: "explode" as "reject",
      }),
    RangeError,
    "disconnectPolicy",
  );

  socket.close();
});

Deno.test("call disconnectPolicy=retry：重连后按原 id 重发", async () => {
  const socket = createSocket();
  await openSocket(socket);

  const pending = socket.call("lib", "sym", { a: 1 }, {
    disconnectPolicy: "retry",
    timeoutMs: 2000,
  });
  await waitFor(() => FakeWebSocket.last.sent.length > 0);
  const id = FakeWebSocket.last.commands().at(-1)!.id as string;

  FakeWebSocket.last.serverClose();

  await waitFor(() => FakeWebSocket.instances.length > 1);
  FakeWebSocket.last.open();
  await waitFor(() =>
    FakeWebSocket.last.commands().some((cmd) => cmd.cmd === "call")
  );

  const resent = FakeWebSocket.last.commands().find((cmd) =>
    cmd.cmd === "call"
  )!;
  assertEquals(resent.id, id);
  assertEquals(resent.args, { a: 1 });

  FakeWebSocket.last.receive({
    type: "call",
    id,
    ok: true,
    code: 0,
    result: { ok: 1 },
  });

  const result = await pending;
  assertEquals(result.ok, true);
  assertEquals(result.result, { ok: 1 });
  socket.close();
});

Deno.test("call disconnectPolicy=notify：断线触发事件且 pending 保留", async () => {
  const socket = createSocket();
  await openSocket(socket);

  const events: Array<Record<string, unknown>> = [];
  socket.on("call-disconnect", (payload) => {
    events.push(payload as Record<string, unknown>);
  });

  const pending = socket.call("lib", "sym", {}, {
    disconnectPolicy: "notify",
    timeoutMs: 2000,
  });
  await waitFor(() => FakeWebSocket.last.sent.length > 0);
  const id = FakeWebSocket.last.commands().at(-1)!.id as string;

  FakeWebSocket.last.serverClose();

  await waitFor(() => events.length === 1);
  assertEquals(events[0].id, id);
  assertEquals(events[0].lib, "lib");
  assertEquals(events[0].symbol, "sym");

  await waitFor(() => FakeWebSocket.instances.length > 1);
  FakeWebSocket.last.open();
  FakeWebSocket.last.receive({
    type: "call",
    id,
    ok: true,
    code: 0,
    result: { ok: 1 },
  });

  const result = await pending;
  assertEquals(result.ok, true);
  socket.close();
});

Deno.test("call disconnectPolicy=retry：close 时仍强制 reject", async () => {
  const socket = createSocket();
  await openSocket(socket);

  const pending = socket.call("lib", "sym", {}, {
    disconnectPolicy: "retry",
    timeoutMs: 2000,
  });
  await waitFor(() => FakeWebSocket.last.sent.length > 0);

  socket.close();

  await assertRejects(() => pending, Error, "Socket closed");
});
