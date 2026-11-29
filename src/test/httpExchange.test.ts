import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze, analyzeSubset } from "../pipeline";
import { SourceFile } from "../java/model";

const CLIENT_SOURCE = `
package com.example.client;

import org.springframework.web.service.annotation.DeleteExchange;
import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;
import org.springframework.web.service.annotation.PatchExchange;
import org.springframework.web.service.annotation.PostExchange;
import org.springframework.web.service.annotation.PutExchange;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;

/** 订单服务下游契约 */
@HttpExchange("/order")
public interface OrderClient {

    /** 查询订单 */
    @GetExchange("/{id}")
    OrderVO get(@PathVariable("id") Long id);

    /** 创建订单 */
    @PostExchange(consumes = "application/json")
    OrderVO create(@RequestBody OrderCreateRequest body, @RequestHeader("X-Trace") String trace);

    /** 列表 */
    @GetExchange
    java.util.List<OrderVO> list(@RequestParam("status") String status, @RequestParam(value = "page", required = false) Integer page);

    /** 删除 */
    @DeleteExchange("/{id}")
    void remove(@PathVariable Long id);
}
`;

const DTO_SOURCES = `
package com.example.client;

public class OrderVO {
    /** 订单号 */
    private Long id;
    private String title;
}
`;

const CONTROLLER_SOURCE = `
package com.example.web;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PingController {
    @GetMapping("/ping")
    public String ping() { return "ok"; }
}
`;

function files(...contents: [string, string][]): SourceFile[] {
  return contents.map(([fsPath, content]) => ({ fsPath, content }));
}

const clientFile: [string, string] = ["/mem/OrderClient.java", CLIENT_SOURCE];
const controllerFile: [string, string] = ["/mem/PingController.java", CONTROLLER_SOURCE];

test("默认关闭:不开启 includeHttpExchange 时 @HttpExchange 接口不产接口", () => {
  const res = analyze(files(clientFile, controllerFile), { title: "t" });
  assert.equal(res.endpoints.filter((e) => e.controller === "OrderClient").length, 0);
  // 服务端接口不受影响
  assert.ok(res.endpoints.some((e) => e.controller === "PingController"));
});

test("@HttpExchange(\"/order\") + @GetExchange(\"/{id}\") 产出 GET /order/{id}", () => {
  const res = analyze(files(clientFile), { title: "t", includeHttpExchange: true });
  const ep = res.endpoints.find((e) => e.method === "GET" && e.path === "/order/{id}");
  assert.ok(ep, "应产出 GET /order/{id}");
  assert.equal(ep.flavor, "http-exchange");
  assert.equal(ep.controller, "OrderClient");
  // 路径变量正常关联
  const op = res.spec.paths["/order/{id}"].get as Record<string, any>;
  assert.equal(op.parameters[0].name, "id");
  assert.equal(op.parameters[0].in, "path");
});

test("多方法映射:Get/Post/Delete 各产一条,路径与方法正确", () => {
  const res = analyze(files(clientFile), { title: "t", includeHttpExchange: true });
  const keys = res.endpoints.map((e) => `${e.method} ${e.path}`).sort();
  assert.deepEqual(keys, [
    "DELETE /order/{id}",
    "GET /order",
    "GET /order/{id}",
    "POST /order",
  ]);
});

test("tag 带 client: 前缀,与服务端接口区分", () => {
  const res = analyze(files(clientFile, controllerFile), { title: "t", includeHttpExchange: true });
  const clientEp = res.endpoints.find((e) => e.controller === "OrderClient");
  assert.equal(clientEp?.tag, "client:OrderClient");
  const serverEp = res.endpoints.find((e) => e.controller === "PingController");
  assert.equal(serverEp?.tag, "PingController");
});

