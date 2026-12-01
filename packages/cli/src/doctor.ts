/**
 * api2apifox doctor：首次接入体检（只读）。
 *
 * 逐项给出 OK / WARN / FAIL 与修复建议，让「盲配 → 撞 401 → 翻日志」变成一次定位：
 *  1. 配置解析：.api2apifox.json 是否可读、字段是否合法、include/exclude 是否可用；
 *  2. token 鉴权：调 GET /v1/teams 验证，401 与网络错误分别给指引；
 *  3. 项目归属：配置的 projectId 是否在该 token 可见的项目里；
 *  4. 依赖发现：Maven 仓库路径与依赖 jar 索引规模；
 *  5. 干跑扫描：完整 scan 计数（接口/模型/告警），绝不调用 importOpenapi。
 *
 * 全程只读：只发 GET，不写远端；输出不回显 token 明文。
 */

import * as path from "node:path";
import { ApifoxClient } from "../../../src/apifox/client";
import { ProjectAnalysisResult, ResolvedConfigResult } from "../../../src/core/types";
import { discoverMavenRepos } from "../../../src/java/jarIndex";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  /** 稳定标识（程序化消费用），如 config / auth / project / dependencies / scan */
  name: string;
  status: DoctorStatus;
  /** 一句话结论 */
  message: string;
  /** 可执行的修复建议；ok 时通常省略 */
  hint?: string;
  /** 该项的结构化细节（计数、路径等），不含 token */
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  /** 任一项 fail 时为 false（对应退出码 1） */
  ok: boolean;
}

/** 收集 doctor 各项结果；单项抛错只影响该项，不中断后续检查 */
export class DoctorCollector {
  private readonly checks: DoctorCheck[] = [];

  add(check: DoctorCheck): void {
    this.checks.push(check);
  }

  report(): DoctorReport {
    return { checks: this.checks, ok: !this.checks.some((item) => item.status === "fail") };
  }
}

/** 1. 配置解析：resolveConfig 已经失败时不会进到这里；这里只核对可用性 */
export function checkConfig(resolved: ResolvedConfigResult, collector: DoctorCollector): void {
  const config = resolved.config;
  if (!resolved.configFile) {
    collector.add({
      name: "config",
      status: "warn",
      message: "未找到 .api2apifox.json，当前使用默认值",
      hint: "在项目根创建 .api2apifox.json（或用 --config 指定），或让扩展执行「导出 CLI 配置」",
      details: { configFile: null, include: config.include, exclude: config.exclude },
    });
    return;
  }
  if (!config.include.length) {
    collector.add({
      name: "config",
      status: "fail",
      message: "include 为空，扫描不到任何 Java 文件",
      hint: "把 include 恢复为 **/src/main/java/**/*.java，或删掉该键使用默认值",
      details: { configFile: resolved.configFile },
    });
    return;
  }
  collector.add({
    name: "config",
    status: "ok",
    message: `配置可读：${resolved.configFile}`,
    details: { configFile: resolved.configFile, include: config.include, exclude: config.exclude },
  });
}

/**
 * 2. 鉴权 + 3. 项目归属：共用一个 client，token 缺失时直接 FAIL 并跳过网络。
 * 返回值仅用于结构化细节，不包含 token。
 */
export async function checkAuthAndProject(
  resolved: ResolvedConfigResult,
  collector: DoctorCollector,
  clientFactory: (baseUrl: string, token: string) => ApifoxClient = (baseUrl, token) =>
    new ApifoxClient(baseUrl, token, undefined, undefined, undefined, { retryCount: resolved.config.retryCount })
): Promise<void> {
  if (!resolved.token) {
    collector.add({
      name: "auth",
      status: "fail",
      message: "未配置访问令牌，无法验证账号",
      hint: "设置环境变量 API2APIFOX_TOKEN，或使用 --token 传入（不要写进仓库）",
    });
    collector.add({
      name: "project",
      status: "fail",
      message: "未配置令牌，跳过项目归属检查",
      hint: "先解决 auth 项，再重跑 doctor",
    });
    return;
  }

  const client = clientFactory(resolved.config.apiBaseUrl, resolved.token);
  let projects;
  try {
    projects = await client.listProjects();
  } catch (error) {
    const status = (error as { status?: number }).status;
    const reason = error instanceof Error ? error.message : String(error);
    if (status === 401) {
      collector.add({
        name: "auth",
        status: "fail",
        message: "令牌被拒绝（HTTP 401）",
        hint: "令牌已过期或无权限：在 Apifox「账号设置 → 访问令牌」重新生成后更新 API2APIFOX_TOKEN",
      });
    } else if (status === 403) {
      collector.add({
        name: "auth",
        status: "fail",
        message: "令牌无权访问开放 API（HTTP 403）",
        hint: "确认令牌属于 Apifox 开放 API 且有团队权限，而不是客户端登录态",
      });
    } else {
      collector.add({
        name: "auth",
        status: "fail",
        message: `无法连接 Apifox：${reason}`,
        hint: "检查网络/代理与 apiBaseUrl；自建实例请确认地址可达",
      });
    }
    collector.add({
      name: "project",
      status: "fail",
      message: "鉴权失败，跳过项目归属检查",
      hint: "先解决 auth 项，再重跑 doctor",
    });
    return;
  }

  collector.add({
    name: "auth",
    status: "ok",
    message: "令牌有效",
    details: { projectCount: projects.length },
  });

  const projectId = resolved.config.projectId;
  if (projectId <= 0) {
    collector.add({
      name: "project",
      status: "fail",
      message: "未配置 projectId",
      hint: "用 --project-id 或 .api2apifox.json 的 projectId 指定目标项目",
      details: { visible: projects.map(projectSummary) },
    });
    return;
  }
  const matched = projects.find((project) => project.id === projectId);
  if (!matched) {
    collector.add({
      name: "project",
      status: "fail",
      message: `projectId ${projectId} 不在当前令牌可见的项目里`,
      hint: "从下方可见项目列表挑选正确 ID，或确认令牌所属团队",
      details: { visible: projects.map(projectSummary) },
    });
    return;
  }
  collector.add({
    name: "project",
    status: "ok",
    message: `项目可达：${matched.name}${matched.teamName ? `（${matched.teamName}）` : ""}`,
    details: { projectId, name: matched.name, teamName: matched.teamName },
  });
}

