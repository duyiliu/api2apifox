import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze } from "../pipeline";
import { SourceFile } from "../java/model";

/* ------------------------------------------------------------------ *
 * Issue #45:Jackson @JsonUnwrapped。
 * 注解字段不生成嵌套模型,目标类型的字段(含校验注解、description、required)
 * 展平进父模型;支持 prefix/suffix、递归展平;冲突保留首个并告警;循环展平有界。
 * ------------------------------------------------------------------ */

function analyzeSources(sources: Record<string, string>) {
  const files: SourceFile[] = Object.entries(sources).map(([name, content]) => ({
    fsPath: `/mem/${name}.java`,
    content,
  }));
  return analyze(files, { title: "unwrap" });
}

const AUDIT = `
package com.example;

public class Audit {
  /** 操作人 */
  private String operator;
  private java.time.LocalDateTime operatedAt;
  @com.fasterxml.jackson.annotation.JsonIgnore
  private String secret;
}
`;

const USER = `
package com.example;

public class User {
  private String name;
}
`;

test("@JsonUnwrapped 字段展平进父模型,不生成嵌套 $ref 与独立模型", () => {
  const res = analyzeSources({
    User: USER,
    Audit: AUDIT,
    Controller: `
      package com.example;
      import org.springframework.web.bind.annotation.*;
      @RestController
      public class C {
        @GetMapping("/x") public Holder get() { return null; }
      }
    `,
    Holder: `
      package com.example;
      public class Holder {
        private String title;
        @com.fasterxml.jackson.annotation.JsonUnwrapped
        private Audit audit;
      }
    `,
  });
  const holder = res.spec.components!.schemas["Holder"];
  assert.ok("title" in holder.properties!);
  assert.ok("operator" in holder.properties!, "展平字段应在父模型上");
  assert.ok("operatedAt" in holder.properties!);
  assert.equal(holder.properties!.audit, undefined, "不应再生成嵌套字段");
  assert.equal(res.spec.components!.schemas["Audit"], undefined, "被展平类型不产出独立模型");
  assert.equal(holder.properties!.secret, undefined, "@JsonIgnore 字段不参与展平");
});

test("@JsonUnwrapped(prefix/suffix) 展平字段名带前后缀", () => {
  const res = analyzeSources({
    Audit: AUDIT,
    Holder: `
      package com.example;
      public class Holder {
        private String title;
        @com.fasterxml.jackson.annotation.JsonUnwrapped(prefix = "audit_", suffix = "_at")
        private Audit audit;
      }
    `,
    Controller: `
      package com.example;
      import org.springframework.web.bind.annotation.*;
      @RestController
      public class C { @GetMapping("/x") public Holder get() { return null; } }
    `,
  });
  const holder = res.spec.components!.schemas["Holder"];
  assert.ok("audit_operator_at" in holder.properties!, "展平字段名应含前后缀");
  assert.ok("audit_operatedAt_at" in holder.properties!);
});

test("@JsonUnwrapped(enabled=false) 按普通嵌套字段处理", () => {
  const res = analyzeSources({
    Audit: AUDIT,
    Holder: `
      package com.example;
      public class Holder {
        @com.fasterxml.jackson.annotation.JsonUnwrapped(enabled = false)
        private Audit audit;
      }
    `,
    Controller: `
      package com.example;
      import org.springframework.web.bind.annotation.*;
      @RestController
      public class C { @GetMapping("/x") public Holder get() { return null; } }
    `,
  });
  const holder = res.spec.components!.schemas["Holder"];
  assert.equal(holder.properties!.audit.$ref, "#/components/schemas/Audit");
  assert.equal(holder.properties!.operator, undefined);
  assert.ok(res.spec.components!.schemas["Audit"], "enabled=false 仍产出嵌套模型");
});

test("展平冲突保留首个并告警;required 随字段提升", () => {
  const res = analyzeSources({
    Audit: `
      package com.example;
      import jakarta.validation.constraints.NotBlank;
      public class Audit {
        @NotBlank private String operator;
      }
    `,
    Holder: `
      package com.example;
      public class Holder {
        private String operator;
        @com.fasterxml.jackson.annotation.JsonUnwrapped
        private Audit audit;
      }
    `,
    Controller: `
      package com.example;
      import org.springframework.web.bind.annotation.*;
      @RestController
      public class C { @GetMapping("/x") public Holder get() { return null; } }
    `,
  });
  const holder = res.spec.components!.schemas["Holder"];
  // 宿主先声明的 operator 保留,展平来的 operator 被跳过
  assert.ok(res.warnings.some((w) => w.includes("JsonUnwrapped") && w.includes("冲突") && w.includes("operator")));
  assert.equal(holder.required, undefined, "宿主 operator 未声明 required,不应被展平字段提升");
});

