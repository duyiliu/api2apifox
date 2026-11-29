import { EndpointInfo } from "../java/model";

/** Apifox 开放 API 客户端(纯 HTTP,不依赖 vscode) */
export interface ApifoxTeam {
  id: number;
  name: string;
}

export interface ApifoxProject {
  id: number;
  name: string;
  /** 所属团队名(便于在同名项目间区分) */
  teamName?: string;
}

export interface ImportOptions {
  targetEndpointFolderId?: number;
  targetSchemaFolderId?: number;
  endpointOverwriteBehavior?: "OVERWRITE_EXISTING" | "AUTO_MERGE" | "KEEP_EXISTING" | "CREATE_NEW";
  schemaOverwriteBehavior?: "OVERWRITE_EXISTING" | "AUTO_MERGE" | "KEEP_EXISTING" | "CREATE_NEW";
  deleteUnmatchedResources?: boolean;
  /** 覆盖已存在的接口时,是否同步更新其所在目录(对应 Apifox 导入的「更新接口所在目录」) */
  updateFolderOfChangedEndpoint?: boolean;
}

/**
 * 导入结果里的单条接口映射。
 * 官方 import-openapi 目前只回传 counters/errors，不返回接口 ID 与 Mock 地址；
 * 这里按宽松口径解析，Apifox 一旦补上该字段即可直接产出接口级链接。
 */
/** Apifox 逐接口导入条目可携带的同步结果(官方当前不回传,解析层只做宽松透传) */
export type ImportEndpointStatus = "created" | "updated" | "failed";

export interface ImportEndpointResult {
  /** Apifox 接口 ID（用于拼接口文档页链接） */
  id?: number;
  method?: string;
  path?: string;
  operationId?: string;
  /** Apifox 直接给出的接口文档页地址（优先于按 ID 推导） */
  url?: string;
  /** Apifox 直接给出的 Mock 地址 */
  mockUrl?: string;
  /** Apifox 声明的同步结果;不带该字段或取值不识别时由调用方按 counters 推断 */
  status?: ImportEndpointStatus;
  /** 失败原因文案;仅在 status="failed" 时有意义 */
  error?: string;
}

export interface ImportResult {
  counters: Record<string, number>;
  errors: { message?: string; code?: string }[];
  /** 逐接口映射；Apifox 未返回时不出现该键（保持与旧响应一致的形状） */
  endpoints?: ImportEndpointResult[];
}

/**
 * 导出 OpenAPI 的选项。scope 决定导出范围；默认 ALL（整个项目、全部目录）。
 * 文档:https://apifox-openapi.apifox.cn 「导出 OpenAPI/Swagger 格式数据」
 */
export interface ExportOpenapiOptions {
  /** 导出范围;ALL 表示整个项目 */
  scope?: { type: "ALL"; excludedByTags?: string[] };
  /** 是否输出 Apifox 扩展字段;删除预览不需要,默认 false 让体积更小 */
  includeApifoxExtensionProperties?: boolean;
  /** 是否把目录写成 tags */
  addFoldersToTags?: boolean;
  oasVersion?: "3.0" | "3.1";
  exportFormat?: "JSON" | "YAML";
}

export class ApifoxApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export const APIFOX_API_VERSION = "2024-03-28";

/** 默认重试次数:429/502/503/504 与瞬时网络错误各再试 2 次 */
export const DEFAULT_RETRY_COUNT = 2;
/** 指数退避基数:第 n 次重试等待 1s、3s、7s… */
export const RETRY_BASE_DELAY_MS = 1_000;
/** 403「他人正在导入」属于导入接口的互斥冲突,只额外重试一次,避免把权限问题拖成慢失败 */
export const RETRY_403_MAX_ATTEMPTS = 1;
/** 可重试的网关/限流状态码;500 是确定性服务端错误,不在其中 */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/**
 * 发生在「请求体尚未发出」阶段的瞬时网络错误:连接建立/DNS 解析就失败了,服务端
 * 一个字节都没收到,因此即使非幂等请求(import-openapi)重放也安全。
 */
