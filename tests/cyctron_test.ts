// 集成测试：需要一个运行中的 cyctron FFI 服务，并把示例插件放到 libary/。
//
// 启用方式：
//   cargo build --release --manifest-path ../cyctron/examples/libary_demo/Cargo.toml
//   cp ../cyctron/examples/libary_demo/target/release/libary_demo.dll <cyctron>/libary/
//   CYCTRON_URL=http://127.0.0.1:44944 deno test --allow-net --allow-env tests/cyctron_test.ts
import { assert, assertEquals } from "@std/assert";
import { DxHttp } from "../client/http/request.ts";

const BASE_URL = Deno.env.get("CYCTRON_URL") ?? "http://127.0.0.1:44944";
const enabled = Boolean(Deno.env.get("CYCTRON_URL"));
const timestamp = Date.now();

const client = new DxHttp({
  baseURL: BASE_URL,
  timeout: 5000,
  headers: {
    "Content-Type": "application/json",
  },
});

Deno.test({
  name: "POST /<plugin> 调用动态库符号（requires CYCTRON_URL）",
  ignore: !enabled,
  fn: async () => {
    // POST + FFI-Symbol: test → post_test；示例插件会创建并返回自增 id。
    const result = await client.post(
      "/libary_demo",
      { name: `user_${timestamp}`, type: "test" },
      { headers: { "FFI-Symbol": "test" } },
    );

    assertEquals(result.status, 200);
    const body = result.data as { ok?: boolean; id?: number };
    assertEquals(body.ok, true);
    assert(typeof body.id === "number");
  },
});
