// 真实 cyctron 集成测试（默认忽略）。
//
// 前置：
//   cd .dytes && ./cyctron.exe start -port 44945
//   .dytes/libary 下需要有 libary_demo / sse_demo / soket_demo 插件
//
// 运行：
//   CYCTRON_URL=http://127.0.0.1:44945 deno test --allow-net --allow-env \
//     tests/cyctron_socket_test.ts
import { assert, assertEquals } from "@std/assert";
import { DxSocket } from "../client/dxsoket.ts";
import { DxHttp } from "../client/dxhttp.ts";
import { DxSse } from "../client/dxsse.ts";

const HTTP_URL = Deno.env.get("CYCTRON_URL");
const enabled = Boolean(HTTP_URL);
const WS_URL = HTTP_URL
  ? `${HTTP_URL.replace(/^http/, "ws").replace(/\/+$/, "")}/soket`
  : "ws://127.0.0.1:44944/soket";

function createSocket(): DxSocket {
  return new DxSocket(WS_URL, {
    autoConnect: false,
    reconnectJitter: 0,
    bindTimeout: 5000,
  });
}

Deno.test({
  name: "cyctron: bind 等待服务端 ack 并成功（requires CYCTRON_URL）",
  ignore: !enabled,
  fn: async () => {
    const socket = createSocket();
    try {
      await socket.connect();
      await socket.bind("webdx-bind-test", "soket_demo");
      assertEquals(socket.getTaskStatus("webdx-bind-test"), "bound");
      await socket.remove("webdx-bind-test");
    } finally {
      socket.close();
    }
  },
});

Deno.test({
  name: "cyctron: call 调用 libary_demo 返回结果（requires CYCTRON_URL）",
  ignore: !enabled,
  fn: async () => {
    const socket = createSocket();
    try {
      await socket.connect();
      const result = await socket.call(
        "libary_demo",
        "post_test",
        { name: "webdx", type: "test" },
        { timeoutMs: 5000 },
      );

      assertEquals(result.ok, true);
      assertEquals(result.code, 0);
      const body = result.result as Record<string, unknown>;
      assertEquals(body.ok, true);
      assert(typeof body.id === "number");
    } finally {
      socket.close();
    }
  },
});

Deno.test({
  name: "cyctron: 两个实例共享一条连接且互不影响（requires CYCTRON_URL）",
  ignore: !enabled,
  fn: async () => {
    const a = createSocket();
    const b = createSocket();
    try {
      await a.connect();
      await b.connect();

      await a.bind("webdx-shared-a", "soket_demo");
      await b.bind("webdx-shared-b", "soket_demo");
      assertEquals(a.getTaskStatus("webdx-shared-a"), "bound");
      assertEquals(b.getTaskStatus("webdx-shared-b"), "bound");

      a.close();

      // a 关闭后 b 仍可调用。
      const result = await b.call(
        "libary_demo",
        "post_test",
        { name: "shared", type: "test" },
        { timeoutMs: 5000 },
      );
      assertEquals(result.ok, true);

      await b.remove("webdx-shared-b");
    } finally {
      a.close();
      b.close();
    }
  },
});

Deno.test({
  name: "cyctron: HTTP params 与 fragment 同时存在（requires CYCTRON_URL）",
  ignore: !enabled,
  fn: async () => {
    const client = new DxHttp({ baseURL: HTTP_URL, timeout: 5000 });
    const res = await client.get("/libary_demo#section", {
      params: { name: "webdx-fragment", type: "test" },
      headers: { "FFI-Symbol": "test" },
    });

    assertEquals(res.status, 200);
    const body = res.data as Record<string, unknown>;
    assertEquals(body.ok, true);
  },
});

Deno.test({
  name: "cyctron: SSE once 订阅（requires CYCTRON_URL）",
  ignore: !enabled,
  fn: async () => {
    const sse = new DxSse(HTTP_URL);
    const controller = new AbortController();
    const messages: unknown[] = [];
    const done = sse.subscribe(
      { lib: "sse_demo", symbol: "sse_next", once: 1, interval_ms: 50 },
      {
        signal: controller.signal,
        onmessage: (_message, payload) => messages.push(payload),
        onerror: () => {
          // 流结束后服务端关闭连接可能触发重连，这里主动停止。
          controller.abort();
        },
      },
    );

    // 兜底：1.5s 后结束，避免测试挂起。
    const timer = setTimeout(() => controller.abort(), 1500);
    await done;
    clearTimeout(timer);
    sse.close();

    assert(messages.length >= 1);
  },
});