const PRE_SEND_NETWORK_CODES = new Set([
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);
/**
 * 可能发生在请求已发出之后的瞬时错误(连接被重置/管道断开/读写超时)。GET 这类幂等
 * 请求可以重放;import-openapi 不行——此时服务端可能已经收到了 spec。
 *
 * 刻意不含 ECONNREFUSED / ENOTFOUND:那是代理未启动、域名写错这类确定性配置问题,
 * 重试只会把失败拖慢几秒。
 */
const MID_FLIGHT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

/** 一次重试的可观测记录(CLI 转成 warnings,扩展写进同步结果) */
export interface RetryEvent {
  /** 第几次重试,从 1 开始 */
  attempt: number;
  /** 触发重试的 HTTP 状态码;网络层失败为 0 */
  status: number;
  /** 本次等待毫秒数 */
  delayMs: number;
  /** 等待依据:响应头 Retry-After 或指数退避 */
  delaySource: "retry-after" | "backoff";
  /** 失败摘要(已脱敏,不含令牌) */
  reason: string;
  url: string;
}

export interface ApifoxClientOptions {
  /** 重试次数;默认 2,0 表示完全关闭 */
  retryCount?: number;
  /** 退避等待实现;测试可注入以断言等待时长而不真实睡眠 */
  sleep?: (ms: number) => Promise<void>;
  /** 每次重试发生时立即回调(失败路径没有返回值可读,调用方靠它拿到重试记录) */
  onRetry?: (event: RetryEvent) => void;
}

/** 第 attempt 次重试(从 0 计)的指数退避毫秒数 */
export function retryBackoffMs(attempt: number): number {
  return RETRY_BASE_DELAY_MS * (2 ** (attempt + 1) - 1);
}

/**
 * 单次尝试失败:携带重放判定所需上下文,对外仍抛原始的 ApifoxApiError。
 * phase 区分失败发生在哪一段——request(未收到响应)/response(响应已到但读体失败或超时)/status。
 */
class AttemptFailure extends Error {
  constructor(
    readonly error: ApifoxApiError,
    readonly phase: "request" | "response" | "status",
    /** 命中的瞬时网络错误码;undefined 表示不是网络层可重试失败 */
    readonly networkCode?: string,
    /** 失败发生在请求体发出之前(服务端一个字节都没收到),重放总是安全 */
    readonly preSend = false,
    readonly retryAfterMs?: number
  ) {
    super(error.message);
  }
}

/**
 * 单次请求的重试策略:
 *  - idempotent:重复执行不改变服务端状态(GET/HEAD),连接中途断开也能重放;
 *  - retryConflict:该接口的 403 表示「他人正在导入」的互斥冲突,值得有限次重试。
 */
interface RequestRetryPolicy {
  idempotent: boolean;
  retryConflict?: boolean;
}

export class ApifoxClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly apiVersion: string = APIFOX_API_VERSION,
    /** 请求超时毫秒数;导入大文档可能偏慢,默认给足 60s。只约束单次尝试,退避等待不计入 */
    private readonly timeoutMs: number = 60_000,
    /** CLI 可传入外部取消信号;扩展调用方缺省时仅受 timeout 控制 */
    private readonly signal?: AbortSignal,
    private readonly options: ApifoxClientOptions = {}
  ) {}

  /** 已发生的重试记录(按发生顺序);调用方据此把「重试过」显式告知用户 */
  readonly retryEvents: RetryEvent[] = [];

  /**
   * 团队列表。GET /v1/teams(未在开放 API 文档中列出,但为官方客户端在用的有效端点;
   * 旧版 GET /v1/projects 已被 Apifox 下线,命中不存在的路由会 302 跳转帮助页)。
   */
  async listTeams(): Promise<ApifoxTeam[]> {
    const body = await this.request<unknown>("GET", "/v1/teams");
    return extractList<ApifoxTeam>(body, (item) => typeof item?.id === "number" && typeof item?.name === "string");
  }

  /**
   * 指定团队下的项目列表。GET /v1/teams/{teamId}/projects。
   */
  async listTeamProjects(teamId: number): Promise<ApifoxProject[]> {
    const body = await this.request<unknown>("GET", `/v1/teams/${teamId}/projects`);
    return extractList<ApifoxProject>(body, (item) => typeof item?.id === "number" && typeof item?.name === "string");
  }

  /**
   * 当前令牌可见的全部项目:先取团队,再逐团队取项目合并。
   * 单个团队拉取失败不影响其余团队(仅跳过并在结果中缺失);
   * 全部失败时抛出首个错误,避免把接口异常误判为"令牌下没有项目"。
   */
  async listProjects(): Promise<ApifoxProject[]> {
    const teams = await this.listTeams();
    let failed = 0;
    let firstError: unknown;
    const results = await Promise.all(
      teams.map(async (team) => {
        try {
          const projects = await this.listTeamProjects(team.id);
          return projects.map((p) => ({ ...p, teamName: team.name }));
        } catch (err) {
          failed++;
          firstError ??= err;
          return [] as ApifoxProject[];
        }
      })
    );
    const projects = results.flat();
    if (!projects.length && failed > 0 && teams.length > 0) {
      throw firstError instanceof Error
        ? firstError
        : new ApifoxApiError(`${failed} 个团队的项目列表拉取失败`, 0);
    }
    return projects;
  }

  /**
   * 导入 OpenAPI 数据。input 为 OpenAPI JSON 序列化字符串。
   * 文档:https://apifox-openapi.apifox.cn 「导入 OpenAPI/Swagger 格式数据」
   */
  async importOpenapi(projectId: number, openapiJson: string, options: ImportOptions = {}): Promise<ImportResult> {
    const body = await this.request<{
      counters?: Record<string, number>;
      errors?: { message?: string; code?: string }[];
      endpoints?: unknown;
    }>("POST", `/v1/projects/${projectId}/import-openapi`, { input: openapiJson, options }, {
      // import-openapi 按冲突策略声明式落库,同一 spec 重放结果幂等;但连接中途断开的
      // 请求可能已到达服务端,因此只有「请求体未发出」的失败才允许重放。
      idempotent: false,
      // 403 在导入接口上表示「他人正在导入」的互斥冲突,值得有限次重试
      retryConflict: true,
    });
    const result: ImportResult = {
      counters: body?.counters ?? {},
      errors: body?.errors ?? [],
    };
    const endpoints = extractImportEndpoints(body?.endpoints);
    if (endpoints.length) {
      result.endpoints = endpoints;
    }
    return result;
  }

  /**
   * 导出项目当前的 OpenAPI 文档(只读)。
   *
   * 删除传播是破坏性操作,执行前必须知道「Apifox 现在有什么」;开放 API 没有
   * 分页列出接口的端点,导出是唯一可用的只读快照。GET 语义的只读查询按幂等请求
   * 处理:连接中途断开也可以安全重放。
   */
  async exportOpenapi(projectId: number, options: ExportOpenapiOptions = {}): Promise<unknown> {
    const body = {
      scope: options.scope ?? { type: "ALL" },
      options: {
        includeApifoxExtensionProperties: options.includeApifoxExtensionProperties ?? false,
        addFoldersToTags: options.addFoldersToTags ?? false,
      },
      oasVersion: options.oasVersion ?? "3.0",
      exportFormat: options.exportFormat ?? "JSON",
    };
    return this.request<unknown>("POST", `/v1/projects/${projectId}/export-openapi`, body, { idempotent: true });
  }

  /**
   * 带重试的请求入口。只在「可安全重放」的失败上重试:
   *  - 429/502/503/504:服务端已拒绝或网关已失败,重放不会造成二次写入;
   *  - 403:仅限导入接口(他人正在导入的互斥冲突),最多额外一次;
   *  - 请求体未发出就失败的网络错误:服务端没收到任何东西,任何请求都能重放;
   *  - 请求可能已发出后断开的网络错误:只有幂等请求(GET/HEAD)才重放;
   *  - 响应阶段失败(读体失败、超时)一律不重放,沿用 REQUEST_TIMEOUT 的保守语义。
   * 取消信号触发时立即抛出 AbortError,不进入退避等待。
   */
  private async request<T>(
    method: string,
    path: string,
    json?: unknown,
    retry: RequestRetryPolicy = { idempotent: method === "GET" || method === "HEAD" }
  ): Promise<T> {
    const url = this.baseUrl.replace(/\/+$/, "") + path;
    const maxRetries = this.retryCount();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.send<T>(url, method, json);
      } catch (error) {
        if (!(error instanceof AttemptFailure)) {
          throw error;
        }
        if (attempt >= maxRetries || !isRetryable(error, retry, attempt)) {
          throw error.error;
        }
        const delayMs = error.retryAfterMs ?? retryBackoffMs(attempt);
        this.retryEvents.push({
          attempt: attempt + 1,
          status: error.error.status,
          delayMs,
          delaySource: error.retryAfterMs === undefined ? "backoff" : "retry-after",
          reason: error.error.message,
          url,
        });
        this.options.onRetry?.(this.retryEvents[this.retryEvents.length - 1]);
        await this.wait(delayMs);
      }
    }
  }

  private retryCount(): number {
    const raw = this.options.retryCount ?? DEFAULT_RETRY_COUNT;
    return Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : DEFAULT_RETRY_COUNT;
  }

  /** 退避等待;取消信号到达时立即中断,不等到计时结束 */
  private wait(ms: number): Promise<void> {
    if (this.signal?.aborted) {
      return Promise.reject(cancellationError());
    }
    const sleep = this.options.sleep;
    if (sleep) {
      return sleep(ms).then(() => {
        if (this.signal?.aborted) {
          throw cancellationError();
        }
      });
    }
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(cancellationError());
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      this.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** 单次尝试:把 fetch 层的失败归一成 AttemptFailure,供上层判断能否重放 */
  private async send<T>(url: string, method: string, json?: unknown): Promise<T> {
    if (this.signal?.aborted) {
      throw cancellationError();
    }
    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method,
        headers: {
          "X-Apifox-Api-Version": this.apiVersion,
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: json === undefined ? undefined : JSON.stringify(json),
        signal: combineAbortSignals(
          this.signal ? [this.signal, AbortSignal.timeout(this.timeoutMs)] : [AbortSignal.timeout(this.timeoutMs)]
        ),
      });
      // Fetch resolves once headers arrive; body consumption can still time out or fail.
      // Keep it in the same mapping path so CLI callers receive REQUEST_TIMEOUT/NETWORK_FAILED.
      text = await res.text();
    } catch (err) {
      if (this.signal?.aborted) {
        throw cancellationError();
      }
      if (isAbortError(err)) {
        // 超时只代表本地停止等待,服务端可能已执行:按响应阶段失败处理,不重放
        throw new AttemptFailure(new ApifoxApiError(`请求超时(${this.timeoutMs}ms):${url}`, 0), "response");
      }
      const networkCode = networkFailureCode(err);
      throw new AttemptFailure(
        new ApifoxApiError(formatNetworkFailure(url, err), 0),
        "request",
        networkCode,
        networkCode !== undefined && PRE_SEND_NETWORK_CODES.has(networkCode)
      );
    }

    // Apifox 网关对不存在的路由返回 302 跳转帮助页,fetch 跟随后是 200 HTML,会造成“假成功”;
    // 显式识别重定向,给出可定位的错误而不是静默空结果。
    if (res.redirected) {
      throw new AttemptFailure(
        new ApifoxApiError(
          `请求被重定向到 ${res.url}(原路由可能已被 Apifox 下线或调整),请检查 apiBaseUrl 与插件版本`,
          res.status
        ),
        "response"
      );
    }

    let payload: { code?: number | string; message?: string; data?: unknown } | undefined;
    try {
      payload = text ? JSON.parse(text) : undefined;
    } catch {
      // 非 JSON 响应
    }

    if (!res.ok) {
      throw new AttemptFailure(
        new ApifoxApiError(humanizeError(res.status, payload), res.status),
        "status",
        undefined,
        false,
        parseRetryAfter(res.headers.get("retry-after"))
      );
    }
    if (payload && typeof payload.code === "number" && payload.code !== 0) {
      throw new AttemptFailure(new ApifoxApiError(humanizeError(res.status, payload), res.status), "status");
    }
    // 部分网关把逐接口映射放在 data 同级；数组响应（如 listTeams）必须保持原形状
    const unwrapped = (payload?.data ?? payload) as T;
    const outer = (payload as { endpoints?: unknown } | undefined)?.endpoints;
    const obj = typeof unwrapped === "object" && unwrapped !== null && !Array.isArray(unwrapped);
    if (!outer || !obj || (unwrapped as { endpoints?: unknown }).endpoints !== undefined) return unwrapped;
    return { ...(unwrapped as object), endpoints: outer } as T;
  }
}