test("展平 required 提升:被展平类型的 NotBlank 进入宿主 required", () => {
  const res = analyzeSources({
    Audit: `
      package com.example;
      import jakarta.validation.constraints.NotBlank;
      public class Audit {
        @NotBlank private String operator;
      }
    `,
    Holder: `
      package com.example;
      public class Holder {
        private String title;
        @com.fasterxml.jackson.annotation.JsonUnwrapped
        private Audit audit;
      }
    `,
    Controller: `
      package com.example;
      import org.springframework.web.bind.annotation.*;
      @RestController
      public class C { @GetMapping("/x") public Holder get() { return null; } }
    `,
  });
  const holder = res.spec.components!.schemas["Holder"];
  assert.deepEqual(holder.required, ["operator"]);
});

test("递归展平:A 展平 B、B 展平 C,C 的字段平铺在 A 上", () => {
  const res = analyzeSources({
    C: `package com.example; public class C { private String deep; }`,
    B: `package com.example; public class B {
        @com.fasterxml.jackson.annotation.JsonUnwrapped private C c;
      }`,
    A: `package com.example; public class A {
        private String own;
        @com.fasterxml.jackson.annotation.JsonUnwrapped private B b;
      }`,
    Controller: `
      package com.example;
      import org.springframework.web.bind.annotation.*;
      @RestController
      public class Ctrl { @GetMapping("/x") public A get() { return null; } }
    `,
  });
  const a = res.spec.components!.schemas["A"];
  assert.ok("own" in a.properties!);
  assert.ok("deep" in a.properties!, "B 展平 C 的字段应平铺到 A");
  assert.equal(a.properties!.b, undefined);
  assert.equal(a.properties!.c, undefined);
});

test("循环展平有界并告警:A 展平 B、B 展平 A", () => {
  const res = analyzeSources({
    A: `package com.example; public class A {
        private String a;
        @com.fasterxml.jackson.annotation.JsonUnwrapped private B b;
      }`,
    B: `package com.example; public class B {
        private String b;
        @com.fasterxml.jackson.annotation.JsonUnwrapped private A a;
      }`,
    Controller: `
      package com.example;
      import org.springframework.web.bind.annotation.*;
      @RestController
      public class Ctrl { @GetMapping("/x") public A get() { return null; } }
    `,
  });
  const a = res.spec.components!.schemas["A"];
  assert.ok("a" in a.properties!);
  assert.ok("b" in a.properties!, "B 的字段应展平进 A");
  assert.equal(a.properties!.b.$ref, undefined, "展平不产生 $ref");
  assert.ok(res.warnings.some((w) => w.includes("循环展平")));
});

test("样本夹具 UnwrappedUserVO:展平字段平铺 + prefix + 冲突告警", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const sampleRoot = path.join(__dirname, "..", "..", "sample");
  const files: SourceFile[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".java")) {
        files.push({ fsPath: full, content: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(sampleRoot);
  const res = analyze(files, { title: "sample" });
  const vo = res.spec.components!.schemas["UnwrappedUserVO"];
  assert.ok(vo, "UnwrappedUserVO 应生成模型");
  assert.ok("username" in vo.properties!);
  assert.ok("email" in vo.properties!);
  assert.ok("public_phone" in vo.properties!, "prefix 展平字段应平铺");
  assert.ok("public_email" in vo.properties!);
  assert.equal(vo.properties!.profile, undefined, "被展平字段不生成嵌套属性");
  assert.ok("operator" in vo.properties!, "AuditTrail 展平字段应平铺");
  assert.ok("createdAt" in vo.properties!, "父类字段仍合并");
  assert.equal(res.spec.components!.schemas["AuditTrail"], undefined, "AuditTrail 不产出独立模型");
  // UserContactRecord 还被 updateContact 接口直接引用,仍产出模型;
  // 但 UnwrappedUserVO 内它只以 public_* 展平字段出现,不产生 $ref。
  assert.equal(vo.properties!.public_phone.allOf, undefined);
  assert.equal(vo.properties!.public_email.allOf, undefined);
  assert.ok(
    res.warnings.some((w) => w.includes("JsonUnwrapped") && w.includes("冲突") && w.includes("operator")),
    "otherAudit 的 operator 与本类撞名应告警"
  );
});
