import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze, analyzeSubset } from "../pipeline";
import { SourceFile } from "../java/model";

/* ------------------------------------------------------------------ *
 * Issue #55:异步返回类型解包。
 * CompletableFuture / CompletionStage / Callable / DeferredResult 与
 * ResponseEntity / Mono 同等对待,可嵌套解壳;Mono<Void>/DeferredResult<Void>
 * 无响应体;裸包装类型降级为空 body 并告警;SseEmitter 标注 text/event-stream。
 * ------------------------------------------------------------------ */

function analyzeSources(sources: Record<string, string>) {
  const files: SourceFile[] = Object.entries(sources).map(([name, content]) => ({
    fsPath: `/mem/${name}.java`,
    content,
  }));
  return analyze(files, { title: "async" });
}

function op(out: ReturnType<typeof analyze>, path: string, verb = "get"): Record<string, any> {
  return (out.spec.paths[path] as Record<string, any>)[verb] as Record<string, any>;
}

const RESP = `
package com.example;

public class Resp {
  private Long id;
  private String name;
}
`;

const CONTROLLER = `
package com.example;

import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.context.request.async.DeferredResult;
import org.springframework.web.servlet.mvc.method.annotation.ResponseBodyEmitter;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

@RestController
@RequestMapping("/async")
public class AsyncController {
  @GetMapping("/cf")
  public CompletableFuture<Resp> cf() { return null; }

  @GetMapping("/cs")
  public CompletionStage<Resp> cs() { return null; }

  @GetMapping("/callable")
  public Callable<Resp> callable() { return null; }

  @GetMapping("/deferred")
  public DeferredResult<Resp> deferred() { return null; }

  @GetMapping("/nested")
  public CompletableFuture<ResponseEntity<Resp>> nested() { return null; }

  @GetMapping("/mono")
  public Mono<Resp> mono() { return null; }

  @GetMapping("/flux")
  public Flux<Resp> flux() { return null; }

  @GetMapping("/sse")
  public SseEmitter sse() { return null; }

  @GetMapping("/emitter")
  public ResponseBodyEmitter emitter() { return null; }

  @GetMapping("/cf-void")
  public CompletableFuture<Void> cfVoid() { return null; }

  @GetMapping("/deferred-void")
  public DeferredResult<Void> deferredVoid() { return null; }

  @GetMapping("/mono-void")
  public Mono<Void> monoVoid() { return null; }

  @GetMapping("/bare-cf")
  public CompletableFuture bareCf() { return null; }

  @GetMapping("/bare-cs")
  public CompletionStage bareCs() { return null; }
}
`;

test("#55 异步返回类型渲染为泛型实参响应(CompletableFuture/CompletionStage/Callable/DeferredResult)", () => {
  const out = analyzeSources({ Resp: RESP, AsyncController: CONTROLLER });
  for (const [path, verb] of [
    ["/async/cf", "get"],
    ["/async/cs", "get"],
    ["/async/callable", "get"],
    ["/async/deferred", "get"],
  ] as const) {
    const response = op(out, path, verb).responses["200"];
    assert.deepEqual(response.content["*/*"].schema, { $ref: "#/components/schemas/Resp" }, path);
  }
  assert.ok(out.spec.components!.schemas["Resp"], "Resp 模型应被登记");
});

test("#55 嵌套解壳:CompletableFuture<ResponseEntity<Resp>> 渲染 Resp", () => {
  const out = analyzeSources({ Resp: RESP, AsyncController: CONTROLLER });
  const response = op(out, "/async/nested").responses["200"];
  assert.deepEqual(response.content["*/*"].schema, { $ref: "#/components/schemas/Resp" });
});

test("#55 Mono/Flux 既有口径不回归:单值引用、Flux 展开为数组", () => {
  const out = analyzeSources({ Resp: RESP, AsyncController: CONTROLLER });
  assert.deepEqual(op(out, "/async/mono").responses["200"].content["*/*"].schema, {
    $ref: "#/components/schemas/Resp",
  });
  assert.deepEqual(op(out, "/async/flux").responses["200"].content["*/*"].schema, {
    type: "array",
    items: { $ref: "#/components/schemas/Resp" },
  });
});

test("#55 SseEmitter/ResponseBodyEmitter 标注 text/event-stream 且不产出 body schema", () => {
  const out = analyzeSources({ Resp: RESP, AsyncController: CONTROLLER });
  for (const path of ["/async/sse", "/async/emitter"]) {
    const response = op(out, path).responses["200"];
    assert.deepEqual(Object.keys(response.content), ["text/event-stream"], path);
    assert.equal(response.content["text/event-stream"].schema, undefined, "SSE 不应误渲染业务对象");
    assert.match(response.content["text/event-stream"].description, /SSE/);
    assert.equal(JSON.stringify(response).includes("#/components/schemas/Resp"), false);
  }
});

test("#55 void 语义:CompletableFuture<Void>/DeferredResult<Void>/Mono<Void> 无响应体", () => {
  const out = analyzeSources({ Resp: RESP, AsyncController: CONTROLLER });
  for (const path of ["/async/cf-void", "/async/deferred-void", "/async/mono-void"]) {
    assert.equal(op(out, path).responses["200"].content, undefined, path);
  }
});

