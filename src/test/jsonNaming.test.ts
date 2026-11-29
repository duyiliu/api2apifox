import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze } from "../pipeline";
import { ClassInfo, SourceFile } from "../java/model";
import { loadPropertiesFiles } from "../config/helperProperties";
import { applyJsonNaming, readJsonNaming } from "../java/jacksonNaming";

function dtoAnalyze(dtoSource: string, extraFiles: SourceFile[] = [], rules?: ReturnType<typeof loadPropertiesFiles>) {
  const files: SourceFile[] = [
    { fsPath: "/mem/UserDto.java", content: dtoSource },
    {
      fsPath: "/mem/UserController.java",
      content: `
package com.example;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/users")
public class UserController {
  @GetMapping("/one")
  public UserDto one() { return null; }
}
`,
    },
    ...extraFiles,
  ];
  return analyze(files, { title: "t", rules });
}

function propsOf(out: ReturnType<typeof analyze>, name = "UserDto") {
  return out.spec.components!.schemas[name].properties!;
}

test("@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class):userName → user_name", () => {
  const out = dtoAnalyze(`
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
public class UserDto {
  private String userName;
  private Integer userAge;
  private String id;
}
`);
  const props = propsOf(out);
  assert.deepEqual(Object.keys(props).sort(), ["id", "user_age", "user_name"]);
  assert.equal(props.user_name.type, "string");
  assert.equal(props.user_age.type, "integer");
  assert.ok(!props.userName);
});

test("@JsonProperty 与 @JsonProperty(field.name) 优先级高于 @JsonNaming", () => {
  const out = dtoAnalyze(`
package com.example;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
public class UserDto {
  @JsonProperty("x")
  private String userName;

  private String plainName;
}
`);
  const props = propsOf(out);
  assert.ok(props.x, "显式 @JsonProperty 优先");
  assert.ok(!props.user_name);
  assert.ok(props.plain_name);
});

test("field.name 规则优先于 @JsonNaming", () => {
  const rules = loadPropertiesFiles([
    { path: "/mem/.apifox-helper.properties", content: "field.name[#fieldName]=#fieldName" },
  ]);
  const out = dtoAnalyze(
    `
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
public class UserDto {
  /**
   * @fieldName userName
   */
  private String userName;
}
`,
    [],
    rules
  );
  const props = propsOf(out);
  assert.ok(props.userName);
  assert.ok(!props.user_name);
});

test("无 @JsonNaming 的类输出不变", () => {
  const out = dtoAnalyze(`
package com.example;

public class UserDto {
  private String userName;
  private Integer userAge;
}
`);
  const props = propsOf(out);
  assert.deepEqual(Object.keys(props).sort(), ["userAge", "userName"]);
});

test("@JsonNaming 仅作用于模型,不影响无注解查询 Bean 的参数名", () => {
  const out = dtoAnalyze(
    `
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
public class UserDto {
  private String userName;
}
`,
    [
      {
        fsPath: "/mem/UserQuery.java",
        content: `
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
public class UserQuery {
  private String userName;
}
`,
      },
      {
        fsPath: "/mem/QueryController.java",
        content: `
package com.example;

import org.springframework.web.bind.annotation.*;

@RestController
public class QueryController {
  @GetMapping("/api/query")
  public String query(UserQuery query) { return ""; }
}
`,
      },
    ]
  );
  const op = out.spec.paths["/api/query"].get as Record<string, any>;
  assert.deepEqual(op.parameters.map((p: any) => p.name), ["userName"]);
});

test("嵌套 DTO 的 @JsonNaming 同样生效", () => {
  const out = dtoAnalyze(
    `
package com.example;

public class UserDto {
  private Address address;
  private String userName;
}
`,
    [
      {
        fsPath: "/mem/Address.java",
        content: `
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.KebabCaseStrategy.class)
public class Address {
  private String streetName;
  private String zipCode;
}
`,
      },
    ]
  );
  // 外层无策略
  assert.deepEqual(Object.keys(propsOf(out)).sort(), ["address", "userName"]);
  const address = out.spec.components!.schemas["Address"].properties!;
  assert.deepEqual(Object.keys(address).sort(), ["street-name", "zip-code"]);
});

test("父类声明的 @JsonNaming 对子类及继承字段生效", () => {
  const out = dtoAnalyze(
    `
package com.example;

public class UserDto extends BaseDto {
  private String userName;
}
`,
    [
      {
        fsPath: "/mem/BaseDto.java",
        content: `
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
public class BaseDto {
  private String parentName;
}
`,
      },
    ]
  );
  const props = propsOf(out);
  assert.deepEqual(Object.keys(props).sort(), ["parent_name", "user_name"]);
});

test("子类声明的 @JsonNaming 覆盖父类策略", () => {
  const out = dtoAnalyze(
    `
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.LowerCaseStrategy.class)
public class UserDto extends BaseDto {
  private String userName;
}
`,
    [
      {
        fsPath: "/mem/BaseDto.java",
        content: `
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
public class BaseDto {
  private String parentName;
}
`,
      },
    ]
  );
  const props = propsOf(out);
  assert.deepEqual(Object.keys(props).sort(), ["parentname", "username"]);
});