function cancellationError(): Error {
  const cancelled = new Error("操作已取消");
  cancelled.name = "AbortError";
  return cancelled;
}

function isRetryable(failure: AttemptFailure, policy: RequestRetryPolicy, attempt: number): boolean {
  if (failure.phase === "status") {
    const status = failure.error.status;
    if (RETRYABLE_STATUS.has(status)) {
      return true;
    }
    // 403 只在导入接口上代表「他人正在导入」的互斥冲突,且只额外重试一次
    return status === 403 && policy.retryConflict === true && attempt < RETRY_403_MAX_ATTEMPTS;
  }
  if (failure.phase === "request") {
    if (failure.networkCode === undefined) {
      return false;
    }
    // 请求体未发出:任何请求都能安全重放(服务端没收到任何东西)
    if (failure.preSend) {
      return true;
    }
    // 请求可能已到达服务端:只有幂等请求允许重放
    return policy.idempotent && MID_FLIGHT_NETWORK_CODES.has(failure.networkCode);
  }
  // 响应阶段失败(读体失败/超时):服务端可能已执行,保守不重放
  return false;
}

/** 响应头 Retry-After:秒数或 HTTP 日期;非法值视为未提供 */
function parseRetryAfter(value: string | null): number | undefined {
  const raw = value?.trim();
  if (!raw) {
    return undefined;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/**
 * 错误链上第一个可重试的网络错误码(undici 常把真因放在 cause/AggregateError.errors 上)。
 * 返回 undefined 表示这是确定性失败(ECONNREFUSED / ENOTFOUND / 证书错误等)。
 */
function networkFailureCode(err: unknown): string | undefined {
  return collectErrorChain(err).find(
    (node) => node.code && (PRE_SEND_NETWORK_CODES.has(node.code) || MID_FLIGHT_NETWORK_CODES.has(node.code))
  )?.code;
}

/** Merge signals while preserving the Node.js >=20 CLI contract on versions before AbortSignal.any(). */
function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(signals);
  }

  const controller = new AbortController();
  const listeners: { signal: AbortSignal; listener: () => void }[] = [];
  let settled = false;
  const cleanup = () => {
    for (const { signal, listener } of listeners) {
      signal.removeEventListener("abort", listener);
    }
    listeners.length = 0;
  };
  const abortFrom = (source: AbortSignal) => {
    if (settled) {
      return;
    }
    settled = true;
    cleanup();
    controller.abort(source.reason);
  };

  for (const signal of signals) {
    if (signal.aborted) {
      abortFrom(signal);
      break;
    }
    const listener = () => abortFrom(signal);
    listeners.push({ signal, listener });
    signal.addEventListener("abort", listener, { once: true });
  }
  return controller.signal;
}

