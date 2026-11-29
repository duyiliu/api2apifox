/**
 * 删除传播的差异计算(Issue #20)。
 *
 * Apifox 的 import-openapi 在 `deleteUnmatchedResources=true` 时,会删除
 * 「项目中已存在、但在导入数据里不存在」的**接口和数据模型**。这是破坏性操作,
 * 执行前必须先算出到底会删掉什么。
 *
 * 远端现状来自只读的 export-openapi 快照,本地期望来自即将导入的 spec,
 * 两侧都是 OpenAPI 文档,因此这里只做纯函数比对,不做任何 I/O。
 *
 * 比对键:
 *  - 接口:`METHOD + path`(与 Apifox 判断「同一接口」的口径一致);
 *  - 数据模型:`components.schemas` 的键名。
 */

/** 将被删除的一个接口 */
export interface DeletedEndpoint {
  method: string;
  path: string;
  /** 远端文档里的 summary(若有),用于让用户认出这是哪个接口 */
  summary?: string;
}

/** 将被删除的一个数据模型 */
export interface DeletedSchema {
  name: string;
}

/** 删除传播的预览结果 */
export interface DeletionPreview {
  /** 远端有、本地 spec 里没有的接口,按 path 再按 method 排序 */
  endpoints: DeletedEndpoint[];
  /** 远端有、本地 spec 里没有的数据模型,按名字排序 */
  schemas: DeletedSchema[];
  /** 是否真的会删掉东西(调用方据此决定要不要打断用户) */
  hasDeletions: boolean;
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

type JsonObject = Record<string, unknown>;

/**
 * 比对远端快照与本地 spec,给出删除传播会删掉的接口与数据模型。
 *
 * 任一参数不是对象(远端导出失败、返回了非法结构)时抛错:静默返回空清单
 * 会让用户以为「没有东西会被删」,而实际同步仍可能删掉远端资源。
 */
export function computeDeletionPreview(remote: unknown, local: unknown): DeletionPreview {
  if (!isObject(remote)) {
    throw new Error("无法计算删除预览:远端导出的 OpenAPI 文档不是对象");
  }
  if (!isObject(local)) {
    throw new Error("无法计算删除预览:本地 OpenAPI 文档不是对象");
  }

  const remotePaths = asObject(remote.paths);
  const localPaths = asObject(local.paths);
  const endpoints: DeletedEndpoint[] = [];

  for (const [apiPath, remoteItem] of Object.entries(remotePaths)) {
    if (!isObject(remoteItem)) {
      continue;
    }
    const localItem = asObject(localPaths[apiPath]);
    for (const method of HTTP_METHODS) {
      const remoteOp = remoteItem[method];
      if (!isObject(remoteOp) || isObject(localItem[method])) {
        continue;
      }
      const summary = typeof remoteOp.summary === "string" && remoteOp.summary.trim() ? remoteOp.summary.trim() : undefined;
      endpoints.push({ method: method.toUpperCase(), path: apiPath, ...(summary ? { summary } : {}) });
    }
  }

  const remoteSchemas = asObject(asObject(remote.components).schemas);
  const localSchemas = asObject(asObject(local.components).schemas);
  const schemas: DeletedSchema[] = Object.keys(remoteSchemas)
    .filter((name) => !Object.prototype.hasOwnProperty.call(localSchemas, name))
    .sort((left, right) => left.localeCompare(right))
    .map((name) => ({ name }));

  endpoints.sort((left, right) => left.path.localeCompare(right.path) || left.method.localeCompare(right.method));

  return { endpoints, schemas, hasDeletions: endpoints.length > 0 || schemas.length > 0 };
}

function asObject(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