function projectSummary(project: { id: number; name: string; teamName?: string }): Record<string, unknown> {
  return { id: project.id, name: project.name, ...(project.teamName ? { teamName: project.teamName } : {}) };
}

/** 依赖发现：与 analyzeProject 用同一发现链（显式配置 + JetBrains + ~/.m2），只读不构建索引 */
export async function discoverDependencyRepos(resolved: ResolvedConfigResult): Promise<string[]> {
  return discoverMavenRepos(
    resolved.config.dependencyRepos.map((repo) =>
      path.isAbsolute(repo) ? repo : path.resolve(resolved.config.projectRoot, repo)
    )
  );
}

/** 4. 依赖发现：Maven 仓库与 jar 索引规模（索引由 analyze 构建，这里只读结果） */
export function checkDependencies(analyzed: ProjectAnalysisResult, collector: DoctorCollector, repos: string[]): void {
  const warnings = analyzed.warnings.filter((item) => /jar|仓库|pom/i.test(item));
  if (!repos.length) {
    collector.add({
      name: "dependencies",
      status: "warn",
      message: "未发现本地 Maven 仓库，依赖类型将回退为裸类型",
      hint: "确认 ~/.m2 存在，或用 --dependency-repo 指定本地仓库",
      details: { repos: [], jarWarnings: warnings.length },
    });
    return;
  }
  collector.add({
    name: "dependencies",
    status: warnings.length ? "warn" : "ok",
    message: warnings.length
      ? `发现 ${repos.length} 个 Maven 仓库，但依赖解析有 ${warnings.length} 条告警`
      : `发现 ${repos.length} 个 Maven 仓库，依赖类型可还原`,
    ...(warnings.length ? { hint: "查看 warnings 明细，确认 pom 坐标或 jar 路径是否正确" } : {}),
    details: { repos, jarWarnings: warnings.length },
  });
}

/** 5. 干跑扫描：完整 scan 计数；doctor 绝不写远端 */
export function checkScan(analyzed: ProjectAnalysisResult, collector: DoctorCollector): void {
  const schemaCount = Object.keys(analyzed.spec.components?.schemas ?? {}).length;
  if (!analyzed.scannedFiles) {
    collector.add({
      name: "scan",
      status: "fail",
      message: "没有扫描到任何 Java 源文件",
      hint: "检查 include/exclude 与项目根路径；确认源码位于 src/main/java",
      details: { scannedFiles: 0, endpointCount: 0, schemaCount: 0 },
    });
    return;
  }
  if (!analyzed.endpoints.length) {
    collector.add({
      name: "scan",
      status: "warn",
      message: `扫描了 ${analyzed.scannedFiles} 个 Java 文件，但没有发现 REST 接口`,
      hint: "确认 Controller 使用 @RestController/@RequestMapping；如需解析声明式客户端，开启 includeHttpExchange",
      details: { scannedFiles: analyzed.scannedFiles, endpointCount: 0, schemaCount },
    });
    return;
  }
  collector.add({
    name: "scan",
    status: "ok",
    message: `扫描到 ${analyzed.scannedFiles} 个 Java 文件、${analyzed.endpoints.length} 个接口、${schemaCount} 个模型`,
    details: {
      scannedFiles: analyzed.scannedFiles,
      skippedFiles: analyzed.skippedFiles,
      endpointCount: analyzed.endpoints.length,
      schemaCount,
      warningCount: analyzed.warnings.length,
    },
  });
}
