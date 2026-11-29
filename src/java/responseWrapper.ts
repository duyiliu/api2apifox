/**
 * 响应外壳类型清单(按 Spring MVC / WebFlux 的返回语义分类)。
 *
 * builder 与 schemaResolver 共用同一份定义,避免两处列表漂移
 * (此前 builder 的解壳正则漏了 Flux/Optional,resolver 又漏了异步返回类型)。
 */

/** 透明解壳:响应体就是泛型实参,可任意嵌套(如 ResponseEntity<CompletableFuture<X>>) */
export const TRANSPARENT_RESPONSE_WRAPPERS = new Set([
  "ResponseEntity",
  "HttpEntity",
  "Mono",
  "CompletableFuture",
  "CompletionStage",
  "Callable",
  "DeferredResult",
]);

/**
 * 容器形态:泛型实参不能直接替换外壳 —— Flux 展开为数组、Optional 加可空、
 * Page 系列展开为分页对象,由 schemaResolver 按各自口径处理。
 */
export const SHAPED_RESPONSE_WRAPPERS = new Set([
  "Flux",
  "Optional",
  "Page",
  "PageImpl",
  "Slice",
  "IPage",
  "PageInfo",
]);

/** SSE 发射器:没有泛型业务体,响应标注 text/event-stream 且不产出 body schema */
export const SSE_RESPONSE_TYPES = new Set(["SseEmitter", "ResponseBodyEmitter"]);

/** 全部包装类型名(类型索引解析时跳过,不做 jar 查找) */
export const RESPONSE_WRAPPER_NAMES = new Set([
  ...TRANSPARENT_RESPONSE_WRAPPERS,
  ...SHAPED_RESPONSE_WRAPPERS,
]);
