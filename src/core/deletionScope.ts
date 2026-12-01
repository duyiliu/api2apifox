/**
 * Issue #20 删除传播的范围守卫。
 *
 * deleteUnmatchedResources 由 Apifox 按「项目里没有匹配」判定,与本次同步覆盖了什么无关。
 * 只要这次同步没有覆盖整个工作区,开启它就会把没覆盖到的接口与数据模型一起删掉:
 *  - 子集同步(--file / --endpoint / 单文件 / 单接口 / 勾选);
 *  - 扫描范围被 include / exclude 收窄(CLI 的 --include/--exclude、扩展的
 *    apifoxHelper.include/exclude)—— 表面上仍是「整个工作区」,实际只解析了一部分源码。
 *
 * 因此只有「整个工作区 + 默认扫描范围」才允许删除,其余情况显式关闭并留下说明。
 */

/** 默认扫描范围:与 resolveConfig / 扩展 getSettings 的默认值同源 */
export const DEFAULT_SCAN_INCLUDE: readonly string[] = ["**/src/main/java/**/*.java"];
export const DEFAULT_SCAN_EXCLUDE: readonly string[] = [
  "**/target/**",
  "**/build/**",
  "**/src/test/**",
  "**/sample/**",
  "**/.*/**",
];

export type SyncScopeType = "workspace" | "file" | "endpoint" | "tag" | "path" | "selection";

export interface DeletionScopeInput {
  /** 本次同步是否请求删除(命令行开关或配置文件的最终值) */
  requested: boolean;
  scopeType: SyncScopeType;
  /** 面向用户的同步范围名称;缺省用 scopeType(CLI 的文案依赖它) */
  scopeLabel?: string;
  /** 实际生效的扫描包含 glob;缺省表示未显式配置,按默认范围处理 */
  include?: readonly string[];
  /** 实际生效的扫描排除 glob;缺省表示未显式配置,按默认范围处理 */
  exclude?: readonly string[];
}

export interface DeletionScopeResult {
  enabled: boolean;
  /** 关闭删除时给用户看的说明;不删除本身不构成失败 */
  notice?: string;
}

/**
 * 扫描范围是否**至少**覆盖默认范围(顺序与分隔符差异不影响判定)。
 *
 * 判定必须保守:只有能证明「默认会扫到的文件这次也会扫到」才允许删除。
 *  - include 是并集语义,包含全部默认 glob 才说明没有漏掉默认文件;
 *  - exclude 是减法语义,必须是默认排除集的子集(少排除一些只会扫得更多)。
 * 无法证明的情况(例如 `--include` 换成自定义包路径)一律按收窄处理。
 */
export function isAtLeastDefaultScanScope(
  include: readonly string[] | undefined,
  exclude: readonly string[] | undefined
): boolean {
  return (
    containsAll(include ?? DEFAULT_SCAN_INCLUDE, DEFAULT_SCAN_INCLUDE) &&
    isSubsetOf(exclude ?? DEFAULT_SCAN_EXCLUDE, DEFAULT_SCAN_EXCLUDE)
  );
}

/**
 * 判定本次同步能否真正删除未匹配资源。
 * 关闭时返回 notice,调用方必须把它展示给用户,避免「以为删了/以为没删」。
 */
export function resolveDeletionScope(input: DeletionScopeInput): DeletionScopeResult {
  if (!input.requested) {
    return { enabled: false };
  }
  if (input.scopeType !== "workspace") {
    const label = input.scopeLabel ?? input.scopeType;
    return {
      enabled: false,
      notice:
        `删除传播只在「整个工作区」全量同步时生效,本次范围为 ${label},` +
        "已自动关闭删除,未删除任何接口或数据模型",
    };
  }
  if (!isAtLeastDefaultScanScope(input.include, input.exclude)) {
    return {
      enabled: false,
      notice:
        "删除传播只在「整个工作区」全量同步时生效,本次扫描范围被 include/exclude 收窄," +
        "已自动关闭删除,未删除任何接口或数据模型;" +
        "如确需镜像同步,请把 include/exclude 恢复为默认扫描范围",
    };
  }
  return { enabled: true };
}

function containsAll(actual: readonly string[], expected: readonly string[]): boolean {
  const have = normalizeGlobs(actual);
  return [...normalizeGlobs(expected)].every((glob) => have.has(glob));
}

function isSubsetOf(actual: readonly string[], allowed: readonly string[]): boolean {
  const have = normalizeGlobs(allowed);
  return [...normalizeGlobs(actual)].every((glob) => have.has(glob));
}

function normalizeGlobs(list: readonly string[]): Set<string> {
  return new Set(list.map((glob) => glob.trim().replace(/\\/g, "/")));
}