function humanizeError(status: number, payload?: { message?: string; code?: number | string }): string {
  if (status === 401) {
    return "访问令牌无效或已过期(401),请用「api2apifox: 设置访问令牌」重新配置";
  }
  if (status === 403) {
    return "令牌权限不足或他人正在导入(403),请稍后重试";
  }
  if (status === 404) {
    return "接口或项目不存在(404),请检查项目 ID 与 API 地址";
  }
  const msg = payload?.message;
  return `Apifox 开放 API 请求失败(${status})${msg ? `: ${msg}` : ""}`;
}

/** 兼容 data 为数组或 {items:[]} 等形态 */
function extractList<T>(body: unknown, valid: (item: any) => boolean): T[] {
  const arr = Array.isArray(body) ? body : Array.isArray((body as { items?: unknown[] })?.items) ? (body as { items: unknown[] }).items : [];
  return arr.filter(valid) as T[];
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 逐接口映射的宽松解析：字段别名依次尝试，完全无信息的条目丢弃（仅按 ID 也能给链接）。 */
export function extractImportEndpoints(body: unknown): ImportEndpointResult[] {
  const holder = body as { items?: unknown[]; endpoints?: unknown[] } | undefined;
  const arr =
    (Array.isArray(body) ? body : undefined) ??
    (Array.isArray(holder?.items) ? holder?.items : undefined) ??
    (Array.isArray(holder?.endpoints) ? holder?.endpoints : undefined) ??
    [];
  const items: ImportEndpointResult[] = [];
  for (const raw of arr) {
    if (!isRecord(raw)) continue;
    const id = readId(raw.id) ?? readId(raw.endpointId);
    const method = readString(raw.method)?.toUpperCase();
    const path = readString(raw.path);
    const operationId = readString(raw.operationId) ?? readString(raw.operationID);
    const url = readString(raw.url) ?? readString(raw.apifoxUrl);
    const mockUrl = readString(raw.mockUrl) ?? readString(raw.mockURL);
    const status = readImportStatus(raw.status) ?? readImportStatus(raw.result);
    const error = readString(raw.error) ?? readString(raw.message) ?? readString(raw.errorMessage);
    if (id === undefined && !method && !path && !operationId && !url) continue;
    items.push({ id, method, path, operationId, url, mockUrl, ...(status ? { status } : {}), ...(error ? { error } : {}) });
  }
  return items;
}

/** Apifox 逐条结果取值归一:宽松接收常见写法,不识别的一律不传 */
function readImportStatus(value: unknown): ImportEndpointStatus | undefined {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  switch (text) {
    case "created":
    case "creatednew":
    case "new":
      return "created";
    case "updated":
    case "modified":
      return "updated";
    case "failed":
    case "failure":
    case "error":
      return "failed";
    default:
      return undefined;
  }
}

/* ---------------- 同步报告用的逐接口可寻址索引 ---------------- */

/**
 * 逐接口可寻址信息。官方 import-openapi 只回传 counters/errors；拿不到接口级依据时
 * 按允许的降级口径退回项目页并逐行标注，不做猜测拼装。
 */
export interface SyncEndpointLink {
  name: string;
  method: string;
  path: string;
  /** 接口文档页；只有项目页可用时为项目页（degraded=true），都没有时不出现 */
  apifoxUrl?: string;
  degraded?: boolean;
  apifoxEndpointId?: number;
  mockUrl?: string;
  /** 本次同步的接口级结果；无法归因时不出现（见 EndpointLinks.statuses 归因说明） */
  status?: "created" | "updated" | "failed";
  /** 失败原因文案；Apifox 不指明失败接口时退化为导入错误列表 */
  statusReason?: string;
}

/** 逐接口结果的归因口径:声明本地清单上的接口状态是从哪里来的 */
export interface EndpointStatuses {
  /**
   * apifox:全部行由 Apifox 逐条返回;
   * partial:部分行由 Apifox 逐条返回,其余未归因;
   * inferred:全部由本地推断(远端条目不点名接口时按计数:failed>0 失败、created>0 新建、否则更新);
   * none:无任何接口级依据(dry-run、无端点或 counters 无法推断)。
   */
  source: "apifox" | "partial" | "inferred" | "none";
  /** 推断模式的归因说明,让消费方能声明「这是按合计数推的,不是逐条结果」 */
  reason?: string;
}

export interface EndpointLinks {
  /** per-endpoint 全可定位 / partial 部分可定位 / project 至多项目页 */
  mode: "per-endpoint" | "partial" | "project";
  reason?: string;
  links: SyncEndpointLink[];
  /** 逐接口同步结果的归因口径;调用方未提供归因依据时不出现 */
  statuses?: EndpointStatuses;
}

/** 降级原因文案（JSON 信封、报告页共用），按每行实际结果归因 */
export const ENDPOINT_LINK_NO_MAPPING_REASON = "无法把接口对应到 Apifox 接口 ID 与文档地址，不能逐条生成接口链接";
export const ENDPOINT_LINK_NO_PROJECT_REASON =
  "私有化部署无法推导项目页：这些接口没有可用的接口文档页链接；已取得的接口地址与 Mock 地址仍会保留";
export const ENDPOINT_LINK_PRIVATE_DEPLOY_REASON =
  "apiBaseUrl 不是公网 Apifox 域名（私有化部署），无法推导接口文档页地址";
export const ENDPOINT_LINK_AMBIGUOUS_REASON =
  "Apifox 回传的接口路由映射存在重复或歧义，已跳过这些接口的接口级文档链接";
export const ENDPOINT_LINK_DRY_RUN_REASON = "dry-run 预检未写入 Apifox，不生成接口链接";

/** 逐接口结果归因说明:接口级成败是按导入计数推断的,不是 Apifox 逐条回传 */
export const ENDPOINT_STATUS_INFERRED_REASON =
  "接口级结果按导入计数推断（Apifox 未逐条返回接口状态）：失败计数>0 时全部记为失败，否则按新增/更新计数归因";

/** 公网 Apifox 项目页地址；私有化部署与非法地址返回 undefined。 */
export function projectWebUrl(apiBaseUrl: string, projectId: number): string | undefined {
  if (!(projectId > 0)) return undefined;
  try {
    const host = new URL(apiBaseUrl).hostname.toLowerCase();
    return ["api.apifox.com", "apifox.com", "www.apifox.com"].includes(host)
      ? `https://app.apifox.com/project/${projectId}`
      : undefined;
  } catch {
    // 非法 URL 由上游配置校验拦截,这里按无法推导处理
    return undefined;
  }
}

function routeKey(method: string, path: string): string {
  const trimmed = path.trim();
  return `${method.trim().toUpperCase()} ${trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed}`;
}

/**
 * 接口 → 导入条目。路由是唯一可信主键，命中多条按歧义处理；operationId 只在条目
 * 自身无路由信息、且本次唯一时兜底，避免同名 operationId 把链接串到别的接口。
 */
function matchImportedEndpoint(
  endpoint: EndpointInfo,
  imported: ImportEndpointResult[],
  duplicateOperationIds: Set<string>
): ImportEndpointResult | "ambiguous" | undefined {
  const key = routeKey(endpoint.method, endpoint.path);
  const byRoute = imported.filter((item) => item.method && item.path && routeKey(item.method, item.path) === key);
  if (byRoute.length) return byRoute.length > 1 ? "ambiguous" : byRoute[0];
  if (duplicateOperationIds.has(endpoint.operationId)) return undefined;
  const byOperationId = imported.filter((item) => !item.method && !item.path && item.operationId === endpoint.operationId);
  return byOperationId.length > 1 ? "ambiguous" : byOperationId[0];
}

/** 与 buildEndpointLinks / endpointStatuses 共用的 operationId 重复统计 */
function duplicateOperationIdSet(endpoints: EndpointInfo[]): Set<string> {
  const counts = new Map<string, number>();
  for (const endpoint of endpoints) {
    counts.set(endpoint.operationId, (counts.get(endpoint.operationId) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, n]) => n > 1).map(([id]) => id));
}