test("#55 裸包装类型降级为空 body 并告警,不抛错", () => {
  const out = analyzeSources({ Resp: RESP, AsyncController: CONTROLLER });
  for (const path of ["/async/bare-cf", "/async/bare-cs"]) {
    assert.equal(op(out, path).responses["200"].content, undefined, path);
  }
  const bare = out.warnings.filter((w) => w.includes("裸包装类型"));
  assert.equal(bare.length, 2, out.warnings.join(" | "));
  assert.ok(bare.some((w) => w.includes("AsyncController.bareCf") && w.includes("CompletableFuture")), bare.join("|"));
  assert.ok(bare.some((w) => w.includes("AsyncController.bareCs") && w.includes("CompletionStage")), bare.join("|"));
});

test("#55 字段级透明解壳:CompletableFuture<Resp> 字段渲染为 Resp,不产生容器模型", () => {
  const out = analyzeSources({
    Resp: RESP,
    Holder: `
package com.example;
import java.util.concurrent.CompletableFuture;
public class Holder {
  private CompletableFuture<Resp> pending;
  private CompletionStage<Resp> stage;
  private java.util.concurrent.Callable<Resp> task;
  private DeferredResult<Resp> deferred;
}`,
    HolderController: `
package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
public class HolderController {
  @GetMapping("/holder")
  public Holder holder() { return null; }
}`,
  });
  const holder = out.spec.components!.schemas["Holder"];
  for (const field of ["pending", "stage", "task", "deferred"]) {
    assert.deepEqual(holder.properties![field], { $ref: "#/components/schemas/Resp" }, field);
  }
  const names = Object.keys(out.spec.components!.schemas);
  assert.equal(names.some((n) => /CompletableFuture|CompletionStage|Callable|DeferredResult/.test(n)), false, names.join(","));
});

test("#55 无泛型实参的 Callable/DeferredResult 同样降级为空 body 并告警", () => {
  const out = analyzeSources({
    BareController: `
package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
public class BareController {
  @GetMapping("/bare-callable")
  public java.util.concurrent.Callable bareCallable() { return null; }
  @GetMapping("/bare-deferred")
  public org.springframework.web.context.request.async.DeferredResult bareDeferred() { return null; }
}`,
  });
  assert.equal(op(out, "/bare-callable").responses["200"].content, undefined);
  assert.equal(op(out, "/bare-deferred").responses["200"].content, undefined);
  const bare = out.warnings.filter((w) => w.includes("裸包装类型"));
  assert.equal(bare.length, 2, out.warnings.join(" | "));
  assert.ok(bare.some((w) => w.includes("Callable")), bare.join("|"));
  assert.ok(bare.some((w) => w.includes("DeferredResult")), bare.join("|"));
});

test("#55 裸包装类型告警按 Controller.method 口径归属,单接口同步时能被正确过滤", () => {
  const files: SourceFile[] = [
    {
      fsPath: "/mem/BareController.java",
      content: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
public class BareController {
  @GetMapping("/one")
  public java.util.concurrent.CompletableFuture one() { return null; }
  @GetMapping("/two")
  public java.util.concurrent.CompletableFuture two() { return null; }
}`,
    },
  ];
  const out = analyzeSubset(files, { title: "t" }, (e) => e.path === "/one");
  const bare = out.warnings.filter((w) => w.includes("裸包装类型"));
  assert.equal(bare.length, 1, out.warnings.join(" | "));
  assert.match(bare[0], /^BareController\.one:/);
});

test("#55 组合:@ResponseStatus(CREATED) + CompletableFuture<Resp> 保留 201,200 仍解壳出响应体", () => {
  const out = analyzeSources({
    Resp: RESP,
    CreatedController: `
package com.example;
import java.util.concurrent.CompletableFuture;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
@RestController
public class CreatedController {
  @PostMapping("/created")
  @ResponseStatus(HttpStatus.CREATED)
  public CompletableFuture<Resp> create() { return null; }
}`,
  });
  const responses = op(out, "/created", "post").responses;
  assert.ok(responses["201"], Object.keys(responses).join(","));
  // @ResponseStatus 只声明额外状态码(既有口径:额外响应不带 schema),成功响应体仍按解壳后的实参渲染
  assert.deepEqual(responses["200"].content["*/*"].schema, { $ref: "#/components/schemas/Resp" });
});

test("#55 包装类型不因 jar 索引缺失而告警(CompletableFuture/Callable 等视为已知内置)", () => {
  const out = analyzeSources({ Resp: RESP, AsyncController: CONTROLLER });
  const unresolved = out.warnings.filter((w) => w.includes("未识别的类型"));
  assert.deepEqual(unresolved, []);
});

test("#55 限定名与数组实参同样正确:java.util.concurrent.CompletableFuture<Resp[]>、java.lang.Void", () => {
  const out = analyzeSources({
    Resp: RESP,
    QualifiedController: `
package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
public class QualifiedController {
  @GetMapping("/q-array")
  public java.util.concurrent.CompletableFuture<Resp[]> array() { return null; }
  @GetMapping("/q-void")
  public java.util.concurrent.CompletableFuture<java.lang.Void> qualifiedVoid() { return null; }
  @GetMapping("/q-nested")
  public org.springframework.http.ResponseEntity<reactor.core.publisher.Mono<Resp>> nestedMono() { return null; }
}`,
  });
  assert.deepEqual(op(out, "/q-array").responses["200"].content["*/*"].schema, {
    type: "array",
    items: { $ref: "#/components/schemas/Resp" },
  });
  assert.equal(op(out, "/q-void").responses["200"].content, undefined);
  assert.deepEqual(op(out, "/q-nested").responses["200"].content["*/*"].schema, { $ref: "#/components/schemas/Resp" });
});
