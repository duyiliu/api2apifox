/**
 * Issue #46:Apifox 开放 API 客户端自动重试与退避。
 *
 * 验收点(逐条对应):
 *  - 429/503/ECONNRESET:默认重试后成功;超过次数抛原错误
 *  - Retry-After 头优先于指数退避
 *  - retryCount 0 完全关闭;SIGINT/AbortSignal 取消时不重试
 *  - 401/404/参数错误等确定性失败不重试
 *  - 超时(响应阶段失败)不重放,沿用 REQUEST_TIMEOUT 的保守语义
 *  - 403「他人正在导入」只在导入接口上有限次重试
 *  - 重试过程记入 retryEvents,CLI 侧转成 warnings
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ApifoxApiError, ApifoxClient, DEFAULT_RETRY_COUNT, retryBackoffMs } from "../apifox/client";
import { resolveConfig } from "../core/config";

const ORIGINAL_FETCH = globalThis.fetch;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** 按序返回预设响应的 fetch 桩;记录每次调用的等待时长(由 sleep 注入) */
function sequenceFetch(responses: Array<() => Response | Promise<Response>>): {
  urls: string[];
  bodies: string[];
} {
  const urls: string[] = [];
  const bodies: string[] = [];
  let index = 0;
  globalThis.fetch = ((url: unknown, init?: { body?: string }) => {
    urls.push(String(url));
    bodies.push(String(init?.body ?? ""));
    const next = responses[Math.min(index++, responses.length - 1)];
    return Promise.resolve(next());
  }) as unknown as typeof fetch;
  return { urls, bodies };
}

function client(options: { retryCount?: number; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal } = {}) {
  const sleeps: number[] = [];
  const instance = new ApifoxClient(
    "https://api.example.com",
    "token",
    undefined,
    undefined,
    options.signal,
    {
      retryCount: options.retryCount,
      sleep: async (ms) => {
        sleeps.push(ms);
        await options.sleep?.(ms);
      },
    }
  );
  return { instance, sleeps };
}

function withFetch(fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    try {
      await fn();
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  };
}

/* ---------------- 可重试状态码 ---------------- */

test(
  "retry:429 默认重试后成功,并记录两次退避 1s/3s",
  withFetch(async () => {
    sequenceFetch([
      () => jsonResponse({ message: "slow down" }, 429),
      () => jsonResponse({ message: "slow down" }, 429),
      () => jsonResponse({ code: 0, data: [{ id: 1, name: "ok" }] }),
    ]);
    const { instance, sleeps } = client();
    assert.deepEqual(await instance.listTeams(), [{ id: 1, name: "ok" }]);
    assert.deepEqual(sleeps, [1_000, 3_000], "默认指数退避 1s、3s");
    assert.deepEqual(
      instance.retryEvents.map((event) => [event.attempt, event.status, event.delaySource]),
      [
        [1, 429, "backoff"],
        [2, 429, "backoff"],
      ]
    );
  })
);

test(
  "retry:503 超过次数后抛出原错误(状态码与 message 不被吞掉)",
  withFetch(async () => {
    const stub = sequenceFetch([() => jsonResponse({ message: "unavailable" }, 503)]);
    const { instance, sleeps } = client();
    await assert.rejects(instance.listTeams(), (err: unknown) => {
      assert.ok(err instanceof ApifoxApiError);
      assert.equal(err.status, 503);
      assert.match(err.message, /503/);
      assert.match(err.message, /unavailable/);
      return true;
    });
    // 1 次原始 + 2 次重试
    assert.equal(stub.urls.length, 1 + DEFAULT_RETRY_COUNT);
    assert.equal(sleeps.length, DEFAULT_RETRY_COUNT);
    assert.equal(instance.retryEvents.length, DEFAULT_RETRY_COUNT);
  })
);

test(
  "retry:502/504 同样可重试",
  withFetch(async () => {
    for (const status of [502, 504]) {
      sequenceFetch([
        () => jsonResponse({ message: "gateway" }, status),
        () => jsonResponse({ code: 0, data: [] }),
      ]);
      const { instance } = client();
      assert.deepEqual(await instance.listTeams(), [], `status ${status} 应重试后成功`);
      assert.equal(instance.retryEvents[0].status, status);
    }
  })
);