export interface BuildEndpointLinksInput {
  endpoints: EndpointInfo[];
  /** Apifox 导入响应回传的逐接口映射（当前官方接口不返回，为空即降级） */
  imported?: ImportEndpointResult[];
  apiBaseUrl: string;
  projectId: number;
  /** 导入计数;提供后按「远端逐条 → 计数推断」给每行接口归因同步结果 */
  counters?: Record<string, number>;
  /** Apifox 返回的导入错误;远端不点名失败接口时退化为每行的归因文案 */
  errors?: { message?: string; code?: string }[];
}

/**
 * 接口清单 → 可寻址索引：直传地址优先、其次按接口 ID 推导；其余行退回项目页并标
 * degraded。mode/reason 按“真正拿到地址的行”统计，缺项目页、歧义、私有化分别归因。
 * 逐接口结果同理:远端逐条状态优先,没有逐条依据时按接口计数整体推断并标注来源。
 */
export function buildEndpointLinks(input: BuildEndpointLinksInput): EndpointLinks {
  const baseUrl = (input.apiBaseUrl ?? "").trim();
  const projectUrl = projectWebUrl(baseUrl, input.projectId);
  const imported = input.imported ?? [];
  const statusAttribution = input.counters === undefined ? undefined : endpointStatuses(input, imported);

  const duplicateOperationIds = duplicateOperationIdSet(input.endpoints);

  const causes: string[] = [];
  let resolved = 0;
  const attributions = statusAttribution?.rows ?? [];
  const links: SyncEndpointLink[] = input.endpoints.map((endpoint, index) => {
    const match = imported.length ? matchImportedEndpoint(endpoint, imported, duplicateOperationIds) : undefined;
    const entry = match === "ambiguous" ? undefined : match;
    const endpointId = entry?.id && entry.id > 0 ? entry.id : undefined;
    const url = entry?.url ?? (endpointId && projectUrl ? `${projectUrl}/apis/api-${endpointId}` : undefined);
    if (url) resolved++;
    const attribution = attributions[index];
    const link: SyncEndpointLink = {
      name: endpoint.summary?.trim() || endpoint.operationId,
      method: endpoint.method,
      path: endpoint.path,
      ...(url ? { apifoxUrl: url } : projectUrl ? { apifoxUrl: projectUrl, degraded: true } : {}),
      ...(endpointId ? { apifoxEndpointId: endpointId } : {}),
      ...(entry?.mockUrl ? { mockUrl: entry.mockUrl } : {}),
      ...(attribution?.status ? { status: attribution.status } : {}),
      ...(attribution?.reason ? { statusReason: attribution.reason } : {}),
    };
    // 每行只归一个主因:歧义 / 有 ID 但缺公网域名 / 已退回项目页 / 无项目页可用
    const cause = url
      ? undefined
      : match === "ambiguous"
        ? ENDPOINT_LINK_AMBIGUOUS_REASON
        : endpointId
          ? ENDPOINT_LINK_PRIVATE_DEPLOY_REASON
          : projectUrl
            ? ENDPOINT_LINK_NO_MAPPING_REASON
            : ENDPOINT_LINK_NO_PROJECT_REASON;
    if (cause && !causes.includes(cause)) causes.push(cause);
    return link;
  });

  if (!links.length) {
    return { mode: "project", links };
  }
  const result: EndpointLinks =
    resolved === links.length
      ? { mode: "per-endpoint", links }
      : { mode: resolved ? "partial" : "project", reason: causes.join("；"), links };
  if (statusAttribution) {
    result.statuses = statusAttribution.summary;
  }
  return result;
}

