import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze } from "../pipeline";
import { SourceFile } from "../java/model";

/* ------------------------------------------------------------------ *
 * Issue #57：老注解体系兜底。
 *
 * 现状核对：swagger 2 的 @ApiOperation(value/notes)、@ApiResponses、
 * @ApiModelProperty(value/example/required) 在 main 上已经生效（本文件前半段
 * 作为回归固定这些行为）；真正的缺口是：
 *  - @ApiParam(example) 只读了 description,example 被丢；
 *  - JAXB @XmlElement(name) / @XmlTransient（老 Jersey/JAX-RS 项目）完全没读。
 * ------------------------------------------------------------------ */

const FILES: SourceFile[] = [
  {
    fsPath: "/mem/Order.java",
    content: `
package com.example;
import com.fasterxml.jackson.annotation.JsonProperty;
import io.swagger.annotations.ApiModel;
import io.swagger.annotations.ApiModelProperty;
import javax.xml.bind.annotation.XmlElement;
import javax.xml.bind.annotation.XmlTransient;
@ApiModel(value = "订单", description = "订单模型")
public class Order {
  @ApiModelProperty(value = "状态 1-成功 2-失败", example = "1", required = true)
  @XmlElement(name = "status_code")
  private String status;
  @JsonProperty("jsonName")
  @XmlElement(name = "xmlName")
  private String both;
  @XmlTransient
  private String internal;
}
`,
  },
  {
    fsPath: "/mem/OrderController.java",
    content: `
package com.example;
import io.swagger.annotations.*;
import org.springframework.web.bind.annotation.*;
@Api(tags = "订单")
@RestController
public class OrderController {
  @ApiOperation(value = "查询订单", notes = "长描述：按 id 查询")
  @ApiResponses({
    @ApiResponse(code = 404, message = "订单不存在"),
    @ApiResponse(code = 500, message = "服务异常")
  })
  @GetMapping("/order")
  public Order get(
      @ApiParam(value = "订单号", example = "A-1", required = true) @RequestParam("id") String id) {
    return null;
  }
}
`,
  },
];

test("#57 swagger 2 的接口 summary/长描述/错误响应已生效（回归）", () => {
  const spec = analyze(FILES, { title: "t" }).spec;
  const op = spec.paths["/order"].get as { summary?: string; description?: string; responses: Record<string, { description?: string }> };
  assert.equal(op.summary, "查询订单");
  assert.equal(op.description, "长描述：按 id 查询");
  assert.equal(op.responses["404"]?.description, "订单不存在");
  assert.equal(op.responses["500"]?.description, "服务异常");
});

test("#57 @ApiParam(example) 必须进 OpenAPI parameter.example", () => {
  const spec = analyze(FILES, { title: "t" }).spec;
  const param = (spec.paths["/order"].get as { parameters: { name: string; example?: string; description?: string }[] }).parameters[0];
  assert.equal(param.name, "id");
  assert.equal(param.description, "订单号");
  assert.equal(param.example, "A-1", "@ApiParam(example) 此前被静默丢弃");
});

test("#57 @ApiModelProperty(value/example/required) 已生效（回归）", () => {
  const spec = analyze(FILES, { title: "t" }).spec;
  const schema = spec.components!.schemas["Order"];
  // 既有优先级：@ApiModel(value) 优先于 description（历史行为，保持不变）
  assert.equal(schema.description, "订单");
  const prop = schema.properties?.["status_code"] as { description?: string; example?: string } | undefined;
  assert.ok(prop, `属性名应按 @XmlElement(name) 输出:${JSON.stringify(Object.keys(schema.properties ?? {}))}`);
  assert.equal(prop!.description, "状态 1-成功 2-失败");
  assert.equal(prop!.example, "1");
  assert.deepEqual(schema.required, ["status_code"]);
});

test("#57 JAXB @XmlTransient 字段不进 schema", () => {
  const spec = analyze(FILES, { title: "t" }).spec;
  const schema = spec.components!.schemas["Order"];
  assert.equal(schema.properties?.["internal"], undefined, "@XmlTransient 字段应被排除");
});

test("#57 @JsonProperty 优先于 @XmlElement(name)", () => {
  const spec = analyze(FILES, { title: "t" }).spec;
  const props = Object.keys(spec.components!.schemas["Order"].properties ?? {});
  assert.ok(props.includes("jsonName"), `@JsonProperty 应压过 @XmlElement:${JSON.stringify(props)}`);
  assert.ok(!props.includes("xmlName"));
});