test(
  "retry:Retry-After 秒数优先于指数退避",
  withFetch(async () => {
    sequenceFetch([
      () => jsonResponse({ message: "rate limited" }, 429, { "retry-after": "7" }),
      () => jsonResponse({ code: 0, data: [] }),
    ]);
    const { instance, sleeps } = client();
    await instance.listTeams();
    assert.deepEqual(sleeps, [7_000], "应等待响应头给出的 7s,而不是 1s 退避");
    assert.equal(instance.retryEvents[0].delaySource, "retry-after");
    assert.equal(instance.retryEvents[0].delayMs, 7_000);
  })
);

test(
  "retry:Retry-After 为 HTTP 日期时换算成相对等待",
  withFetch(async () => {
    const at = new Date(Date.now() + 5_000).toUTCString();
    sequenceFetch([
      () => jsonResponse({ message: "rate limited" }, 503, { "retry-after": at }),
      () => jsonResponse({ code: 0, data: [] }),
    ]);
    const { instance, sleeps } = client();
    await instance.listTeams();
    assert.equal(sleeps.length, 1);
    // 秒级精度:允许 1s 抖动
    assert.ok(sleeps[0] > 3_000 && sleeps[0] <= 5_000, `实际等待 ${sleeps[0]}ms`);
    assert.equal(instance.retryEvents[0].delaySource, "retry-after");
  })
);

test(
  "retry:非法 Retry-After 被忽略,回退指数退避",
  withFetch(async () => {
    sequenceFetch([
      () => jsonResponse({ message: "rate limited" }, 429, { "retry-after": "not-a-date" }),
      () => jsonResponse({ code: 0, data: [] }),
    ]);
    const { instance, sleeps } = client();
    await instance.listTeams();
    assert.deepEqual(sleeps, [1_000]);
    assert.equal(instance.retryEvents[0].delaySource, "backoff");
  })
);

/* ---------------- 瞬时网络错误 ---------------- */

test(
  "retry:ECONNRESET 重试后成功,错误链里的真因被识别",
  withFetch(async () => {
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    sequenceFetch([
      () => {
        throw new TypeError("fetch failed", { cause: reset });
      },
      () => jsonResponse({ code: 0, data: [{ id: 3, name: "after-reset" }] }),
    ]);
    const { instance, sleeps } = client();
    assert.deepEqual(await instance.listTeams(), [{ id: 3, name: "after-reset" }]);
    assert.deepEqual(sleeps, [1_000]);
    assert.equal(instance.retryEvents[0].status, 0, "网络层失败 status 记为 0");
    assert.match(instance.retryEvents[0].reason, /ECONNRESET/);
  })
);

test(
  "retry:ECONNRESET 超过次数后抛网络错误(status=0)",
  withFetch(async () => {
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    sequenceFetch([
      () => {
        throw new TypeError("fetch failed", { cause: reset });
      },
    ]);
    const { instance } = client();
    await assert.rejects(instance.listTeams(), (err: unknown) => {
      assert.ok(err instanceof ApifoxApiError);
      assert.equal(err.status, 0);
      assert.match(err.message, /ECONNRESET/);
      return true;
    });
  })
);

test(
  "retry:ECONNREFUSED/ENOTFOUND 是确定性配置问题,不重试",
  withFetch(async () => {
    for (const [code, message] of [
      ["ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:7890"],
      ["ENOTFOUND", "getaddrinfo ENOTFOUND api.example.com"],
    ] as const) {
      const cause = Object.assign(new Error(message), { code });
      const stub = sequenceFetch([
        () => {
          throw new TypeError("fetch failed", { cause });
        },
      ]);
      const { instance, sleeps } = client();
      await assert.rejects(instance.listTeams());
      assert.equal(stub.urls.length, 1, `${code} 不应重试`);
      assert.deepEqual(sleeps, []);
    }
  })
);

test(
  "retry:POST 上的连接重置(请求可能已发出)不重放",
  withFetch(async () => {
    const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const stub = sequenceFetch([
      () => {
        throw new TypeError("fetch failed", { cause: reset });
      },
    ]);
    const { instance } = client();
    await assert.rejects(instance.importOpenapi(1, "{}"));
    assert.equal(stub.urls.length, 1, "请求体可能已到达服务端,import-openapi 不得重放");
  })
);