interface StatusAttribution {
  status: "created" | "updated" | "failed";
  reason?: string;
  endpoint: EndpointInfo;
  /** 该行的状态是否由 Apifox 逐条返回（否则是本地推断或未归因） */
  apifox: boolean;
}

/**
 * 逐接口结果归因:三层口径,逐条远端 > 计数推断 > 未知。
 * 远端逐条带 status 时直接用(并保留 error 文案);远端给了条目但没给状态的行不推断。
 * 没有远端条目时按接口计数整体推断——endpointFailed>0 说明有失败接口但 Apifox 不点名,
 * 只能全部记为失败并附上错误列表;无失败时按 created/updated 计数归因;
 * 接口全部被忽略或计数全缺时无法归因,按「无依据」处理,不算 inferred。
 */
function endpointStatuses(
  input: BuildEndpointLinksInput,
  imported: ImportEndpointResult[]
): { rows: StatusAttribution[]; summary: EndpointStatuses } {
  const counters = input.counters ?? {};
  const counter = (key: string) => {
    const value = counters[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  const failedCount = counter("endpointFailed");
  const createdCount = counter("endpointCreated");
  const updatedCount = counter("endpointUpdated");
  const ignoredCount = counter("endpointIgnored");
  const errorText = (input.errors ?? [])
    .map((item) => item.message || item.code || "")
    .filter(Boolean)
    .join("；");

  const duplicateOperationIds = duplicateOperationIdSet(input.endpoints);

  const rows: StatusAttribution[] = input.endpoints.map((endpoint) => {
    const match = imported.length ? matchImportedEndpoint(endpoint, imported, duplicateOperationIds) : undefined;
    const entry = match === "ambiguous" ? undefined : match;
    if (entry?.status) {
      return { endpoint, status: entry.status, reason: entry.status === "failed" ? entry.error : undefined, apifox: true };
    }
    // 远端给了条目但没给状态:不推断(该行归属"远端逐条"口径的未归因部分)
    if (imported.length) {
      return { endpoint, status: undefined as never, reason: undefined, apifox: false };
    }
    if (failedCount > 0) {
      return { endpoint, status: "failed", reason: errorText || "Apifox 报告了失败接口但未指明是哪条", apifox: false };
    }
    if (createdCount > 0) {
      return { endpoint, status: "created", apifox: false };
    }
    // 接口全部被忽略(KEEP_EXISTING 之类)时不算「更新」:本次没有写入动作
    if (updatedCount > 0 && ignoredCount < input.endpoints.length) {
      return { endpoint, status: "updated", apifox: false };
    }
    return { endpoint, status: undefined as never, reason: undefined, apifox: false };
  });

  const attributed = rows.filter((row) => row.status).length;
  const apifoxRows = rows.filter((row) => row.apifox).length;
  const summary: EndpointStatuses =
    imported.length && apifoxRows === input.endpoints.length && input.endpoints.length > 0
      ? { source: "apifox" }
      : imported.length && apifoxRows > 0
        ? { source: "partial", reason: "Apifox 只为部分接口返回了逐条状态，其余接口无法归因" }
        : !imported.length && attributed > 0
          ? { source: "inferred", reason: ENDPOINT_STATUS_INFERRED_REASON }
          : { source: "none" };
  return { rows, summary };
}

/** 错误链上的单个节点:文本描述、错误名、错误码,以及命中本机地址时的端点(用于识别代理) */
interface ErrorNode {
  name: string;
  text: string;
  code?: string;
  loopback?: string;
}

/** cause 链递归深度上限,防止异常对象自引用或深层嵌套拖垮报错路径 */
const MAX_ERROR_DEPTH = 6;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 错误码既可能是字符串(ECONNRESET),也可能是数字,统一成字符串便于查表 */
function readCode(value: unknown): string | undefined {
  const text = readText(value);
  if (text) {
    return text;
  }
  return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  return normalized === "localhost" || normalized === "::1" || normalized.startsWith("127.");
}

/** 单节点可读文本:以 message 为主,message 未包含 code 时补上,避免丢失 ECONNREFUSED 这类关键码 */
function describeNode(node: Record<string, unknown>): string {
  const message = readText(node.message);
  const code = readCode(node.code);
  if (!code || message.includes(code)) {
    return message;
  }
  return message ? `${message} ${code}` : code;
}

function loopbackEndpoint(node: Record<string, unknown>): string | undefined {
  const host = readText(node.address) || readText(node.hostname);
  if (!host || !isLoopbackHost(host)) {
    return undefined;
  }
  return typeof node.port === "number" ? `${host}:${node.port}` : host;
}

/**
 * 展开错误链。除了标准 cause,还需处理 AggregateError:多地址(IPv4/IPv6)全部失败时
 * undici 会把各地址的错误挂在 errors 上,只读 cause 会漏掉真实原因。
 */
function collectErrorChain(err: unknown): ErrorNode[] {
  const nodes: ErrorNode[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_ERROR_DEPTH || !isRecord(value) || seen.has(value)) {
      return;
    }
    seen.add(value);
    nodes.push({
      name: readText(value.name),
      text: describeNode(value),
      code: readCode(value.code),
      loopback: loopbackEndpoint(value),
    });
    if (Array.isArray(value.errors)) {
      for (const sub of value.errors) {
        visit(sub, depth + 1);
      }
    }
    visit(value.cause, depth + 1);
  };
  visit(err, 0);
  return nodes;
}

function chainText(nodes: ErrorNode[], err: unknown): string {
  return nodes.map((node) => node.text).filter(Boolean).join(": ") || String(err);
}

/**
 * 展开错误链的可读描述。Node 的 fetch 连接失败时只抛 `TypeError: fetch failed`,
 * 真实原因(ECONNREFUSED / ENOTFOUND / 证书错误等)只存在于 err.cause 中;
 * 不展开会把「本地代理未启动」这类可定位问题压成一句无信息量的 "fetch failed"。
 */
export function describeErrorChain(err: unknown): string {
  return chainText(collectErrorChain(err), err);
}

/**
 * 网络请求失败的完整描述。扩展宿主里的 fetch 受 IDE 代理(http.proxy)影响,
 * 因此当失败地址是本机端口、目标主机却在别处时,直接点明代理未启动这一常见原因。
 */
export function formatNetworkFailure(url: string, err: unknown): string {
  const nodes = collectErrorChain(err);
  let message = `网络请求失败(${url}):${chainText(nodes, err)}`;
  const localEndpoint = nodes.find((node) => node.loopback)?.loopback;
  const targetHost = hostOf(url);
  if (localEndpoint && targetHost && !isLoopbackHost(targetHost)) {
    message += `;错误地址 ${localEndpoint} 是本机端口(目标为 ${targetHost}),通常是 IDE/系统代理未启动,请检查代理设置后重试`;
  }
  return message;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/** AbortSignal.timeout 触发时错误既可能是 DOMException,也可能被 undici 包进 cause,故沿链查找 */
function isAbortError(err: unknown): boolean {
  return collectErrorChain(err).some((node) => node.name === "TimeoutError" || node.name === "AbortError");
}