test("支持 UpperCamelCase / LowerDotCase / 旧版 PropertyNamingStrategy 别名", () => {
  const pascal = dtoAnalyze(`
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.UpperCamelCaseStrategy.class)
public class UserDto {
  private String userName;
}
`);
  assert.deepEqual(Object.keys(propsOf(pascal)), ["UserName"]);

  const dot = dtoAnalyze(`
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.LowerDotCaseStrategy.class)
public class UserDto {
  private String userName;
}
`);
  assert.deepEqual(Object.keys(propsOf(dot)), ["user.name"]);

  const legacy = dtoAnalyze(`
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategy;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategy.LowerCaseWithUnderscoresStrategy.class)
public class UserDto {
  private String userName;
}
`);
  assert.deepEqual(Object.keys(propsOf(legacy)), ["user_name"]);
});

test("@JsonNaming 无参恢复默认命名", () => {
  const out = dtoAnalyze(`
package com.example;

import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming
public class UserDto {
  private String userName;
}
`);
  assert.deepEqual(Object.keys(propsOf(out)), ["userName"]);
  assert.equal(out.warnings.length, 0);
});

test("无法识别的命名策略告警一次,字段名保持 Java 名称", () => {
  const out = dtoAnalyze(`
package com.example;

import com.example.CustomStrategy;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(CustomStrategy.class)
public class UserDto {
  private String userName;
}
`);
  assert.deepEqual(Object.keys(propsOf(out)), ["userName"]);
  const warnings = out.warnings.filter((w) => w.includes("JsonNaming"));
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes("CustomStrategy"));
});

test("readJsonNaming 接受字节码形态的类名(内部类 $ 分隔)", () => {
  assert.deepEqual(
    readJsonNaming([
      {
        name: "JsonNaming",
        raw: "@JsonNaming",
        args: { value: "com.fasterxml.jackson.databind.PropertyNamingStrategies$SnakeCaseStrategy" },
      },
    ]),
    { naming: "snake" }
  );
  assert.deepEqual(
    readJsonNaming([
      {
        name: "JsonNaming",
        raw: "@JsonNaming",
        args: { value: "com.fasterxml.jackson.databind.PropertyNamingStrategies$LowerDotCaseStrategy" },
      },
    ]),
    { naming: "lower-dot" }
  );
  assert.equal(readJsonNaming([]), undefined);
});

test("转换规则与 Jackson 一致(缩写/下划线边界)", () => {
  assert.equal(applyJsonNaming("snake", "userName"), "user_name");
  assert.equal(applyJsonNaming("snake", "theWWW"), "the_www");
  assert.equal(applyJsonNaming("snake", "USER_NAME"), "user_name");
  assert.equal(applyJsonNaming("snake", "_user"), "user");
  assert.equal(applyJsonNaming("kebab", "theWWW"), "the-www");
  assert.equal(applyJsonNaming("lower-dot", "theWWW"), "the.www");
  assert.equal(applyJsonNaming("lower", "someOtherValue"), "someothervalue");
  assert.equal(applyJsonNaming("upper-camel", "userName"), "UserName");
  assert.equal(applyJsonNaming("upper-camel", "URL"), "URL");
  assert.equal(applyJsonNaming("none", "userName"), "userName");
});

test("依赖 jar 中的父类声明 @JsonNaming(字节码形态)对子类生效", () => {
  // 模拟从依赖 jar 解析出的类:注解值保留字节码的 $ 分隔全限定名
  const jarBase: ClassInfo = {
    simpleName: "JarBaseDto",
    qualifiedName: "com.example.JarBaseDto",
    kind: "class",
    typeParams: [],
    fields: [
      {
        name: "parentName",
        typeText: "java.lang.String",
        annotations: [],
      },
    ],
    recordComponents: [],
    enumConstants: [],
    enumValues: [],
    enumDocs: [],
    annotations: [
      {
        name: "JsonNaming",
        raw: "@com.fasterxml.jackson.databind.annotation.JsonNaming",
        args: {
          value: "com.fasterxml.jackson.databind.PropertyNamingStrategies$SnakeCaseStrategy",
        },
      },
    ],
  };
  const out = analyze(
    [
      {
        fsPath: "/mem/UserDto.java",
        content: `
package com.example;

public class UserDto extends JarBaseDto {
  private String userName;
}
`,
      },
      {
        fsPath: "/mem/UserController.java",
        content: `
package com.example;

import org.springframework.web.bind.annotation.*;

@RestController
public class UserController {
  @GetMapping("/api/jar-naming")
  public UserDto one() { return null; }
}
`,
      },
    ],
    { title: "t", jarLookup: (name) => (name === "JarBaseDto" ? jarBase : undefined) }
  );
  const props = out.spec.components!.schemas["UserDto"].properties!;
  assert.deepEqual(Object.keys(props).sort(), ["parent_name", "user_name"]);
});

test("record 组件同样按 @JsonNaming 命名", () => {
  const out = analyze(
    [
      {
        fsPath: "/mem/UserRecord.java",
        content: `
package com.example;

import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;

@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
public record UserRecord(String userName, Integer userAge) {}
`,
      },
      {
        fsPath: "/mem/RecordController.java",
        content: `
package com.example;

import org.springframework.web.bind.annotation.*;

@RestController
public class RecordController {
  @GetMapping("/api/record")
  public UserRecord one() { return null; }
}
`,
      },
    ],
    { title: "t" }
  );
  const props = out.spec.components!.schemas["UserRecord"].properties!;
  assert.deepEqual(Object.keys(props).sort(), ["user_age", "user_name"]);
});