test(
  "retry:POST 上的连接建立失败(请求体未发出)可以安全重放",
  withFetch(async () => {
    const connect = Object.assign(new Error("connect ENETUNREACH 2001:db8::1:443"), { code: "ENETUNREACH" });
    const stub = sequenceFetch([
      () => {
        throw new TypeError("fetch failed", { cause: connect });
      },
      () => jsonResponse({ code: 0, data: { counters: { endpointCreated: 1 }, errors: [] } }),
    ]);
    const { instance } = client();
    const result = await instance.importOpenapi(1, "{}");
    assert.deepEqual(result.counters, { endpointCreated: 1 });
    assert.equal(stub.urls.length, 2);
  })
);

/* ---------------- 确定性失败不重试 ---------------- */

test(
  "retry:401/404/400/422 一次失败即返回,不消耗退避",
  withFetch(async () => {
    for (const status of [401, 404, 400, 422]) {
      const stub = sequenceFetch([() => jsonResponse({ message: `no ${status}` }, status)]);
      const { instance, sleeps } = client();
      await assert.rejects(instance.listTeams(), (err: unknown) => {
        assert.ok(err instanceof ApifoxApiError);
        assert.equal(err.status, status);
        return true;
      });
      assert.equal(stub.urls.length, 1, `status ${status} 不应重试`);
      assert.deepEqual(sleeps, []);
      assert.deepEqual(instance.retryEvents, []);
    }
  })
);

test(
  "retry:500 是确定性服务端错误,不在重试集合内",
  withFetch(async () => {
    const stub = sequenceFetch([() => jsonResponse({ message: "boom" }, 500)]);
    const { instance, sleeps } = client();
    await assert.rejects(instance.listTeams(), (err: unknown) => err instanceof ApifoxApiError && err.status === 500);
    assert.equal(stub.urls.length, 1);
    assert.deepEqual(sleeps, []);
  })
);

test(
  "retry:业务码非 0(HTTP 200)不重试",
  withFetch(async () => {
    const stub = sequenceFetch([() => jsonResponse({ code: 40001, message: "bad request" })]);
    const { instance } = client();
    await assert.rejects(instance.listTeams(), (err: unknown) => err instanceof Error && /bad request/.test(err.message));
    assert.equal(stub.urls.length, 1);
  })
);

/* ---------------- 403 互斥冲突 ---------------- */

test(
  "retry:导入接口的 403 有限次重试(只额外一次)",
  withFetch(async () => {
    const stub = sequenceFetch([() => jsonResponse({ message: "importing" }, 403)]);
    const { instance, sleeps } = client();
    await assert.rejects(instance.importOpenapi(1, "{}"), (err: unknown) => {
      assert.ok(err instanceof ApifoxApiError);
      assert.equal(err.status, 403);
      return true;
    });
    assert.equal(stub.urls.length, 2, "403 只额外重试一次");
    assert.deepEqual(sleeps, [1_000]);
  })
);

test(
  "retry:导入接口 403 后重试成功",
  withFetch(async () => {
    const stub = sequenceFetch([
      () => jsonResponse({ message: "他人正在导入" }, 403),
      () => jsonResponse({ code: 0, data: { counters: { endpointCreated: 1 }, errors: [] } }),
    ]);
    const { instance } = client();
    const result = await instance.importOpenapi(1, "{}");
    assert.deepEqual(result.counters, { endpointCreated: 1 });
    assert.equal(stub.urls.length, 2);
  })
);

test(
  "retry:GET 上的 403 是权限问题,不重试",
  withFetch(async () => {
    const stub = sequenceFetch([() => jsonResponse({ message: "forbidden" }, 403)]);
    const { instance } = client();
    await assert.rejects(instance.listTeams());
    assert.equal(stub.urls.length, 1, "只有导入接口把 403 当互斥冲突");
  })
);

/* ---------------- 关闭与取消 ---------------- */

test(
  "retry:retryCount 0 完全关闭(429 只发一次)",
  withFetch(async () => {
    const stub = sequenceFetch([() => jsonResponse({ message: "slow down" }, 429)]);
    const { instance, sleeps } = client({ retryCount: 0 });
    await assert.rejects(instance.listTeams(), (err: unknown) => err instanceof ApifoxApiError && err.status === 429);
    assert.equal(stub.urls.length, 1);
    assert.deepEqual(sleeps, []);
  })
);

