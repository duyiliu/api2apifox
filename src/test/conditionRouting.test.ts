import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze, dedupeEndpointsWithDropped } from "../pipeline";
import { EndpointInfo, SourceFile } from "../java/model";

/* ------------------------------------------------------------------ *
 * Issue #54: @RequestMapping(params/headers) 条件路由
 *  - 同 method+path 同 flavor 的条件接口被 dedupe 丢弃时必须告警(含两处
 *    Controller.method 与条件文本),不再静默;
 *  - 无条件重复与跨风格(Feign vs spring-mvc)去重行为与告警数量不回归;
 *  - conditionDocMode=description/query 时条件写入文档(description / 参数)。
 * ------------------------------------------------------------------ */

function src(name: string, content: string): SourceFile {
  return { fsPath: `/proj/src/main/java/demo/${name}`, content };
}

const CONDITIONAL = src(
  "ListController.java",
  `import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/api")
public class ListController {
  @GetMapping(value = "/list", params = "v=1")
  public String listV1() { return "v1"; }

  @GetMapping(value = "/list", params = "v=2")
  public String listV2() { return "v2"; }
}
`
);

const PLAIN_DUP = src(
  "PlainController.java",
  `import org.springframework.web.bind.annotation.*;
@RestController
public class PlainController {
  @GetMapping("/a") public String a1() { return null; }
  @GetMapping("/a") public String a2() { return null; }
}
`
);

test("条件路由:同 method+path 的 params 条件接口 dedupe 保留一条并告警", () => {
  const out = analyze([CONDITIONAL], { title: "t" });
  // dedupe 只保留一条(OpenAPI 的 method+path 键装不下两条)
  assert.deepEqual(out.endpoints.map((e) => `${e.method} ${e.path}`), ["GET /api/list"]);
  // 告警:两处 controller.method 与条件文本都要出现
  const hit = out.warnings.filter((w) => w.includes("listV1") && w.includes("listV2"));
  assert.equal(hit.length, 1, `应恰好一条条件冲突告警:${JSON.stringify(out.warnings)}`);
  assert.ok(hit[0].includes("params"), "告警应含条件种类");
  assert.ok(hit[0].includes("v=1") || hit[0].includes("v=2"), "告警应含条件表达式");
});

test("条件路由:headers 条件同样被识别并告警", () => {
  const file = src(
    "HController.java",
    `import org.springframework.web.bind.annotation.*;
@RestController
public class HController {
  @GetMapping(value = "/h", headers = "X-V=1") public String h1() { return null; }
  @GetMapping(value = "/h", headers = "X-V=2") public String h2() { return null; }
}
`
  );
  const out = analyze([file], { title: "t" });
  assert.equal(out.endpoints.length, 1);
  const hit = out.warnings.filter((w) => w.includes("h1") && w.includes("h2"));
  assert.equal(hit.length, 1);
  assert.ok(hit[0].includes("headers"));
});

test("回归:无条件同 method+path 真重复保持静默(不新增条件告警)", () => {
  const out = analyze([PLAIN_DUP], { title: "t" });
  assert.equal(out.endpoints.length, 1);
  assert.equal(
    out.warnings.filter((w) => w.includes("条件路由")).length,
    0,
    `无条件重复不应新增条件告警:${JSON.stringify(out.warnings)}`
  );
});

test("回归:跨风格 Feign vs spring-mvc 的 sticky 覆盖不产生条件告警", () => {
  const feign = src(
    "ApiClient.java",
    `import org.springframework.web.bind.annotation.*;
@FeignClient("svc")
public interface ApiClient {
  @GetMapping("/x") String x();
}
`
  );
  const ctrl = src(
    "XController.java",
    `import org.springframework.web.bind.annotation.*;
@RestController
public class XController implements ApiClient {
  @Override public String x() { return null; }
}
`
  );
  const out = analyze([feign, ctrl], { title: "t" });
  assert.equal(out.endpoints.length, 1);
  assert.equal(
    out.warnings.filter((w) => w.includes("条件路由")).length,
    0,
    `跨风格 sticky 不应产生条件告警:${JSON.stringify(out.warnings)}`
  );
});

test("conditionDocMode=description:被丢弃条件接口写入保留端点描述", () => {
  const out = analyze([CONDITIONAL], { title: "t", conditionDocMode: "description" });
  assert.equal(out.endpoints.length, 1);
  const get = out.spec.paths["/api/list"].get as { description?: string };
  assert.ok(get.description?.includes("listV2"), "描述应含被丢弃方法名");
  assert.ok(get.description?.includes("v=2"), "描述应含条件表达式");
});

test("conditionDocMode=query:正条件提升为 required query 参数并标注 enum", () => {
  const out = analyze([CONDITIONAL], { title: "t", conditionDocMode: "query" });
  const get = out.spec.paths["/api/list"].get as {
    parameters?: { name: string; in: string; required: boolean; schema: { enum?: string[] } }[];
  };
  const v = get.parameters?.find((p) => p.name === "v");
  assert.ok(v, "应有 v query 参数");
  assert.equal(v!.in, "query");
  assert.equal(v!.required, true);
  assert.deepEqual(v!.schema.enum, ["2"]);
});

test("conditionDocMode=off(默认):spec 无参数与描述改动,仅告警", () => {
  const out = analyze([CONDITIONAL], { title: "t" });
  const get = out.spec.paths["/api/list"].get as { parameters?: unknown[]; description?: string };
  assert.equal(get.parameters, undefined);
  assert.ok(!get.description?.includes("v=2"));
});

test("dedupeEndpointsWithDropped:同 flavor 冲突入 dropped,跨风格覆盖不入", () => {
  const mk = (over: Partial<EndpointInfo>): EndpointInfo =>
    ({
      method: "GET",
      path: "/x",
      tag: "t",
      operationId: "op",
      parameters: [],
      fsPath: "/f.java",
      controller: "C",
      flavor: "spring-mvc",
      ...over,
    } as EndpointInfo);
  const dropped = dedupeEndpointsWithDropped([
    mk({ controller: "C1", methodName: "m1" }),
    mk({ controller: "C2", methodName: "m2" }),
    mk({ method: "GET", path: "/y", flavor: "feign" }),
    mk({ method: "GET", path: "/y", flavor: "spring-mvc", controller: "SC" }),
  ]);
  assert.equal(dropped.kept.length, 2);
  // C2 与 C1 同 flavor 冲突入 dropped;feign 被 spring-mvc sticky 覆盖属跨风格,不入 dropped
  assert.deepEqual(dropped.dropped.map((e) => e.controller), ["C2"]);
});
