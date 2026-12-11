import type {
  Callback,
  DxHttpRequestConfig,
  DxHttpResponse,
  DxHttpType,
} from "./types.ts";
import { DxHttpError, RequestTimeoutError } from "./types.ts";
import {
  CoreRequest,
  DEFAULT_TIMEOUT,
  hasHeader,
  isAbortError,
  mergeHeaders,
  setHeader,
} from "./core.ts";
import { CoreResponse } from "./parse.ts";

export class DxHttp implements DxHttpType {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  timeout: number;

  private tokencache: Record<string, string> = {};
  private authorize = false;
  private errorHook: Callback | null = null;

  constructor(baseConfig: DxHttpRequestConfig = {}) {
    this.url = baseConfig.baseURL;
    this.method = baseConfig.method;
    this.headers = baseConfig.headers;
    this.timeout = baseConfig.timeout ?? DEFAULT_TIMEOUT;
    assertTimeout(this.timeout);
  }

  private get_headers(config?: DxHttpRequestConfig): Record<string, string> {
    const headers = mergeHeaders(this.headers, config?.headers);

    if (this.authorize) {
      for (const [key, value] of Object.entries(this.tokencache)) {
        // 显式请求头优先于 token。
        if (!hasHeader(headers, key)) {
          setHeader(headers, key, value);
        }
      }
    }

    return headers;
  }

  private get_url(
    uri: string,
    params?: DxHttpRequestConfig["params"],
  ): string {
    let url = uri;

    const isAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(uri);
    if (this.url && !isAbsolute) {
      const base = this.url.replace(/\/+$/, "");
      const path = uri.startsWith("/") ? uri : `/${uri}`;
      url = `${base}${path}`;
    }

    if (!params) return url;

    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) {
        query.set(key, String(value));
      }
    }

    const queryString = query.toString();
    if (!queryString) return url;

    // fragment 必须留在末尾；query 要插到 `#` 之前，否则 `?a=1` 会落到
    // fragment 里，服务端收不到参数。
    const hashIndex = url.indexOf("#");
    const fragment = hashIndex === -1 ? "" : url.slice(hashIndex);
    const base = hashIndex === -1 ? url : url.slice(0, hashIndex);

    return `${base}${base.includes("?") ? "&" : "?"}${queryString}${fragment}`;
  }

  private async request<T>(
    method: string,
    uri: string,
    body: unknown,
    config?: DxHttpRequestConfig,
  ): Promise<DxHttpResponse<T>> {
    const headers = this.get_headers(config);
    const timeoutMs = config?.timeout ?? this.timeout;
    assertTimeout(timeoutMs);

    // 超时定时器必须覆盖 body 读取阶段，不能只覆盖 fetch 返回响应头之前。
    // 外部 signal 与超时共用一个 controller：任一触发都会中止请求。
    const controller = new AbortController();
    const externalSignal = config?.signal;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }

    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
      : null;

    try {
      const response = await CoreRequest(
        this.get_url(uri, config?.params),
        method,
        body,
        headers,
        0,
        controller.signal,
      );

      const parsed = await CoreResponse<T>(response);

      if (!response.ok) {
        throw new DxHttpError(
          `Request failed with HTTP status ${response.status}`,
          {
            code: "HTTP",
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
            data: parsed.data,
          },
        );
      }

      return parsed;
    } catch (error) {
      let dxError: unknown;
      if (isAbortError(error)) {
        // 外部取消保持 AbortError；只有超时定时器触发的 abort 才是超时。
        dxError = timedOut ? new RequestTimeoutError(timeoutMs) : error;
      } else if (error instanceof DxHttpError) {
        dxError = error;
      } else {
        dxError = new DxHttpError(
          error instanceof Error ? error.message : "Network request failed",
          { code: "NETWORK", cause: error },
        );
      }

      this.invokeErrorHook(dxError);
      throw dxError;
    } finally {
      if (timer !== null) clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  // deno-lint-ignore no-explicit-any
  get<T = any>(
    uri: string,
    config?: DxHttpRequestConfig,
  ): Promise<DxHttpResponse<T>> {
    return this.request<T>("GET", uri, undefined, config);
  }

  // deno-lint-ignore no-explicit-any
  post<T = any>(
    uri: string,
    body: unknown,
    config?: DxHttpRequestConfig,
  ): Promise<DxHttpResponse<T>> {
    return this.request<T>("POST", uri, body, config);
  }

  // deno-lint-ignore no-explicit-any
  put<T = any>(
    uri: string,
    body: unknown,
    config?: DxHttpRequestConfig,
  ): Promise<DxHttpResponse<T>> {
    return this.request<T>("PUT", uri, body, config);
  }

  // deno-lint-ignore no-explicit-any
  patch<T = any>(
    uri: string,
    body: unknown,
    config?: DxHttpRequestConfig,
  ): Promise<DxHttpResponse<T>> {
    return this.request<T>("PATCH", uri, body, config);
  }

  // deno-lint-ignore no-explicit-any
  delete<T = any>(
    uri: string,
    config?: DxHttpRequestConfig,
  ): Promise<DxHttpResponse<T>> {
    return this.request<T>("DELETE", uri, undefined, config);
  }

  setAuthorize(status: boolean): void {
    this.authorize = status;
  }

  setToken(key: string, token: string): void {
    this.tokencache = { ...this.tokencache, [key]: token };
  }

  setRequestErrorHook(fn: Callback): void {
    this.errorHook = fn;
  }

  private invokeErrorHook(error: unknown): void {
    if (!this.errorHook) return;
    try {
      this.errorHook(error);
    } catch {
      // 错误回调不应影响请求本身。
    }
  }
}

/**
 * 校验超时参数。
 *
 * - `0` 表示不超时（禁用定时器）；
 * - 其余必须是有限正数；
 * - 负数、`NaN`、`Infinity` 立即报错，避免静默变成“永不超时”。
 */
function assertTimeout(timeout: number): void {
  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new RangeError(
      `timeout must be a finite non-negative number, got ${timeout}; 0 disables the timeout`,
    );
  }
}