test(
  "retry:retryCount 1 只重试一次",
  withFetch(async () => {
    const stub = sequenceFetch([() => jsonResponse({ message: "slow down" }, 429)]);
    const { instance } = client({ retryCount: 1 });
    await assert.rejects(instance.listTeams());
    assert.equal(stub.urls.length, 2);
  })
);

test(
  "retry:退避等待中收到 AbortSignal 立即抛出 AbortError,不再发请求",
  withFetch(async () => {
    const controller = new AbortController();
    const stub = sequenceFetch([() => jsonResponse({ message: "slow down" }, 429)]);
    const { instance } = client({
      signal: controller.signal,
      // 模拟等待期间用户按 Ctrl+C
      sleep: async () => {
        controller.abort();
      },
    });
    await assert.rejects(instance.listTeams(), (err: unknown) => err instanceof Error && err.name === "AbortError");
    assert.equal(stub.urls.length, 1, "取消后不能再发重试请求");
  })
);

test(
  "retry:已取消的信号在发请求前就被拦截",
  withFetch(async () => {
    const controller = new AbortController();
    controller.abort();
    const stub = sequenceFetch([() => jsonResponse({ code: 0, data: [] })]);
    const { instance } = client({ signal: controller.signal });
    await assert.rejects(instance.listTeams(), (err: unknown) => err instanceof Error && err.name === "AbortError");
    assert.equal(stub.urls.length, 0);
  })
);

/* ---------------- 超时语义 ---------------- */

test(
  "retry:请求超时属于响应阶段失败,不重放(避免服务端已执行时二次写入)",
  withFetch(async () => {
    let calls = 0;
    globalThis.fetch = ((_url: unknown, init?: { signal?: AbortSignal }) => {
      calls++;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }) as unknown as typeof fetch;
    const keepAlive = setInterval(() => undefined, 5);
    try {
      const { instance, sleeps } = client({ sleep: async () => undefined });
      const timed = new ApifoxClient("https://api.example.com", "t", undefined, 30, undefined, {
        retryCount: 2,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      await assert.rejects(timed.importOpenapi(1, "{}"), (err: unknown) => {
        assert.ok(err instanceof ApifoxApiError);
        assert.equal(err.status, 0);
        assert.match(err.message, /请求超时/);
        return true;
      });
      assert.equal(calls, 1, "超时后不得重放");
      assert.deepEqual(sleeps, []);
      assert.equal(instance.retryEvents.length, 0);
    } finally {
      clearInterval(keepAlive);
    }
  })
);

/* ---------------- 退避序列 ---------------- */

test("retry:指数退避序列为 1s、3s、7s", () => {
  assert.equal(retryBackoffMs(0), 1_000);
  assert.equal(retryBackoffMs(1), 3_000);
  assert.equal(retryBackoffMs(2), 7_000);
});

/* ---------------- 配置键 ---------------- */

test("config:retryCount 默认 2,可由文件/覆盖项设置,非法值被拒绝", () => {
  const base = resolveConfig("/tmp/p", {}, {});
  assert.equal(base.config.retryCount, 2);
  assert.equal(base.sources.retryCount, "default");

  const overridden = resolveConfig("/tmp/p", { retryCount: 0 }, {});
  assert.equal(overridden.config.retryCount, 0);
  assert.equal(overridden.sources.retryCount, "cli");

  for (const bad of [-1, 1.5, Number.NaN]) {
    assert.throws(
      () => resolveConfig("/tmp/p", { retryCount: bad }, {}),
      (err: unknown) => err instanceof Error && /retryCount/.test(err.message),
      `retryCount=${bad} 应被拒绝`
    );
  }
});

test("config:文件里的 retryCount 被读取,负数被拒绝", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-retry-"));
  try {
    fs.writeFileSync(path.join(root, ".api2apifox.json"), JSON.stringify({ retryCount: 5 }), "utf8");
    const resolved = resolveConfig(root, {}, {});
    assert.equal(resolved.config.retryCount, 5);
    assert.equal(resolved.sources.retryCount, "file:.api2apifox.json");

    fs.writeFileSync(path.join(root, ".api2apifox.json"), JSON.stringify({ retryCount: -2 }), "utf8");
    assert.throws(() => resolveConfig(root, {}, {}), /retryCount/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
