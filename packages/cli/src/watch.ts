/**
 * api2apifox watch：监听工作区 Java 源码变更，防抖后自动重新 export / sync（Issue #51）。
 *
 * 设计要点（只做可靠、可测的最小闭环）：
 *  - 监听范围与扫描口径一致：递归监听项目根，只关心 `.java` 变更，且变更文件要落在
 *    include/exclude 口径内（复用 core 的 glob 判定，避免 watch 与 scan 看到不同集合）。
 *  - 防抖：一个窗口内多次保存合并成一轮；运行中再次变更排到下一轮，不并发。
 *  - 解析报错不退出：每轮失败只打印诊断，继续监听。
 *  - 不做「增量只解析变更文件」——那是 #9/#47 的范畴；这里每轮走既有全量分析，
 *    正确性优先，并明确写进文档，避免把「没变快」误读成缺陷。
 *  - Ctrl+C 优雅退出；`--watch-max-runs` 供 CI/测试在 N 轮后正常退出。
 */

import * as path from "node:path";

export interface WatchOptions {
  projectRoot: string;
  /** 变更合并窗口（毫秒） */
  debounceMs: number;
  /** 最多执行轮次；0 = 一直监听 */
  maxRuns: number;
  /** 扫描 include/exclude 口径（与 analyzeProject 一致） */
  include: string[];
  exclude: string[];
  /** 单轮执行；返回本轮是否成功（失败也要继续监听） */
  run: (changed: string[]) => Promise<{ ok: boolean; summary: string }>;
  /** 输出一行状态（默认写 stderr，不污染 export 的 stdout 产物） */
  log?: (line: string) => void;
  /** 可注入的取消信号（测试用） */
  signal?: AbortSignal;
}

export interface WatchResult {
  /** 实际执行的轮次 */
  runs: number;
  /** 成功轮次 */
  okRuns: number;
  /** 失败轮次（解析/同步报错，已记录但未退出） */
  failedRuns: number;
  /** 触发的变更文件总数（去重后累计） */
  changedFiles: number;
  /** 是否因取消/maxRuns 正常结束 */
  stopped: "max-runs" | "signal" | "closed";
}

/**
 * 判断某文件是否属于 watch 关注的源码（口径与 scan 的 include/exclude 一致）。
 * include 匹配的是相对项目根的路径；exclude 同理。绝对路径统一按项目根裁剪后再比对。
 */
export function matchesWatchScope(file: string, include: string[], exclude: string[], projectRoot = ""): boolean {
  const normalized = file.replace(/\\/g, "/");
  if (!normalized.endsWith(".java")) {
    return false;
  }
  const rel = projectRoot && normalized.startsWith(projectRoot.replace(/\\/g, "/"))
    ? normalized.slice(projectRoot.replace(/\\/g, "/").replace(/\/+$/, "").length + 1)
    : normalized;
  const included = include.length ? matchPatterns(include, rel) : true;
  return included && !matchPatterns(exclude, rel);
}

/** 简化的 glob 匹配：支持 `**`、`*`、`?`，用于单文件路径判定 */
function matchPatterns(patterns: string[], file: string): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(file));
}

function globToRegExp(pattern: string): RegExp {
  let out = "";
  const p = pattern.replace(/\\/g, "/");
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        // `**/` 匹配零或多级目录
        if (p[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if ("\\^$+.()|{}[]".includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  return new RegExp(`^${out}$`);
}

/**
 * 运行 watch 循环。返回统计；不抛错（单轮失败只累计 failedRuns）。
 * `deps.watch` 让测试可以注入假监听器。
 */
export async function runWatch(
  options: WatchOptions,
  deps: {
    /** 启动监听；返回 dispose。每次 fs 事件回调 changedPaths */
    watch: (onChange: (paths: string[]) => void) => { close: () => void };
  }
): Promise<WatchResult> {
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const result: WatchResult = { runs: 0, okRuns: 0, failedRuns: 0, changedFiles: 0, stopped: "closed" };

  let pending: Set<string> = new Set();
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let rerun = false;
  let finished = false;
  /** 收到停止请求时若本轮正在跑，先记下原因，等本轮收尾再真正结束（统计才完整） */
  let pendingStop: WatchResult["stopped"] | undefined;

  const finish = (stopped: WatchResult["stopped"]) => {
    if (finished) {
      return;
    }
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (running) {
      pendingStop = stopped;
      return;
    }
    finished = true;
    result.stopped = stopped;
    handle.close();
    resolveDone();
  };

  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const runOnce = async () => {
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    const changed = [...pending];
    pending = new Set();
    if (!changed.length) {
      running = false;
      return;
    }
    result.runs += 1;
    result.changedFiles += changed.length;
    try {
      const outcome = await options.run(changed);
      if (outcome.ok) {
        result.okRuns += 1;
        log(`[watch] 第 ${result.runs} 轮完成:${outcome.summary}`);
      } else {
        result.failedRuns += 1;
        log(`[watch] 第 ${result.runs} 轮失败(继续监听):${outcome.summary}`);
      }
    } catch (error) {
      // 单轮异常不退出：解析/同步报错后用户修好文件应能自动恢复
      result.failedRuns += 1;
      log(`[watch] 第 ${result.runs} 轮异常(继续监听):${error instanceof Error ? error.message : String(error)}`);
    }
    running = false;
    if (pendingStop) {
      finish(pendingStop);
      return;
    }
    if (options.maxRuns > 0 && result.runs >= options.maxRuns) {
      finish("max-runs");
      return;
    }
    if (rerun) {
      rerun = false;
      void runOnce();
    }
  };

  const schedule = (paths: string[]) => {
    if (finished || pendingStop) {
      return;
    }
    let added = false;
    for (const p of paths) {
      const abs = path.resolve(p);
      if (!matchesWatchScope(abs, options.include, options.exclude, options.projectRoot)) {
        continue;
      }
      pending.add(abs);
      added = true;
    }
    if (!added) {
      return;
    }
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      void runOnce();
    }, options.debounceMs);
  };

  const handle = deps.watch(schedule);

  const onAbort = () => finish("signal");
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) {
    finish("signal");
  }

  await done;
  options.signal?.removeEventListener("abort", onAbort);
  return result;
}
