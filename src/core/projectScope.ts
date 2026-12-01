import * as path from "path";
import { EndpointInfo } from "../java/model";

/**
 * 多根工作区的「项目作用域」:一个工作区文件夹里含 pom.xml / build.gradle 时视为
 * 可独立绑定 Apifox 项目的服务工程(与 Issue #10 的识别规则一致)。
 *
 * 纯逻辑模块(不 import vscode),便于 node 单测;文件系统存在性由调用方注入。
 */

/** 判定为可绑定项目的工作区标记文件 */
export const PROJECT_MARKERS = ["pom.xml", "build.gradle", "build.gradle.kts"] as const;

export interface WorkspaceFolderLike {
  uri: { fsPath: string };
  name?: string;
}

export interface ProjectFolderLike extends WorkspaceFolderLike {
  /** 命中哪个标记文件(展示/诊断用) */
  marker: string;
}

/** 工作区文件夹是否为可绑定 Apifox 项目的工程根(含构建文件) */
export function isProjectFolder(folder: WorkspaceFolderLike, exists: (p: string) => boolean): boolean {
  return markerOf(folder, exists) !== undefined;
}

/** 命中的工程标记文件名;不是工程根返回 undefined */
export function markerOf(folder: WorkspaceFolderLike, exists: (p: string) => boolean): string | undefined {
  const root = folder.uri.fsPath;
  for (const marker of PROJECT_MARKERS) {
    try {
      if (exists(path.join(root, marker))) {
        return marker;
      }
    } catch {
      // 不可探测视为无标记
    }
  }
  return undefined;
}

/**
 * 需要独立项目绑定的工作区文件夹(保持传入顺序):
 * - 多根工作区:只取含构建标记的文件夹(纯文档/前端文件夹不参与按项目同步);
 *   全部文件夹都无标记时返回空(退回工作区级单一绑定语义)。
 * - 单根或无工作区:恒为空数组,调用方走旧的单一项目路径。
 */
export function projectFoldersOf(
  folders: readonly WorkspaceFolderLike[] | undefined,
  exists: (p: string) => boolean
): ProjectFolderLike[] {
  if (!folders || folders.length <= 1) {
    return [];
  }
  const scoped: ProjectFolderLike[] = [];
  for (const folder of folders) {
    const marker = markerOf(folder, exists);
    if (marker) {
      scoped.push({ ...folder, marker });
    }
  }
  return scoped;
}

/** 源文件路径归属哪个工作区文件夹(fsPath 前缀匹配,嵌套时取最长前缀) */
export function folderOfFile(
  fsPath: string,
  folders: readonly WorkspaceFolderLike[]
): WorkspaceFolderLike | undefined {
  const normalized = normalize(fsPath);
  let best: WorkspaceFolderLike | undefined;
  let bestLen = -1;
  for (const folder of folders) {
    const root = normalize(folder.uri.fsPath);
    if (normalized === root || normalized.startsWith(`${root}/`)) {
      if (root.length > bestLen) {
        best = folder;
        bestLen = root.length;
      }
    }
  }
  return best;
}

/** 接口归属的工作区文件夹根(fsPath 为主,继承接口看 ownerFsPath) */
export function folderKeyOfEndpoint(
  ep: Pick<EndpointInfo, "fsPath" | "ownerFsPath">,
  folders: readonly WorkspaceFolderLike[]
): string | undefined {
  const folder =
    folderOfFile(ep.ownerFsPath ?? "", folders) ?? folderOfFile(ep.fsPath, folders);
  return folder ? normalize(folder.uri.fsPath) : undefined;
}

/** 按工作区文件夹分组接口;不在任何文件夹下的进 "" 组 */
export function groupEndpointsByFolder(
  endpoints: EndpointInfo[],
  folders: readonly WorkspaceFolderLike[]
): Map<string, EndpointInfo[]> {
  const groups = new Map<string, EndpointInfo[]>();
  for (const ep of endpoints) {
    const key = folderKeyOfEndpoint(ep, folders) ?? "";
    const list = groups.get(key);
    if (list) {
      list.push(ep);
    } else {
      groups.set(key, [ep]);
    }
  }
  return groups;
}

/**
 * 勾选存储键:多根下「文件夹根 → method path」,单根/未分组保持历史键 `method path`,
 * 使已有单根工作区的勾选记录直接兼容(无需迁移)。
 */
export function checkedKeyOf(
  ep: Pick<EndpointInfo, "method" | "path">,
  folderKey: string | undefined
): string {
  // 不可见分隔符:URI/方法名都不会出现 NUL,杜绝 `/aGET /x` 形态粘连
  return folderKey ? `${folderKey}\u0000${ep.method} ${ep.path}` : `${ep.method} ${ep.path}`;
}

/**
 * 多根分组下子集同步的基线 scopeKey。整项目 workspace scope 不附加文件夹:
 * 基线已经按 projectId 分区,切文件夹绑定不同项目天然互不污染;同 projectId 的多个
 * 文件夹会合并成一个项目级同步目标,也应共享同一条 workspace 基线。子集 scope 额外
 * 附加目标文件夹指纹,避免同 method+path/同名目录在不同文件夹下互相覆盖。
 */
export function baselineScopeKeyOf(baseScopeKey: string, folderKey: string | undefined, multiRoot: boolean): string {
  if (!multiRoot || baseScopeKey === "workspace") {
    return baseScopeKey;
  }
  const folderPart = folderKey || "unmanaged";
  return `${baseScopeKey}@folder:${folderPart}`;
}

function normalize(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}
