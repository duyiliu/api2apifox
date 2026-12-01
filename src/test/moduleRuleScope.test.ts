import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze } from "../pipeline";
import { SourceFile } from "../java/model";
import { entriesForFile, loadPropertiesFiles } from "../config/helperProperties";

/* ------------------------------------------------------------------ *
 * Issue #17:.apifox-helper.properties 规则按模块目录隔离。
 *
 * 规则文件所在目录 = 作用域;只有该目录下的源码才应用其规则,
 * 项目根规则对全部源码生效;同 key 命中时模块规则覆盖根规则;
 * 无规则文件的单模块行为保持不变。
 * ------------------------------------------------------------------ */

const ROOT = "/proj";

const CTL = (pkg: string, cls: string, mapping: string, dto: string) => `
package ${pkg};
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("${mapping}")
public class ${cls} {
  @GetMapping("/list")
  public ${dto} list() { return null; }
}
`;

const DTO = (pkg: string, cls: string, field: string) => `
package ${pkg};
public class ${cls} {
  /** ${field} 描述 */
  private String ${field};
  private String ${field}Secret;
}
`;

function src(path: string, content: string): SourceFile {
  return { fsPath: path, content };
}

/** 两个模块各自有 Dto / Controller,外加项目根规则与模块规则 */
function project() {
  return [
    src(`${ROOT}/mod-a/src/main/java/com/a/AController.java`, CTL("com.a", "AController", "/a", "ADto")),
    src(`${ROOT}/mod-a/src/main/java/com/a/ADto.java`, DTO("com.a", "ADto", "alpha")),
    src(`${ROOT}/mod-b/src/main/java/com/b/BController.java`, CTL("com.b", "BController", "/b", "BDto")),
    src(`${ROOT}/mod-b/src/main/java/com/b/BDto.java`, DTO("com.b", "BDto", "beta")),
  ];
}

test("#17:模块规则只作用于本模块,不串到其它模块(字段 ignore)", () => {
  const rules = loadPropertiesFiles([
    { path: `${ROOT}/.apifox-helper.properties`, content: "folder.name=全局" },
    { path: `${ROOT}/mod-a/.apifox-helper.properties`, content: "field.ignore=alphaSecret" },
  ]);
  const res = analyze(project(), { title: "t", rules });
  const alphaDto = res.spec.components!.schemas["ADto"];
  const betaDto = res.spec.components!.schemas["BDto"];
  assert.equal(alphaDto.properties!.alphaSecret, undefined, "mod-a 规则应隐藏 alphaSecret");
  assert.ok(betaDto.properties!.betaSecret, "mod-a 规则不得串到 mod-b");
});

test("#17:模块规则覆盖项目根规则(同 key 命中)", () => {
  const rules = loadPropertiesFiles([
    { path: `${ROOT}/.apifox-helper.properties`, content: "folder.name=全局目录" },
    { path: `${ROOT}/mod-a/.apifox-helper.properties`, content: "folder.name=A 目录" },
  ]);
  const res = analyze(project(), { title: "t", rules });
  const aOp = res.spec.paths["/a/list"].get as Record<string, any>;
  const bOp = res.spec.paths["/b/list"].get as Record<string, any>;
  assert.equal(aOp.tags[0], "A 目录", "mod-a 覆盖根规则");
  assert.equal(bOp.tags[0], "全局目录", "mod-b 无模块规则,沿用根规则");
});

test("#17:模块外源码落到项目根规则", () => {
  const rules = loadPropertiesFiles([
    { path: `${ROOT}/.apifox-helper.properties`, content: "folder.name=全局" },
    { path: `${ROOT}/mod-a/.apifox-helper.properties`, content: "folder.name=A" },
  ]);
  const res = analyze(
    [
      src(`${ROOT}/mod-a/src/main/java/com/a/AController.java`, CTL("com.a", "AController", "/a", "ADto")),
      src(`${ROOT}/mod-a/src/main/java/com/a/ADto.java`, DTO("com.a", "ADto", "alpha")),
      src(`${ROOT}/other/src/main/java/com/c/CController.java`, CTL("com.c", "CController", "/c", "CDto")),
      src(`${ROOT}/other/src/main/java/com/c/CDto.java`, DTO("com.c", "CDto", "gamma")),
    ],
    { title: "t", rules }
  );
  assert.equal((res.spec.paths["/a/list"].get as Record<string, any>).tags[0], "A");
  assert.equal((res.spec.paths["/c/list"].get as Record<string, any>).tags[0], "全局");
});

test("#17:无规则文件时行为不变(全部走默认)", () => {
  const res = analyze(project(), { title: "t" });
  assert.equal((res.spec.paths["/a/list"].get as Record<string, any>).tags[0], "AController");
  assert.equal((res.spec.paths["/b/list"].get as Record<string, any>).tags[0], "BController");
});

test("entriesForFile:无源码路径(依赖 jar)只应用项目根规则", () => {
  const rules = loadPropertiesFiles([
    { path: `${ROOT}/.apifox-helper.properties`, content: "field.doc=root" },
    { path: `${ROOT}/mod-a/.apifox-helper.properties`, content: "field.doc=mod-a" },
  ]);
  assert.equal(rules.rootDir, ROOT);
  const forJar = entriesForFile(rules, undefined);
  assert.deepEqual(forJar.map((e) => e.value), ["root"], "依赖 jar 不得命中模块规则");
  const forA = entriesForFile(rules, `${ROOT}/mod-a/src/main/java/com/a/Dto.java`);
  assert.deepEqual(forA.map((e) => e.value), ["root", "mod-a"], "浅->深,模块规则后应用");
});

test("entriesForFile:properties.additional 继承主文件目录(不因更深的 additional 路径误判作用域)", () => {
  const rules = loadPropertiesFiles([
    { path: `${ROOT}/.apifox-helper.properties`, content: "field.doc=root" },
    { path: `${ROOT}/mod-a/.apifox-helper.properties`, content: `properties.additional=${ROOT}/shared/extra.properties\nfield.doc=a` },
    { path: `${ROOT}/shared/extra.properties`, content: "field.required=true" },
  ]);
  // extra.properties 位于 shared/ 下,但由 mod-a 引入,作用域应继承 mod-a
  const forB = entriesForFile(rules, `${ROOT}/mod-b/src/main/java/com/b/Dto.java`);
  assert.deepEqual(forB.map((e) => e.value), ["root"], "shared/extra 的规则不得因 shared 目录而落到 mod-b");
  const forA = entriesForFile(rules, `${ROOT}/mod-a/src/main/java/com/a/Dto.java`);
  assert.ok(forA.some((e) => e.value === "true"), "mod-a 应继承 additional 的规则");
});