test("参数语义与 Spring MVC 对齐:@RequestParam/@RequestHeader/@RequestBody", () => {
  const res = analyze(files(clientFile, ["/mem/OrderVO.java", DTO_SOURCES]), {
    title: "t",
    includeHttpExchange: true,
  });
  const list = res.spec.paths["/order"].get as Record<string, any>;
  const names = list.parameters.map((p: any) => `${p.name}:${p.required}`).sort();
  assert.deepEqual(names, ["page:false", "status:true"]);

  const create = res.spec.paths["/order"].post as Record<string, any>;
  // @RequestHeader 默认必填(与 Spring MVC 一致)
  const trace = create.parameters.find((p: any) => p.name === "X-Trace");
  assert.equal(trace.in, "header");
  assert.equal(trace.required, true);
  // @RequestBody 解析为 JSON 请求体
  assert.ok(create.requestBody);
});

test("accept/contentType 映射 produces/consumes(类级 + 方法级)", () => {
  const src: SourceFile[] = [{
    fsPath: "/mem/MediaClient.java",
    content: `
package com.example.client;

import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;
import org.springframework.web.service.annotation.PostExchange;

@HttpExchange(url = "/media", accept = "application/json", contentType = "application/json")
public interface MediaClient {
    @GetExchange("/list")
    String list();

    @PostExchange(value = "/upload", contentType = "multipart/form-data")
    String upload(@org.springframework.web.bind.annotation.RequestBody String body);
}
`,
  }];
  const res = analyze(src, { title: "t", includeHttpExchange: true });
  const listEp = res.endpoints.find((e) => e.method === "GET");
  // 类级 accept/contentType -> produces/consumes
  assert.deepEqual(listEp?.produces, ["application/json"]);
  assert.deepEqual(listEp?.consumes, ["application/json"]);
  const uploadEp = res.endpoints.find((e) => e.method === "POST");
  // 方法级 contentType 覆盖类级 -> consumes;accept 仍继承类级
  assert.deepEqual(uploadEp?.consumes, ["multipart/form-data", "application/json"]);
  assert.deepEqual(uploadEp?.produces, ["application/json"]);
  const upload = res.spec.paths["/media/upload"].post as Record<string, any>;
  // requestBody 的 media types 取自 consumes(方法级在前)
  assert.ok(upload.requestBody.content["multipart/form-data"], "contentType 应落到 requestBody content");
});

test("url/value 属性均作路径;无路径属性时走类级前缀", () => {
  const src: SourceFile[] = [{
    fsPath: "/mem/MultiClient.java",
    content: `
package com.example.client;

import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;

@HttpExchange(url = "/multi")
public interface MultiClient {
    @GetExchange(url = "/a")
    String a();

    @GetExchange(value = "/b")
    String b();
}
`,
  }];
  const res = analyze(src, { title: "t", includeHttpExchange: true });
  const keys = res.endpoints.map((e) => `${e.method} ${e.path}`).sort();
  assert.deepEqual(keys, ["GET /multi/a", "GET /multi/b"]);
});

test("analyzeSubset 同样受开关控制", () => {
  const all = files(clientFile, controllerFile);
  const off = analyzeSubset(all, { title: "t" }, (e) => e.controller === "OrderClient");
  assert.equal(off.endpoints.length, 0);
  const on = analyzeSubset(all, { title: "t", includeHttpExchange: true }, (e) => e.controller === "OrderClient");
  assert.equal(on.endpoints.length, 4);
});

test("未开开关时 FeignClient/Spring MVC 解析无回归", () => {
  const feign: SourceFile[] = [{
    fsPath: "/mem/UserClient.java",
    content: `
package com.example.client;

import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;

@FeignClient(name = "user", path = "/users")
public interface UserClient {
    @GetMapping("/{id}")
    String get(@PathVariable("id") Long id);
}
`,
  }];
  const res = analyze([...feign, { fsPath: controllerFile[0], content: controllerFile[1] }], { title: "t" });
  // Feign 仍正常解析
  const feignEp = res.endpoints.find((e) => e.flavor === "feign");
  assert.ok(feignEp);
  assert.equal(feignEp.path, "/users/{id}");
  // HttpExchange 未开时不解析
  assert.equal(res.endpoints.filter((e) => e.flavor === "http-exchange").length, 0);
});
