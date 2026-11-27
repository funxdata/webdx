import { DxHttpError, type DxHttpErrorCode } from "./types.ts";

export const DEFAULT_TIMEOUT = 5000;
export const NO_BODY_METHODS = new Set(["GET", "HEAD"]);

/** 大小写不敏感地判断请求头是否存在。 */
export function hasHeader(
  headers: Record<string, string>,
  name: string,
): boolean {
  return Object.keys(headers).some((key) =>
    key.toLowerCase() === name.toLowerCase()
  );
}

/** 大小写不敏感地写入请求头（会替换同名不同大小写的键）。 */
export function setHeader(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const existing = Object.keys(headers).find((key) =>
    key.toLowerCase() === name.toLowerCase()
  );
  if (existing && existing !== name) {
    delete headers[existing];
  }
  headers[name] = value;
}

/** 合并多组请求头，后者覆盖前者（大小写不敏感）。 */
export function mergeHeaders(
  ...sources: Array<Record<string, string> | undefined>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const source of sources) {
    for (const [key, value] of Object.entries(source ?? {})) {
      setHeader(result, key, value);
    }
  }
  return result;
}

/**
 * 发起底层请求。
 *
 * - 只负责发送，不判定业务状态；
 * - 传入 `signal` 时直接使用它（不另建内部 controller），这样调用方的超时
 *   可以覆盖到响应 body 的读取阶段；
 * - 未传 `signal` 时用 `timeout` 自建超时；
 * - 非 JSON 的 `BodyInit` 会原样发送，不强制 `Content-Type: application/json`。
 */
export const CoreRequest = async (
  url: string,
  method: string,
  body?: unknown,
  headers?: Record<string, string>,
  timeout: number = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<Response> => {
  const controller = signal ? null : new AbortController();
  const finalSignal = signal ?? controller!.signal;
  const timer = controller !== null && timeout > 0
    ? setTimeout(() => controller.abort(), timeout)
    : null;

  try {
    const requestInit: RequestInit = {
      method,
      headers: { ...(headers ?? {}) },
      signal: finalSignal,
    };

    if (body !== undefined && !NO_BODY_METHODS.has(method.toUpperCase())) {
      const encoded = encodeBody(body);
      requestInit.body = encoded.body;

      if (
        encoded.isJson &&
        !hasHeader(
          requestInit.headers as Record<string, string>,
          "content-type",
        )
      ) {
        setHeader(
          requestInit.headers as Record<string, string>,
          "Content-Type",
          "application/json",
        );
      }
    }

    return await fetch(url, requestInit);
  } catch (error) {
    // 取消/超时交给调用方区分，避免把 body 阶段的 abort 误判为 NETWORK。
    if (isAbortError(error)) throw error;
    throw new DxHttpError(
      error instanceof Error ? error.message : "Network request failed",
      { code: "NETWORK" as DxHttpErrorCode, cause: error },
    );
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

export function isAbortError(error: unknown): boolean {
  return typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: string }).name === "AbortError";
}

function encodeBody(body: unknown): {
  body: RequestInit["body"];
  isJson: boolean;
} {
  if (
    body instanceof FormData ||
    body instanceof URLSearchParams ||
    body instanceof Blob ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof ReadableStream
  ) {
    return { body: body as RequestInit["body"], isJson: false };
  }

  if (typeof body === "string") {
    return { body, isJson: true };
  }

  return { body: JSON.stringify(body), isJson: true };
}
