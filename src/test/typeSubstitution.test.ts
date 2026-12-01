import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTypeText, substituteTypeRef, substituteTypeText, typeRefText, TypeBindings } from "../java/typeText";

const bindingsOf = (entries: [string, string][]): TypeBindings =>
  new Map(entries.map(([name, text]) => [name, parseTypeText(text)]));

test("typeRefText 与 parseTypeText 互为逆运算", () => {
  for (const text of ["User", "List<User>", "Map<String, List<User>>", "String[][]", "ApiResult<List<UserVO>>"]) {
    assert.equal(typeRefText(parseTypeText(text)), text);
  }
});

test("substituteTypeText:T -> 具体类型,直接命中整个签名", () => {
  const sub = substituteTypeText("T", bindingsOf([["T", "User"]]), ["T"]);
  assert.equal(sub.text, "User");
  assert.deepEqual(sub.unbound, []);
});

test("substituteTypeText:包装类型内替换 List<T> / ApiResult<T>", () => {
  const bindings = bindingsOf([["T", "User"]]);
  assert.equal(substituteTypeText("List<T>", bindings).text, "List<User>");
  assert.equal(substituteTypeText("ApiResult<List<T>>", bindings).text, "ApiResult<List<User>>");
});

test("substituteTypeText:数组维度并入绑定值(T[] 且 T = List<User>)", () => {
  const sub = substituteTypeText("T[]", bindingsOf([["T", "List<User>"]]));
  assert.equal(sub.text, "List<User>[]");
});

test("substituteTypeText:多形参各自替换 Map<K, V>", () => {
  const sub = substituteTypeText("Map<K, List<V>>", bindingsOf([["K", "String"], ["V", "OrderVO"]]));
  assert.equal(sub.text, "Map<String, List<OrderVO>>");
});

test("substituteTypeText:沿形参链传递(Mid<U> 的 U 已绑定为 User,再替换 T = U)", () => {
  const sub = substituteTypeText("T", bindingsOf([["T", "U"], ["U", "User"]]));
  assert.equal(sub.text, "User");
});

test("substituteTypeText:未命中绑定表时原样返回(不做任何重排)", () => {
  for (const text of ["User", "List<User>", "java.util.List<T>", "T" + "[]"]) {
    assert.equal(substituteTypeText(text, new Map()).text, text);
  }
  // 限定名不算形参(包名里的 T 不是泛型形参)
  assert.equal(substituteTypeText("a.T.B", bindingsOf([["T", "User"]])).text, "a.T.B");
});

test("substituteTypeText:通配符实参保留原文形态", () => {
  const sub = substituteTypeText("List<? extends T>", bindingsOf([["T", "Number"]]));
  assert.equal(sub.text, "List<? extends Number>");
});

test("substituteTypeText:带泛型实参的同名类型不被当作形参", () => {
  const sub = substituteTypeText("T<String>", bindingsOf([["T", "User"]]), ["T"]);
  assert.equal(sub.text, "T<String>");
  // 带实参的同名类型不是形参引用,既不算已实例化也不算未绑定
  assert.deepEqual(sub.unbound, []);
});

test("substituteTypeText:自引用绑定不会死循环(T -> T)", () => {
  const sub = substituteTypeText("List<T>", bindingsOf([["T", "T"]]), ["T"]);
  assert.equal(sub.text, "List<T>");
  assert.deepEqual(sub.unbound, ["T"]);
});

test("substituteTypeText:未绑定形参单独报告,与已绑定形参互不影响", () => {
  const sub = substituteTypeText("Map<K, V>", bindingsOf([["K", "String"]]), ["K", "V"]);
  assert.equal(sub.text, "Map<String, V>");
  assert.deepEqual(sub.unbound, ["V"]);
});

test("substituteTypeText:注解与限定名里的同名片段不被替换", () => {
  const bindings = bindingsOf([["T", "User"]]);
  assert.equal(substituteTypeText("List<@Valid T>", bindings, ["T"]).text, "List<@Valid User>");
  assert.equal(substituteTypeText("a.T.B", bindings, ["T"]).text, "a.T.B");
  assert.equal(substituteTypeText("@T T", bindings, ["T"]).text, "@T User");
});

/* ---------- Q-7:substituteTypeRef 结构化替换 ---------- */

test("substituteTypeRef:组合实参内部形参递归替换并合并数组维度", () => {
  const bindings = new Map<string, any>([["U", { name: "com.example.User", args: [], dims: 0 }]]);
  assert.equal(typeRefText(substituteTypeRef(parseTypeText("java.util.List<U>"), bindings)), "java.util.List<com.example.User>");
  assert.equal(typeRefText(substituteTypeRef(parseTypeText("U[]"), bindings)), "com.example.User[]");
  assert.equal(typeRefText(substituteTypeRef(parseTypeText("java.util.Map<String, java.util.List<U>>"), bindings)), "java.util.Map<String, java.util.List<com.example.User>>");
});

test("substituteTypeRef:未命中绑定 / 限定名 / 自引用不误替换", () => {
  const bindings = new Map<string, any>([["U", { name: "V", args: [], dims: 0 }], ["V", { name: "V", args: [], dims: 0 }]]);
  assert.equal(typeRefText(substituteTypeRef(parseTypeText("U"), bindings)), "U", "自引用链保持原样");
  assert.equal(typeRefText(substituteTypeRef(parseTypeText("a.b.U"), bindings)), "a.b.U", "限定名不是形参");
  assert.equal(typeRefText(substituteTypeRef(parseTypeText("Z"), bindings)), "Z", "未命中保持原样");
});
