import { EndpointInfo } from "../java/model";

/**
 * Problems 面板落点(纯逻辑,便于单测)。
 *
 * 解析告警本身只带「文件 + 可选行号」,这里把它翻译成诊断落点:
 * - 有行号 → 定位到该行(列 0..行尾);
 * - 只有文件 → 定位到该行首列(VS Code 的 Range 必须具体到行列,不能只给文件);
 * 并把「同文件同文案」合并成一条,避免一行里堆出重复诊断。
 */
export interface ProblemEntry {
  /** 源文件绝对路径 */
  fsPath: string;
  /** 1 基行号;缺省时为 1(只定位到文件) */
  line: number;
  message: string;
  severity: "warning" | "error";
  /** 诊断去重键(同文件 + 同文案视为同一条) */
  key: string;
}

function keyOf(fsPath: string, message: string): string {
  return `${fsPath}\u0000${message}`;
}

/**
 * 解析告警 → Problems 面板条目。
 * `warnings` 是纯文本,分三种落点:
 * - `Controller.method: ...` → 定位到该接口声明行;
 * - `/abs/Foo.java: ...`(解析失败告警)→ 定位到文件首行;
 * - 其余全局告警(依赖 jar、规则文件等)没有文件/行信息,无法放进 Problems 面板,跳过,
 *   避免在空路径上造出假诊断(仍保留在原有文本/结果面板通道)。
 */
export function problemEntriesOf(
  warnings: string[],
  endpoints: EndpointInfo[],
  severity: "warning" | "error" = "warning"
): ProblemEntry[] {
  const seen = new Set<string>();
  const out: ProblemEntry[] = [];
  const byMethod = new Map<string, EndpointInfo>();
  for (const ep of endpoints) {
    if (!ep.methodName) {
      continue;
    }
    const key = `${ep.controller}.${ep.methodName}`;
    if (!byMethod.has(key)) {
      byMethod.set(key, ep);
    }
  }
  for (const warning of warnings) {
    const prefix = /^([^:]+?)\s*:/.exec(warning)?.[1]?.trim() ?? "";
    const ep = prefix ? byMethod.get(prefix) : undefined;
    // 解析失败告警的首段本身就是源文件路径(如 `/ws/Foo.java`),没有接口可归属
    const fileOnly = !ep && /\.java$/i.test(prefix) ? prefix : "";
    const fsPath = ep?.fsPath ?? fileOnly;
    if (!fsPath) {
      continue;
    }
    const line = ep?.methodRange?.startLine ?? 1;
    const key = keyOf(fsPath, warning);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      fsPath,
      line,
      message: warning,
      severity,
      key,
    });
  }
  return out;
}

/**
 * import 错误能归属到文件时同样落点:
 * Apifox 的导入错误文案常以 `[METHOD] /path` 开头(说明是哪个接口失败),
 * 命中则把错误挂到该接口的声明行;结构化字段(method/path)存在时优先用字段。
 * 归属不到任何接口的错误保持纯文本(返回空数组),不臆造位置。
 */
export interface ImportErrorLike {
  message?: string;
  code?: string;
  method?: string;
  path?: string;
}

/** 从错误文案里抽出 `[GET] /users/{id}` 形态的路由;抽不到返回 undefined */
function routeOf(error: ImportErrorLike): string | undefined {
  if (error.method && error.path) {
    return `${error.method.toUpperCase()} ${error.path}`;
  }
  const message = error.message ?? "";
  const match = /\[([A-Za-z]+)\]\s*(\/\S*)/.exec(message);
  return match ? `${match[1].toUpperCase()} ${match[2]}` : undefined;
}

export function importErrorEntries(
  errors: ImportErrorLike[],
  endpoints: EndpointInfo[]
): ProblemEntry[] {
  const byRoute = new Map<string, EndpointInfo>();
  for (const ep of endpoints) {
    byRoute.set(`${ep.method.toUpperCase()} ${ep.path}`, ep);
  }
  const out: ProblemEntry[] = [];
  const seen = new Set<string>();
  for (const error of errors) {
    const message = error.message ?? error.code;
    const route = routeOf(error);
    const endpoint = route ? byRoute.get(route) : undefined;
    if (!message || !endpoint) {
      continue;
    }
    const key = keyOf(endpoint.fsPath, message);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      fsPath: endpoint.fsPath,
      line: endpoint.methodRange?.startLine && endpoint.methodRange.startLine > 0 ? endpoint.methodRange.startLine : 1,
      message,
      severity: "error",
      key,
    });
  }
  return out;
}
