import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze } from "../pipeline";
import { SourceFile } from "../java/model";

/* ------------------------------------------------------------------ *
 * Issue #14:继承接口/抽象基类的泛型形参按具体类型实例化。
 * `abstract class BaseController<T>` 的签名里引用 `T` 时,
 * 具体 Controller 声明 `BaseController<User>` 应输出 `User`;
 * 未绑定的形参保留原文并告警,而不是静默输出裸 `T`。
 * ------------------------------------------------------------------ */

const SPRING_IMPORTS = "import org.springframework.web.bind.annotation.*;\n";

function files(...entries: [string, string][]): SourceFile[] {
  return entries.map(([fsPath, content]) => ({ fsPath, content }));
}

const USER_DTO = `
package com.example.dto;

public class User {
  /** 用户 ID */
  private Long id;

  /** 用户名 */
  private String name;
}
`;

test("泛型基类:BaseController<User> 的继承方法输出 User 而不是 T", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class BaseController<T> {
  /** 按 ID 查询 */
  @GetMapping("{id}")
  public T get(@PathVariable("id") Long id) { return null; }

  /** 新增 */
  @PostMapping
  public T create(@RequestBody T body) { return null; }
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
import com.example.dto.User;

@RestController
@RequestMapping("/users")
public class UserController extends BaseController<User> {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const list = res.endpoints.find((e) => e.method === "GET")!;
  assert.equal(list.returnType, "User");
  assert.equal(list.declaringType, "BaseController");
  // 响应体指向具体 DTO,而不是未绑定的 T
  const getOp = res.spec.paths["/users/{id}"].get as Record<string, any>;
  assert.equal(getOp.responses["200"].content["*/*"].schema.$ref, "#/components/schemas/User");

  const create = res.endpoints.find((e) => e.method === "POST")!;
  assert.equal(create.returnType, "User");
  assert.equal(create.requestBody!.typeText, "User");
  const postOp = res.spec.paths["/users"].post as Record<string, any>;
  assert.equal(postOp.requestBody.content["application/json"].schema.$ref, "#/components/schemas/User");
  assert.equal(postOp.responses["200"].content["*/*"].schema.$ref, "#/components/schemas/User");
  // 已绑定,不应产生未绑定形参告警
  assert.deepEqual(res.warnings.filter((w) => w.includes("未绑定")), []);
});

test("泛型基类:多级继承逐级传递实参(Mid<U> extends Base<U>)", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class BaseController<T> {
  @GetMapping("{id}")
  public T get(@PathVariable("id") Long id) { return null; }
}
`,
    ],
    [
      "/p/MidController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class MidController<U> extends BaseController<U> {
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
import com.example.dto.User;

@RestController
@RequestMapping("/users")
public class UserController extends MidController<User> {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const get = res.endpoints.find((e) => e.method === "GET")!;
  assert.equal(get.returnType, "User");
  const getOp = res.spec.paths["/users/{id}"].get as Record<string, any>;
  assert.equal(getOp.responses["200"].content["*/*"].schema.$ref, "#/components/schemas/User");
  assert.deepEqual(res.warnings.filter((w) => w.includes("未绑定")), []);
});

test("泛型基类:多级继承在中间层给出实参(Mid extends Base<User>)同样生效", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class BaseController<T> {
  @GetMapping("{id}")
  public T get(@PathVariable("id") Long id) { return null; }
}
`,
    ],
    [
      "/p/UserBaseController.java",
      `package com.example;

${SPRING_IMPORTS}
import com.example.dto.User;

public abstract class UserBaseController extends BaseController<User> {
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
@RestController
@RequestMapping("/users")
public class UserController extends UserBaseController {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  assert.equal(res.endpoints.find((e) => e.method === "GET")!.returnType, "User");
});

test("泛型基类:嵌套泛型实参 Base<List<User>> 按数组展开", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class BaseController<T> {
  @GetMapping
  public T list() { return null; }

  @PostMapping
  public void save(@RequestBody T body) { }
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
import com.example.dto.User;
import java.util.List;

@RestController
@RequestMapping("/users")
public class UserController extends BaseController<List<User>> {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const list = res.endpoints.find((e) => e.method === "GET")!;
  assert.equal(list.returnType, "List<User>");
  const listOp = res.spec.paths["/users"].get as Record<string, any>;
  const schema = listOp.responses["200"].content["*/*"].schema;
  assert.equal(schema.type, "array");
  assert.equal(schema.items.$ref, "#/components/schemas/User");

  const save = res.endpoints.find((e) => e.method === "POST")!;
  assert.equal(save.requestBody!.typeText, "List<User>");
  const saveOp = res.spec.paths["/users"].post as Record<string, any>;
  const bodySchema = saveOp.requestBody.content["application/json"].schema;
  assert.equal(bodySchema.type, "array");
  assert.equal(bodySchema.items.$ref, "#/components/schemas/User");
});

test("泛型基类:参数、返回值与多形参 Map<K, V> 同时替换", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseService.java",
      `package com.example;

${SPRING_IMPORTS}
import java.util.List;
import java.util.Map;

public abstract class BaseService<K, V> {
  /** 按主键批量查询 */
  @PostMapping("/batch")
  public Map<K, List<V>> batch(@RequestBody List<K> keys) { return null; }
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
import com.example.dto.User;

@RestController
@RequestMapping("/users")
public class UserController extends BaseService<Long, User> {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const batch = res.endpoints.find((e) => e.method === "POST")!;
  assert.equal(batch.returnType, "Map<Long, List<User>>");
  assert.equal(batch.requestBody!.typeText, "List<Long>");
  const op = res.spec.paths["/users/batch"].post as Record<string, any>;
  assert.equal(op.requestBody.content["application/json"].schema.type, "array");
  assert.equal(op.requestBody.content["application/json"].schema.items.type, "integer");
  const inner = op.responses["200"].content["*/*"].schema.additionalProperties;
  assert.equal(inner.type, "array");
  assert.equal(inner.items.$ref, "#/components/schemas/User");
});

test("泛型基类:泛型接口被具体接口继承(BaseApi<User>)时同样实例化", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseApi.java",
      `package com.example;

${SPRING_IMPORTS}
public interface BaseApi<T> {
  @GetMapping("{id}")
  T get(@PathVariable("id") Long id);
}
`,
    ],
    [
      "/p/UserApi.java",
      `package com.example;

import com.example.dto.User;

public interface UserApi extends BaseApi<User> {
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
@RestController
@RequestMapping("/users")
public class UserController implements UserApi {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const get = res.endpoints.find((e) => e.method === "GET")!;
  assert.equal(get.returnType, "User");
  assert.equal(get.declaringType, "BaseApi");
});

test("泛型基类:未提供实参时保留 T 并给出明确告警", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class BaseController<T> {
  @GetMapping("{id}")
  public T get(@PathVariable("id") Long id) { return null; }
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
@RestController
@RequestMapping("/raw")
public class UserController extends BaseController {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const get = res.endpoints.find((e) => e.method === "GET")!;
  // 未绑定形参不静默消失,原文保留供人工确认
  assert.equal(get.returnType, "T");
  // 输出侧同以前的兜底口径一致:未识别类型按 object 输出并再提示一次
  const getOp = res.spec.paths["/raw/{id}"].get as Record<string, any>;
  assert.equal(getOp.responses["200"].content["*/*"].schema.type, "object");
  const warnings = res.warnings.filter((w) => w.includes("泛型形参 T 未绑定"));
  assert.equal(warnings.length, 1, res.warnings.join("\n"));
  assert.ok(warnings[0].startsWith("UserController.get: "), warnings[0]);
  assert.ok(warnings[0].includes("BaseController"), warnings[0]);
});

test("泛型基类:方法自身声明的形参遮蔽类型形参,不按父类实参替换", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class BaseController<T> {
  /** 泛型方法:自己的 T 遮蔽类型级 T */
  @PostMapping("/echo")
  public <T> T echo(@RequestBody T body) { return null; }

  @GetMapping("{id}")
  public T get(@PathVariable("id") Long id) { return null; }
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
import com.example.dto.User;

@RestController
@RequestMapping("/users")
public class UserController extends BaseController<User> {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const echo = res.endpoints.find((e) => e.method === "POST")!;
  assert.equal(echo.returnType, "T");
  assert.equal(echo.requestBody!.typeText, "T");
  // 方法级形参不是继承绑定问题,不应报「未绑定」告警
  assert.deepEqual(res.warnings.filter((w) => w.includes("未绑定") || w.includes("无法从继承链推断")), []);
  // 同类的继承方法仍然正常实例化
  assert.equal(res.endpoints.find((e) => e.method === "GET")!.returnType, "User");
});

test("泛型基类:Controller 自身形参的告警措辞区分「未绑定」与「无法推断」", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/PlainController.java",
      `package com.example;

${SPRING_IMPORTS}
@RestController
@RequestMapping("/items")
public class PlainController<T> {
  @GetMapping("{id}")
  public T get(@PathVariable("id") Long id) { return null; }
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  assert.equal(res.endpoints[0].returnType, "T");
  const warnings = res.warnings.filter((w) => w.includes("泛型形参 T"));
  assert.equal(warnings.length, 1, res.warnings.join("\n"));
  assert.ok(warnings[0].includes("无法从继承链推断"), warnings[0]);
});

test("非泛型继承行为不变:参数与返回值原样输出,无额外告警", () => {
  const sources = files(
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class BaseController {
  @GetMapping("{id}")
  public String get(@PathVariable("id") Long id) { return null; }

  @PostMapping
  public String create(@RequestBody String body) { return null; }
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
@RestController
@RequestMapping("/plain")
public class UserController extends BaseController {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const get = res.endpoints.find((e) => e.method === "GET")!;
  assert.equal(get.returnType, "String");
  assert.equal(get.parameters[0].typeText, "Long");
  const create = res.endpoints.find((e) => e.method === "POST")!;
  assert.equal(create.requestBody!.typeText, "String");
  assert.deepEqual(res.warnings.filter((w) => w.includes("未绑定")), []);
});

test("泛型基类:Controller 自身仍带形参(UserController<T> extends Base<T>)时沿链告警一次", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class BaseController<T> {
  @GetMapping("{id}")
  public T get(@PathVariable("id") Long id) { return null; }
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
@RestController
@RequestMapping("/raw")
public class UserController<T> extends BaseController<T> {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const get = res.endpoints.find((e) => e.method === "GET")!;
  assert.equal(get.returnType, "T");
  const warnings = res.warnings.filter((w) => w.includes("泛型形参 T 未绑定"));
  assert.equal(warnings.length, 1, res.warnings.join("\n"));
});

test("泛型基类:继承方法上的 @ApiResponse 额外响应体同样按实参实例化", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
import io.swagger.v3.oas.annotations.media.*;
import io.swagger.v3.oas.annotations.responses.*;

public abstract class BaseController<T> {
  @ApiResponse(responseCode = "400", description = "参数错误", content = @Content(schema = @Schema(implementation = T.class)))
  @GetMapping
  public T get() { return null; }
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
import com.example.dto.User;

@RestController
@RequestMapping("/users")
public class UserController extends BaseController<User> {
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const get = res.endpoints.find((e) => e.method === "GET")!;
  assert.deepEqual(get.extraResponses, [{ code: "400", description: "参数错误", schemaText: "User" }]);
  const op = res.spec.paths["/users"].get as Record<string, any>;
  assert.equal(op.responses["400"].content["*/*"].schema.$ref, "#/components/schemas/User");
});

test("泛型基类:本类声明的同名方法(覆写)优先,不按父类形参替换", () => {
  const sources = files(
    ["/p/dto/User.java", USER_DTO],
    [
      "/p/BaseController.java",
      `package com.example;

${SPRING_IMPORTS}
public abstract class BaseController<T> {
  @GetMapping("{id}")
  public T get(@PathVariable("id") Long id) { return null; }
}
`,
    ],
    [
      "/p/UserController.java",
      `package com.example;

${SPRING_IMPORTS}
import com.example.dto.User;

@RestController
@RequestMapping("/users")
public class UserController extends BaseController<User> {
  @Override
  @GetMapping("{id}")
  public User get(@PathVariable("id") Long id) { return null; }
}
`,
    ]
  );
  const res = analyze(sources, { title: "t" });
  const gets = res.endpoints.filter((e) => e.method === "GET");
  assert.equal(gets.length, 1);
  assert.equal(gets[0].returnType, "User");
  assert.equal(gets[0].declaringType, undefined);
  assert.ok(gets[0].fsPath.endsWith("UserController.java"));
});

/* ---------- Q-7:组合实参沿继承链的递归实例化 ---------- */

/** 基类返回 T;中间层用组合实参继承;具体 Controller 给出最终类型 */
function chainReturn(returnType: string, midExtends: string, concreteExtends: string) {
  const res = analyze(
    files(
      [
        "/q/Base.java",
        `package com.example;
${SPRING_IMPORTS}
public abstract class Base<T> {
  @GetMapping("/list")
  public ${returnType} list() { return null; }
}
`,
      ],
      [
        "/q/Mid.java",
        `package com.example;

public abstract class Mid<U> ${midExtends} { }
`,
      ],
      [
        "/q/UserController.java",
        `package com.example;
${SPRING_IMPORTS}
@RestController
@RequestMapping("/u")
public class UserController ${concreteExtends} { }
`,
      ]
    ),
    { title: "t" }
  );
  return res;
}

test("Q-7:中间层组合实参 Base<List<U>> 递归实例化为 List<String>,不残留 U", () => {
  const res = chainReturn("T", "extends Base<java.util.List<U>>", "extends Mid<String>");
  assert.equal(res.endpoints[0].returnType, "java.util.List<String>");
  assert.ok(!res.warnings.some((w) => w.includes("未识别的类型 U")), "不得残留未识别 U: " + res.warnings.join("|"));
});

test("Q-7:中间层数组实参 Base<U[]> 合并维度输出 String[],不静默丢维度", () => {
  const res = chainReturn("T", "extends Base<U[]>", "extends Mid<String>");
  assert.equal(res.endpoints[0].returnType, "String[]");
});

test("Q-7:三层嵌套组合实参 Base<Map<String, List<U>>> 逐层替换", () => {
  const res = chainReturn("T", "extends Base<java.util.Map<String, java.util.List<U>>>", "extends Mid<String>");
  assert.equal(res.endpoints[0].returnType, "java.util.Map<String, java.util.List<String>>");
});

test("Q-7 回归:中间层裸形参 Base<U> 与包装 List<T> 行为不变", () => {
  assert.equal(chainReturn("T", "extends Base<U>", "extends Mid<String>").endpoints[0].returnType, "String");
  assert.equal(
    chainReturn("java.util.List<T>", "extends Base<U>", "extends Mid<String>").endpoints[0].returnType,
    "java.util.List<String>"
  );
});
