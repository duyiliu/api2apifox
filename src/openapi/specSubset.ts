import { EndpointInfo } from "../java/model";
import { OpenApiSpec } from "./builder";

/**
 * 把一个完整 spec 裁成只含指定接口的子集(多根工作区分组同步用):
 * paths 按 `method path` 精确过滤,components/schemas 原样保留
 * (多余的模型定义对 Apifox 导入无害,且组间类型常互相引用)。
 */
export function filterSpecToEndpoints(spec: OpenApiSpec, endpoints: EndpointInfo[]): OpenApiSpec {
  const wanted = new Set(endpoints.map((ep) => `${ep.method.toLowerCase()} ${ep.path}`));
  const paths: OpenApiSpec["paths"] = {};
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const kept: Record<string, unknown> = {};
    for (const [verb, op] of Object.entries(item as Record<string, unknown>)) {
      if (wanted.has(`${verb} ${path}`)) {
        kept[verb] = op;
      }
    }
    if (Object.keys(kept).length) {
      paths[path] = kept as never;
    }
  }
  return { ...spec, paths };
}
