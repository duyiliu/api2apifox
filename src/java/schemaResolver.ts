import { annBool, annStr, ClassInfo, FieldInfo, findAnn, TypeIndex } from "./model";
import { parseTypeText, simpleName, TypeRef, typeToKeyText } from "./typeText";
import { AnnotationInfo } from "./annotation";
import { entriesForFile, HelperProperties } from "../config/helperProperties";
import { detectValueSyntax, evalCondition, evalRuleValue, RuleContext } from "./ruleEval";
import { resolveScopedType, typeScopeOf } from "./typeIndex";
import { RESPONSE_WRAPPER_NAMES, TRANSPARENT_RESPONSE_WRAPPERS } from "./responseWrapper";
import { applyJsonNaming, JsonNamingStyle, readJsonNaming } from "./jacksonNaming";

export interface JsonSchema {
  type?: string;
  format?: string;
  description?: string;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: JsonSchema | boolean;
  enum?: string[];
  $ref?: string;
  /** OpenAPI 3.0 中 $ref 的兄弟字段会被忽略,需包在 allOf 中承载描述/示例/约束 */
  allOf?: JsonSchema[];
  nullable?: boolean;
  example?: string;
  title?: string;
  default?: unknown;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  /** OpenAPI 3.0:布尔修饰符,须与 minimum/maximum 同用 */
  exclusiveMinimum?: boolean;
  exclusiveMaximum?: boolean;
  pattern?: string;
  /** OpenAPI 3.0 Schema Object 标准字段:标记 schema(含 properties 子 schema)已弃用 */
  deprecated?: boolean;
}

/** 稳定的 JSON 序列化(对象键排序),用于判定两份 schema 结构是否一致 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",") + "}";
}

function refTo(name: string): JsonSchema {
  return { $ref: `#/components/schemas/${name}` };
}

/**
 * 给字段 schema 追加描述/示例/约束。OpenAPI 3.0.3 的 Reference Object
 * 会忽略 $ref 的兄弟字段,因此引用类型必须改写为 `{ allOf: [{$ref}], ... }`,
 * 否则 Apifox/严格校验器会把字段说明与约束丢掉。
 */
export function withRefSiblings(schema: JsonSchema, additions: Partial<JsonSchema>): JsonSchema {
  if (!schema.$ref) {
    return { ...schema, ...additions };
  }
  const { $ref, ...rest } = schema;
  return { allOf: [{ $ref }], ...rest, ...additions };
}

/**
 * components/schemas 注册表。
 * 以「类型身份」(qualifiedName + 泛型实参)去重:同一类型只生成一份定义;
 * 不同类型的简单名相同时(如实体 `ExamProject` 与请求内嵌 `...SaveRequest.ExamProject`),
 * 首个占用简单名,后续追加 `_2`、`_3` … 并记录告警,避免后者静默复用前者的 $ref
 * (对齐 IDEA 版 easy-api `OpenApiSchemaConverter.registerWithShapeCheck` 的口径:
 * 非递归的已完成模型可按相同结构复用;递归模型保留预留名称,避免改变已发出的引用)。
 */
export class SchemaRegistry {
  readonly schemas: Record<string, JsonSchema> = {};
  /** 同名不同结构产生的命名冲突告警(由调用方并入 warnings 输出) */
  readonly warnings: string[] = [];
  /** 类型身份 -> 最终 schema 名 */
  private readonly byIdentity = new Map<string, string>();
  /** 构建前预留唯一名称;循环引用一旦使用该名称,整个构建过程不再重命名。 */
  private readonly pending = new Map<string, { name: string; referenced: boolean }>();
  /** 基础组件名 -> 可空变体组件名(同一 DTO 的多个 Optional 复用) */
  private readonly nullableByName = new Map<string, string>();
  /** 基础组件尚在构建中时,可空变体先占名,待基础组件登记后填充 */
  private readonly nullablePending = new Map<string, string>();

  /**
   * 取已存在的 $ref;不存在则用 make() 生成并登记。
   * @param identity 类型身份(qualifiedName + 泛型实参),同一身份只构建一次
   * @param displayName 期望的 schema 名(简单名[+«泛型»]);冲突时实际登记名可能带 `_N` 后缀
   */
  getOrAdd(identity: string, displayName: string, make: () => JsonSchema): JsonSchema {
    const known = this.byIdentity.get(identity);
    if (known) {
      return refTo(known);
    }
    const pending = this.pending.get(identity);
    if (pending) {
      pending.referenced = true;
      return refTo(pending.name);
    }

    const { name: reserved, candidates } = this.reserveName(displayName);
    const entry = { name: reserved, referenced: false };
    this.pending.set(identity, entry);
    try {
      const schema = make();
      // 仅复用构建前已完成的模型;有循环引用时必须保留已经发出的名称。
      const shape = entry.referenced ? undefined : stableStringify(schema);
      const equivalent = shape !== undefined
        ? candidates.find(([, existing]) => stableStringify(existing) === shape)
        : undefined;
      const name = equivalent?.[0] ?? reserved;
      if (!equivalent) {
        this.schemas[name] = schema;
      }
      if (!equivalent && name !== displayName) {
        this.warnings.push(`同名类型冲突:${identity} 已登记为 ${name},以保留独立模型及循环引用`);
      }
      this.byIdentity.set(identity, name);
      this.flushNullable(name);
      return refTo(name);
    } finally {
      this.pending.delete(identity);
    }
  }

  /**
   * 取/建可空变体组件。基础组件尚未登记(递归构建中)时先预留名称,
   * 待基础组件完成后复制其 schema 并补 nullable/type,避免 allOf 继续强制非 null。
   */
  getOrAddNullableRef(baseName: string): JsonSchema {
    const known = this.nullableByName.get(baseName);
    if (known) {
      return refTo(known);
    }
    const { name } = this.reserveName(`${baseName}Nullable`);
    this.nullableByName.set(baseName, name);
    const target = this.schemas[baseName];
    if (target) {
      this.registerNullable(name, target);
    } else {
      this.nullablePending.set(baseName, name);
    }
    return refTo(name);
  }

  private registerNullable(name: string, target: JsonSchema): void {
    // 基础 schema 构建时,Optional 递归字段已指向本可空变体;
    // 非 Optional 递归字段仍指向基础组件(它们本就不应接受 null)。
    const clone = JSON.parse(JSON.stringify(target)) as JsonSchema;
    clone.nullable = true;
    if (!clone.type) {
      clone.type = "object";
    }
    this.schemas[name] = clone;
  }

  private flushNullable(baseName: string): void {
    const name = this.nullablePending.get(baseName);
    if (!name) {
      return;
    }
    this.nullablePending.delete(baseName);
    const target = this.schemas[baseName];
    if (target) {
      this.registerNullable(name, target);
    }
  }

  /** 已登记和正在构建的名称均不可占用,保证递归中的类型身份不会发生碰撞。 */
  private reserveName(baseName: string): { name: string; candidates: [string, JsonSchema][] } {
    const reserved = new Set([
      ...[...this.pending.values()].map((entry) => entry.name),
      ...this.nullablePending.values(),
    ]);
    const candidates: [string, JsonSchema][] = [];
    for (let n = 1; ; n++) {
      const candidate = n === 1 ? baseName : `${baseName}_${n}`;
      const existing = this.schemas[candidate];
      if (existing) {
        candidates.push([candidate, existing]);
      } else if (!reserved.has(candidate)) {
        return { name: candidate, candidates };
      }
    }
  }
}

export interface ResolveContext {
  index: TypeIndex;
  registry: SchemaRegistry;
  /** 泛型形参绑定:T -> TypeRef */
  bindings?: Map<string, TypeRef>;
  /**
   * 当前解析位置的完整 Java 成员类型路径(**由内向外**,如 Outer.Inner → Outer)。
   * 类体内对简单名的引用优先命中成员(嵌套)类型,与 IDEA 版 PSI 解析口径一致;
   * Controller 层解析用 typeScopeOf(controllerInfo) 传入。
   */
  scope?: readonly string[];
  /** 解析选项 */
  options?: ResolveOptions;
  /** .apifox-helper.properties 的字段规则(可空) */
  fieldRules?: HelperProperties | undefined;
  /**
   * 当前解析位置的源文件(参数级规则按它判定模块作用域,#17)。
   * 字段级规则用 ClassInfo.fsPath;依赖 jar 类型无路径,只应用项目根规则。
   */
  sourceFsPath?: string;
  /** 字段规则产生的告警(收集后随 warnings 输出) */
  fieldWarnings?: string[];
  /** 本轮构建已告警过的未识别类型名(按类型名去重,避免同一类型刷出多条) */
  unresolvedWarned?: Set<string>;
}

export interface ResolveOptions {
  /** 简单名为 Page 的分页包装按哪个库的形态展开(默认 mybatis-plus) */
  pageStyle?: "spring-data" | "mybatis-plus";
  /** 枚举字段自动在描述后追加「(枚举类:X)」(对应团队 groovy 规则意图,默认关) */
  enumFieldDoc?: boolean;
}

/** 类型文本 -> OpenAPI schema。返回内联标量或 components $ref */
export function resolveTypeText(typeText: string, ctx: ResolveContext): JsonSchema {
  return resolveType(parseTypeText(typeText), ctx);
}

export function resolveType(t: TypeRef, ctx: ResolveContext): JsonSchema {
  if (t.dims > 0) {
    return { type: "array", items: resolveType({ ...t, dims: t.dims - 1 }, ctx) };
  }

  const name = simpleName(t.name);

  // 泛型形参(如 Result<T> 中的 T)
  const bound = !t.name.includes(".") ? ctx.bindings?.get(name) : undefined;
  if (bound) {
    const bindings = new Map(ctx.bindings);
    bindings.delete(name);
    return resolveType(bound, { ...ctx, bindings });
  }

  const builtin = builtinSchema(name, t, ctx);
  if (builtin) {
    return builtin;
  }

  const page = pageSchema(name, t, ctx);
  if (page) {
    return page;
  }

  // 源码类型 → 依赖 jar 中的类型(按需解析 .class,结果回填缓存)
  const info = resolveScopedType(ctx.index, t.name, ctx.scope);
  if (!info) {
    // 未解析类型此前静默输出 object,文档悄悄缺字段很难发现;按类型名去重告警一次
    const warned = (ctx.unresolvedWarned ??= new Set<string>());
    if (!warned.has(t.name)) {
      warned.add(t.name);
      ctx.fieldWarnings?.push(`未识别的类型 ${t.name},按 object 输出(检查扫描范围/依赖 jar 索引)`);
    }
    return { type: "object", description: `未识别的类型: ${t.name}` };
  }
  if (info.kind === "enum") {
    return enumSchema(info, ctx);
  }

  // 在调用处解析实参身份,防止进入包装类作用域后将 A.Item/B.Item 混为简单名 Item。
  const instance = { ...t, args: t.args.map((arg) => bindTypeArgument(arg, ctx)) };
  const bindings = new Map<string, TypeRef>();
  info.typeParams.forEach((param, i) => {
    if (instance.args[i]) {
      bindings.set(param, instance.args[i]);
    }
  });
  return ctx.registry.getOrAdd(schemaIdentity(info, instance), schemaName(info, instance), () =>
    classSchema(info, { ...ctx, bindings })
  );
}

/** 将泛型变量替换为绑定值,并把源码类型解析成调用处的全限定名(含嵌套路径)。 */
function bindTypeArgument(t: TypeRef, ctx: ResolveContext, resolving = new Set<string>()): TypeRef {
  const bound = !t.name.includes(".") ? ctx.bindings?.get(t.name) : undefined;
  if (bound && !resolving.has(t.name)) {
    const next = new Set(resolving).add(t.name);
    const resolved = bindTypeArgument(bound, ctx, next);
    return { ...resolved, dims: resolved.dims + t.dims, wildcard: t.wildcard ?? resolved.wildcard };
  }
  const name = simpleName(t.name);
  const builtin = PRIMITIVES[name] || COLLECTIONS.has(name) || MAPS.has(name) ||
    RESPONSE_WRAPPER_NAMES.has(name);
  const info = builtin ? undefined : resolveScopedType(ctx.index, t.name, ctx.scope);
  return { ...t, name: info?.qualifiedName ?? t.name, args: t.args.map((arg) => bindTypeArgument(arg, ctx, resolving)) };
}

/** 类型身份:全限定名 + 泛型实参(同一类型的不同泛型实例各自成模型) */
function schemaIdentity(info: ClassInfo, t: TypeRef): string {
  return info.qualifiedName + genericKeyText(t);
}

/** 期望的 schema 名:简单名 + 泛型实参 */
function schemaName(info: ClassInfo, t: TypeRef): string {
  const displayType = (arg: TypeRef): TypeRef => ({ ...arg, name: simpleName(arg.name), args: arg.args.map(displayType) });
  return info.simpleName + genericKeyText({ ...t, args: t.args.map(displayType) });
}

function genericKeyText(t: TypeRef): string {
  return t.args.length ? "«" + t.args.map(typeToKeyText).join(",") + "»" : "";
}

/**
 * 类/枚举级描述(对应 Apifox 数据模型备注):
 * @Schema(description) > @ApiModel(value/description) > 类 Javadoc(正文优先,单行取首行)。
 * 注:@ApiModelProperty 仅用于字段级描述,类上不生效。
 */
export function classDescription(
  annotations: AnnotationInfo[],
  javadoc?: { description: string; firstLine: string }
): string | undefined {
  const schema = findAnn(annotations, "Schema");
  const d1 = schema ? annStr(schema.args, "description", "value") : undefined;
  if (d1) {
    return d1;
  }
  // Swagger 2 类级 @ApiModel 是常见备注来源(IDEA 版插件同义),此前未识别导致备注永远同步不上去
  const apiModel = findAnn(annotations, "ApiModel");
  const d2 = apiModel ? annStr(apiModel.args, "value", "description") : undefined;
  if (d2) {
    return d2;
  }
  const text = javadoc?.description || javadoc?.firstLine;
  return text && text.trim() ? text : undefined;
}

function enumSchema(info: ClassInfo, ctx: ResolveContext): JsonSchema {
  if (info.enumValueWarning) {
    ctx.fieldWarnings?.push(info.enumValueWarning);
  }
  const schema: JsonSchema = { type: "string", title: info.simpleName };
  const values = info.enumValues?.length ? info.enumValues : info.enumConstants;
  if (values.length) {
    schema.enum = [...values];
  }
  const desc = classDescription(info.annotations, info.javadoc);
  if (desc) {
    schema.description = desc;
  }
  return schema;
}

/**
 * bean 的有效命名策略:类自身声明的 `@JsonNaming` 优先,否则取父类链上最近的声明
 * (Jackson 合并类注解时自身优先、父类其次,且策略作用于整个 bean 含继承字段)。
 */
function beanJsonNaming(info: ClassInfo, ctx: ResolveContext): JsonNamingStyle {
  const visited = new Set<string>();
  let current: ClassInfo | undefined = info;
  while (current && !visited.has(current.qualifiedName)) {
    visited.add(current.qualifiedName);
    const declared = readJsonNaming(current.annotations);
    if (declared) {
      if (declared.unsupported) {
        const msg = `类 ${current.simpleName} 的 @JsonNaming 策略无法识别(${declared.unsupported}),字段名按 Java 名称输出`;
        if (ctx.fieldWarnings && !ctx.fieldWarnings.includes(msg)) {
          ctx.fieldWarnings.push(msg);
        }
      }
      return declared.naming;
    }
    if (!current.superClass) {
      break;
    }
    const supRef = parseTypeText(current.superClass);
    current = resolveScopedType(ctx.index, supRef.name, typeScopeOf(current));
  }
  return "none";
}

function classSchema(info: ClassInfo, ctx: ResolveContext): JsonSchema {
  return classSchemaWithNaming(info, ctx, beanJsonNaming(info, ctx));
}

function classSchemaWithNaming(info: ClassInfo, ctx: ResolveContext, naming: JsonNamingStyle): JsonSchema {
  // 字段类型在**本类的作用域**下解析:同名嵌套类型优先于顶层类型(与 Java/PSI 一致)
  // 顶层展平链从自身开始:防止 A 字段 @JsonUnwrapped A 时无限递归
  const inner = collectProperties(info, ctx, { chain: [info.qualifiedName] }, naming);

  const schema: JsonSchema = {
    type: "object",
    title: info.simpleName,
    description: classDescription(info.annotations, info.javadoc),
    properties: inner.properties,
  };
  if (inner.required.length) {
    schema.required = inner.required;
  }
  return schema;
}

/** 单个字段的 schema/required 归属;@JsonUnwrapped 字段展平进父模型而非产出嵌套属性 */
interface FieldPlacement {
  name: string;
  schema: JsonSchema;
  required: boolean;
}

/**
 * 处理一个字段:忽略规则/重命名/描述/约束/必填全部与原口径一致;
 * 带 @JsonUnwrapped 的字段把目标类型的字段提升进宿主(含校验注解与 description,
 * 支持递归展平与 prefix/suffix),冲突保留首个并告警,循环展平有界并告警。
 */
function collectField(
  owner: ClassInfo,
  field: FieldInfo,
  ctx: ResolveContext,
  properties: Record<string, JsonSchema>,
  required: string[],
  unwrap: UnwrapContext,
  naming: JsonNamingStyle
): void {
  // @JsonUnwrapped:不再生成嵌套字段,目标类型的字段展平进宿主。
  // 忽略语义优先:被 JsonIgnore/hidden/field.ignore/serialize=false 命中的字段连展平都不发生。
  const rule = fieldRuleEngine(field, owner, ctx);
  const unwrapped = jsonUnwrappedOf(field);
  if (
    unwrapped &&
    !findAnn(field.annotations, "JsonIgnore") &&
    !isHidden(field.annotations) &&
    !rule.ignored &&
    annBool(findAnn(field.annotations, "JSONField")?.args ?? {}, "serialize") !== false
  ) {
    if (unwrapField(owner, field, unwrapped, ctx, properties, required, unwrap)) {
      return;
    }
  }

  if (rule.ignored) {
    return;
  }
  if (findAnn(field.annotations, "JsonIgnore")) {
    return;
  }
  if (isHidden(field.annotations)) {
    return;
  }
  // FASTJSON serialize=false 或 GSON 无Expose 视为忽略;@JSONField(name)/@SerializedName 重命名
  const jsonField = findAnn(field.annotations, "JSONField");
  if (jsonField) {
    const serialize = annBool(jsonField.args, "serialize");
    if (serialize === false) {
      return;
    }
  }
  const placement = fieldPlacement(field, rule, ctx, naming);
  // 同名字段保持原覆盖语义(子类隐藏父类字段、@JsonProperty 重名后者生效);
  // 展平字段的撞名告警与保留首个由 unwrapField 单独负责。
  properties[placement.name] = placement.schema;
  if (placement.required && !required.includes(placement.name)) {
    required.push(placement.name);
  }
}

/** 按既有口径计算字段的输出名、schema 与必填位(重命名/描述/弃用/示例/Bean Validation/规则覆盖) */
function fieldPlacement(
  field: FieldInfo,
  rule: FieldRuleEngineResult,
  ctx: ResolveContext,
  naming: JsonNamingStyle
): FieldPlacement {
  const jsonProp = findAnn(field.annotations, "JsonProperty");
  const gsonName = findAnn(field.annotations, "SerializedName");
  const fastName = findAnn(field.annotations, "JSONField");
  // JAXB(老 Jersey/JAX-RS 项目):Jackson 的 JAXB introspector 会用 @XmlElement(name)
  // 覆盖 JSON 属性名,排在 Jackson/Gson/Fastjson 之后、命名策略之前(#57)
  const xmlElement = findAnn(field.annotations, "XmlElement");
  const propName =
    rule.fieldName ??
    ((jsonProp ? annStr(jsonProp.args, "value", "name") : undefined) ??
      (gsonName ? annStr(gsonName.args, "value", "name") : undefined) ??
      (fastName ? annStr(fastName.args, "name") : undefined) ??
      (xmlElement ? annStr(xmlElement.args, "name") : undefined) ??
      (naming === "none" ? field.name : applyJsonNaming(naming, field.name)));
  let schema = resolveTypeText(field.typeText, ctx);
  // field.type 规则:整个替换输出 schema 类型(覆盖 $ref/数组/对象形态),保留 nullable
  if (rule.typeOverride) {
    const overridden: JsonSchema = { type: rule.typeOverride.type };
    if (rule.typeOverride.format) {
      overridden.format = rule.typeOverride.format;
    }
    if (schema.nullable) {
      overridden.nullable = true;
    }
    schema = overridden;
  }
  const desc = schemaDescription(field.annotations, field.javadoc?.description);
  let finalDesc = rule.appendDesc(desc, field, ctx);
  // 字段级 @Deprecated:javadoc 的 @deprecated 文本原文拼进 description(与注解/规则描述共存)
  if (field.deprecated) {
    const depNote = field.javadoc?.deprecated?.trim();
    const suffix = depNote ? `@deprecated ${depNote}` : "@deprecated";
    finalDesc = finalDesc ? `${finalDesc}\n${suffix}` : suffix;
  }
  if (finalDesc) {
    schema = withRefSiblings(schema, { description: finalDesc });
  }
  if (field.deprecated) {
    schema = withRefSiblings(schema, { deprecated: true });
  }
  const example = schemaExample(field.annotations);
  if (example) {
    schema = withRefSiblings(schema, { example });
  }
  schema = applyConstraints(field.annotations, schema);

  // 必填判定:@JsonProperty/@NotNull 家族 + swagger 注解
  // @ApiModelProperty(required=true)、@Schema(required=true 或 requiredMode=REQUIRED);
  // requiredMode 实参可能是 RequiredMode.REQUIRED 全限定写法,取最后一段比较
  const schemaAnn = findAnn(field.annotations, "Schema");
  const apiProp = findAnn(field.annotations, "ApiModelProperty");
  const requiredMode = schemaAnn ? annStr(schemaAnn.args, "requiredMode")?.split(".").pop() : undefined;
  let isRequired =
    annBool(jsonProp?.args ?? {}, "required") === true ||
    !!findAnn(field.annotations, "NotNull", "NotBlank", "NotEmpty") ||
    (apiProp ? annBool(apiProp.args, "required") === true : false) ||
    (schemaAnn ? annBool(schemaAnn.args, "required") === true : false) ||
    requiredMode === "REQUIRED";
  if (rule.required !== undefined) {
    isRequired = rule.required;
  }
  return { name: propName, schema, required: isRequired };
}

/**
 * 把 @JsonUnwrapped 字段目标类型的字段展平进宿主 properties。
 * 返回 true 表示已展平(宿主不再产出该嵌套属性);false 表示展平不适用,回退普通字段处理。
 */
function unwrapField(
  owner: ClassInfo,
  field: FieldInfo,
  spec: JsonUnwrappedSpec,
  ctx: ResolveContext,
  properties: Record<string, JsonSchema>,
  required: string[],
  unwrap: UnwrapContext | undefined
): boolean {
  const label = `${owner.simpleName}.${field.name}`;
  const t = parseTypeText(field.typeText);
  const chain = unwrap?.chain ?? [];
  const fail = (reason: string): boolean => {
    ctx.fieldWarnings?.push(`@JsonUnwrapped ${label} ${reason},按普通嵌套字段处理`);
    return false;
  };
  // 数组/集合/Map 不具备可展平的字段集(Jackson 同样只对 bean 属性展平)
  if (t.dims > 0) {
    return fail("目标是数组类型,无法展平");
  }
  const name = simpleName(t.name);
  if (COLLECTIONS.has(name) || MAPS.has(name)) {
    return fail(`目标是容器类型 ${name},无法展平`);
  }
  const target = resolveScopedType(ctx.index, t.name, ctx.scope);
  if (!target || (target.kind !== "class" && target.kind !== "record" && target.kind !== "interface")) {
    return fail(`目标类型 ${t.name} 不可解析或不是类/record`);
  }
  const identity = target.qualifiedName;
  if (chain.includes(identity)) {
    const cycle = [...chain, identity].join(" -> ");
    ctx.fieldWarnings?.push(`@JsonUnwrapped 循环展平:${cycle},已截断该分支`);
    return true; // 循环处不再重复展开,宿主仍按展平处理(字段已收敛)
  }
  const nextUnwrap: UnwrapContext = { chain: [...chain, identity] };
  // 展平目标的字段在目标自身的作用域与泛型绑定下解析
  const targetBindings = new Map<string, TypeRef>();
  target.typeParams.forEach((param, i) => {
    if (t.args[i]) {
      targetBindings.set(param, bindTypeArgument(t.args[i], ctx));
    }
  });
  const targetCtx: ResolveContext = { ...ctx, scope: typeScopeOf(target), bindings: targetBindings };
  // 被展平类型按它自己的 @JsonNaming 输出字段名(Jackson 展平的是目标 bean 的属性名),
  // 再把 prefix/suffix 叠加在这些名字上。
  const inner = collectProperties(target, targetCtx, nextUnwrap, beanJsonNaming(target, targetCtx));
  let added = 0;
  let skipped = 0;
  for (const [rawName, schema] of Object.entries(inner.properties)) {
    const propName = `${spec.prefix}${rawName}${spec.suffix}`;
    if (properties[propName] !== undefined) {
      skipped++;
      ctx.fieldWarnings?.push(
        `@JsonUnwrapped ${label} 展平字段 ${propName} 与已有字段冲突,保留首个`
      );
      continue;
    }
    properties[propName] = schema;
    added++;
    if (inner.required.includes(rawName) && !required.includes(propName)) {
      required.push(propName);
    }
  }
  if (skipped && !added) {
    ctx.fieldWarnings?.push(`@JsonUnwrapped ${label} 展平字段全部因冲突被跳过`);
  }
  return true;
}

/**
 * 提取一个类型的展平字段集(properties + required),含父类合并。
 * 与 classSchema 的字段合并同口径,但结果以属性表返回供展平消费。
 */
function collectProperties(
  info: ClassInfo,
  ctx: ResolveContext,
  unwrap: UnwrapContext,
  naming: JsonNamingStyle
): { properties: Record<string, JsonSchema>; required: string[] } {
  const fields: FieldInfo[] = info.fields.length ? info.fields : info.recordComponents;
  const classCtx: ResolveContext = { ...ctx, scope: typeScopeOf(info) };
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  if (info.superClass) {
    const supRef = parseTypeText(info.superClass);
    const supInfo = resolveScopedType(ctx.index, supRef.name, classCtx.scope);
    if (supInfo && supInfo.kind !== "enum") {
      const supBindings = new Map<string, TypeRef>();
      supInfo.typeParams.forEach((p, i) => {
        if (supRef.args[i]) {
          supBindings.set(p, bindTypeArgument(supRef.args[i], classCtx));
        }
      });
      // 命名策略是 bean 级(Jackson 的 @JsonNaming 作用于整个 bean 含继承字段):
      // 父类字段沿用子类的有效策略,与原先 classSchemaWithNaming 传同一 naming 一致。
      const sup = collectProperties(supInfo, { ...classCtx, bindings: supBindings }, unwrap, naming);
      Object.assign(properties, sup.properties);
      required.push(...sup.required);
    }
  }
  for (const field of fields) {
    collectField(info, field, classCtx, properties, required, unwrap, naming);
  }
  return { properties, required };
}

const PRIMITIVES: Record<string, JsonSchema> = {
  int: { type: "integer", format: "int32" },
  Integer: { type: "integer", format: "int32" },
  short: { type: "integer", format: "int32" },
  Short: { type: "integer", format: "int32" },
  byte: { type: "integer", format: "int32" },
  Byte: { type: "integer", format: "int32" },
  long: { type: "integer", format: "int64" },
  Long: { type: "integer", format: "int64" },
  BigInteger: { type: "integer", format: "int64" },
  float: { type: "number", format: "float" },
  Float: { type: "number", format: "float" },
  double: { type: "number", format: "double" },
  Double: { type: "number", format: "double" },
  BigDecimal: { type: "number", format: "double" },
  Number: { type: "number" },
  boolean: { type: "boolean" },
  Boolean: { type: "boolean" },
  char: { type: "string" },
  Character: { type: "string" },
  String: { type: "string" },
  CharSequence: { type: "string" },
  Object: { type: "object" },
  // java.lang.Void / void 不可实例化,恒为 null(常见于 ResponseDto<Void>)
  Void: { type: "object" },
  void: { type: "object" },
  Date: { type: "string", format: "date-time" },
  Timestamp: { type: "string", format: "date-time" },
  LocalDateTime: { type: "string", format: "date-time" },
  Instant: { type: "string", format: "date-time" },
  ZonedDateTime: { type: "string", format: "date-time" },
  OffsetDateTime: { type: "string", format: "date-time" },
  LocalDate: { type: "string", format: "date" },
  LocalTime: { type: "string" },
  Duration: { type: "string" },
  MultipartFile: { type: "string", format: "binary" },
  UUID: { type: "string", format: "uuid" },
};

const COLLECTIONS = new Set([
  "List", "ArrayList", "LinkedList", "Collection", "Set", "HashSet", "LinkedHashSet",
  "TreeSet", "Iterable", "Queue", "Deque", "Stack",
]);

const MAPS = new Set(["Map", "HashMap", "TreeMap", "LinkedHashMap", "ConcurrentHashMap", "SortedMap"]);

/** 分页包装:泛型实参 T 的 schema + 各库的字段形态 */
function pageSchema(name: string, t: TypeRef, ctx: ResolveContext): JsonSchema | undefined {
  const itemType = (): JsonSchema => (t.args[0] ? resolveType(t.args[0], ctx) : { type: "object" });
  const int64 = { type: "integer", format: "int64" } as JsonSchema;
  const int32 = { type: "integer", format: "int32" } as JsonSchema;
  const bool = { type: "boolean" } as JsonSchema;

  // PageHelper 的 PageInfo<T>
  if (name === "PageInfo") {
    return {
      type: "object",
      title: `PageInfo«${t.args[0] ? typeToKeyText(t.args[0]) : "Object"}»`,
      description: "分页数据(PageHelper)",
      properties: {
        total: { ...int64, description: "总记录数" },
        list: { type: "array", items: itemType(), description: "当前页数据" },
        pageNum: { ...int32, description: "当前页码" },
        pageSize: { ...int32, description: "每页条数" },
        pages: { ...int32, description: "总页数" },
        prePage: { ...int32, description: "上一页页码" },
        nextPage: { ...int32, description: "下一页页码" },
        isFirstPage: { ...bool, description: "是否首页" },
        isLastPage: { ...bool, description: "是否末页" },
        hasPreviousPage: { ...bool, description: "是否有上一页" },
        hasNextPage: { ...bool, description: "是否有下一页" },
      },
    };
  }

  // MyBatis-Plus 的 IPage<T>
  if (name === "IPage") {
    return {
      type: "object",
      title: `IPage«${t.args[0] ? typeToKeyText(t.args[0]) : "Object"}»`,
      description: "分页数据(MyBatis-Plus)",
      properties: {
        records: { type: "array", items: itemType(), description: "当前页数据" },
        total: { ...int64, description: "总记录数" },
        size: { ...int64, description: "每页条数" },
        current: { ...int64, description: "当前页码" },
        pages: { ...int64, description: "总页数" },
      },
    };
  }

  // 简单名 Page/PageImpl/Slice:按配置风格展开
  if (name === "Page" || name === "PageImpl" || name === "Slice") {
    const style =
      name === "Slice"
        ? "spring-data"
        : ctx.options?.pageStyle === "spring-data"
          ? "spring-data"
          : "mybatis-plus";
    if (style === "spring-data") {
      return {
        type: "object",
        title: `Page«${t.args[0] ? typeToKeyText(t.args[0]) : "Object"}»`,
        description: "分页数据(Spring Data)",
        properties: {
          content: { type: "array", items: itemType(), description: "当前页数据" },
          totalElements: { ...int64, description: "总记录数" },
          totalPages: { ...int32, description: "总页数" },
          number: { ...int32, description: "当前页码(0 基)" },
          size: { ...int32, description: "每页条数" },
          numberOfElements: { ...int32, description: "当前页实际条数" },
          first: { ...bool, description: "是否首页" },
          last: { ...bool, description: "是否末页" },
          empty: { ...bool, description: "是否为空" },
        },
      };
    }
    return {
      type: "object",
      title: `Page«${t.args[0] ? typeToKeyText(t.args[0]) : "Object"}»`,
      description: "分页数据(MyBatis-Plus)",
      properties: {
        records: { type: "array", items: itemType(), description: "当前页数据" },
        total: { ...int64, description: "总记录数" },
        size: { ...int64, description: "每页条数" },
        current: { ...int64, description: "当前页码" },
        pages: { ...int64, description: "总页数" },
      },
    };
  }
  return undefined;
}

/**
 * Optional<DTO> 的可空引用:由注册表生成独立 <Type>Nullable 组件,
 * 其 schema 复制自基础 DTO 并补 nullable/type,不使用 allOf,
 * 因此 null 不会继续受被引用 DTO 的非空约束。递归构建中的基础组件会先占名,
 * 完成后由注册表回填。
 */
function nullableRefSchema(schema: JsonSchema, ctx: ResolveContext): JsonSchema | undefined {
  const prefix = "#/components/schemas/";
  const ref = schema.$ref;
  if (!ref?.startsWith(prefix)) {
    return undefined;
  }
  return ctx.registry.getOrAddNullableRef(ref.slice(prefix.length));
}

function builtinSchema(name: string, t: TypeRef, ctx: ResolveContext): JsonSchema | undefined {
  const prim = PRIMITIVES[name];
  if (prim) {
    return { ...prim };
  }
  if (COLLECTIONS.has(name)) {
    return { type: "array", items: t.args[0] ? resolveType(t.args[0], ctx) : { type: "object" } };
  }
  if (MAPS.has(name)) {
    return { type: "object", additionalProperties: t.args[1] ? resolveType(t.args[1], ctx) : { type: "object" } };
  }
  // 常见包装:响应实体 / 响应式 / 异步返回 —— 响应体就是泛型实参
  if (TRANSPARENT_RESPONSE_WRAPPERS.has(name)) {
    return t.args[0] ? resolveType(t.args[0], ctx) : undefined;
  }
  if (name === "Flux") {
    return { type: "array", items: t.args[0] ? resolveType(t.args[0], ctx) : { type: "object" } };
  }
  if (name === "Optional") {
    const inner = t.args[0] ? resolveType(t.args[0], ctx) : { type: "object" };
    // OpenAPI 3.0.3 中 allOf 仍要求满足被引用的非 null DTO,包装层的 nullable 无法让 null 通过。
    // 组件已构建时内联 DTO 并加 type/nullable,保证 Optional<DTO> 真正接受 null。
    const nullableRef = nullableRefSchema(inner, ctx);
    if (nullableRef) {
      return nullableRef;
    }
    return withRefSiblings(inner, { nullable: true });
  }
  return undefined;
}

/** 从 Swagger/OpenAPI 注解与 Javadoc 中取描述(注解优先) */
export function schemaDescription(annotations: AnnotationInfo[], fallback?: string): string | undefined {
  const schema = findAnn(annotations, "Schema");
  const d1 = schema ? annStr(schema.args, "description", "value") : undefined;
  if (d1) {
    return d1;
  }
  const modelProp = findAnn(annotations, "ApiModelProperty");
  const d2 = modelProp ? annStr(modelProp.args, "value") : undefined;
  if (d2) {
    return d2;
  }
  return fallback && fallback.trim() ? fallback : undefined;
}

/** 注解中声明 hidden 的(@Schema(hidden=true)/@ApiModelProperty(hidden=true)) */
export function isHidden(annotations: AnnotationInfo[]): boolean {
  const schema = findAnn(annotations, "Schema");
  if (schema && annBool(schema.args, "hidden") === true) {
    return true;
  }
  const modelProp = findAnn(annotations, "ApiModelProperty");
  if (modelProp && annBool(modelProp.args, "hidden") === true) {
    return true;
  }
  // JAXB: @XmlTransient 显式排除字段,与 hidden 同义 (#57)
  return findAnn(annotations, "XmlTransient") !== undefined;
}

/**
 * Bean Validation 约束 -> JSON Schema:
 * @Size -> minLength/maxLength/minItems/maxItems,@Min/@Max/@DecimalMin/@DecimalMax/@Positive... -> minimum/maximum,
 * @Pattern -> pattern,@Email -> format,@NotBlank/@NotEmpty -> minLength/minItems。
 */
/** 会产生 JSON Schema 约束的注解;无这些注解时不需要把 $ref 包成 allOf */
const CONSTRAINT_ANNOTATIONS = new Set([
  "Size", "Min", "Max", "DecimalMin", "DecimalMax", "Positive", "PositiveOrZero",
  "Negative", "NegativeOrZero", "Pattern", "Email", "NotBlank", "NotEmpty",
]);

export function applyConstraints(annotations: AnnotationInfo[], schema: JsonSchema): JsonSchema {
  if (!annotations.some((ann) => CONSTRAINT_ANNOTATIONS.has(ann.name))) {
    return schema;
  }
  // Reference Object 在 OpenAPI 3.0.3 中不支持兄弟字段:先在原位包成 allOf,
  // 参数(@ModelAttribute 等)与字段(@Size/@Min)共用同一套约束逻辑。
  if (schema.$ref) {
    const ref = schema.$ref;
    delete schema.$ref;
    schema.allOf = [{ $ref: ref }];
  }
  const isString = schema.type === "string";
  const isArray = schema.type === "array";

  const size = findAnn(annotations, "Size");
  if (size) {
    const min = annNum(size.args, "min");
    const max = annNum(size.args, "max");
    if (isArray) {
      if (min !== undefined) {
        schema.minItems = min;
      }
      if (max !== undefined) {
        schema.maxItems = max;
      }
    } else if (isString) {
      if (min !== undefined) {
        schema.minLength = min;
      }
      if (max !== undefined) {
        schema.maxLength = max;
      }
    }
  }

  const range = (ann: AnnotationInfo | undefined, key: "minimum" | "maximum") => {
    if (!ann) {
      return;
    }
    const v = annStr(ann.args, "value");
    // Java 字面量可能带后缀(@Min(100L)/@Max(9.9f)):剥离 [lLdDfF] 再求值,而不是静默丢约束
    const num = v !== undefined ? javaNumberLiteral(v) : undefined;
    if (num === undefined) {
      return;
    }
    schema[key] = num;
    // OpenAPI 3.0 的 exclusiveMinimum/Maximum 是布尔修饰符(3.1 才是数值),须与 minimum/maximum 同用
    const inclusive = annBool(ann.args, "inclusive");
    if (inclusive === false) {
      if (key === "minimum") {
        schema.exclusiveMinimum = true;
      } else {
        schema.exclusiveMaximum = true;
      }
    }
  };
  range(findAnn(annotations, "Min"), "minimum");
  range(findAnn(annotations, "Max"), "maximum");
  range(findAnn(annotations, "DecimalMin"), "minimum");
  range(findAnn(annotations, "DecimalMax"), "maximum");

  const positive = findAnn(annotations, "Positive", "PositiveOrZero");
  if (positive) {
    schema.minimum = 0;
    if (positive.name === "Positive") {
      schema.exclusiveMinimum = true;
    }
  }
  const negative = findAnn(annotations, "Negative", "NegativeOrZero");
  if (negative) {
    schema.maximum = 0;
    if (negative.name === "Negative") {
      schema.exclusiveMaximum = true;
    }
  }

  const pattern = findAnn(annotations, "Pattern");
  const regexp = pattern ? annStr(pattern.args, "regexp", "value") : undefined;
  if (regexp) {
    schema.pattern = regexp;
  }
  if (isString && findAnn(annotations, "Email")) {
    schema.format = "email";
  }
  if (findAnn(annotations, "NotBlank", "NotEmpty")) {
    if (isArray) {
      schema.minItems = schema.minItems ?? 1;
    } else if (isString) {
      schema.minLength = schema.minLength ?? 1;
    }
  }
  return schema;
}

/** 注解数值实参求值:容忍 Java 字面量后缀(100L、5.5f、1e3d);非数值返回 undefined */
function javaNumberLiteral(raw: string): number | undefined {
  const s = raw.trim();
  // 仅当后缀前是合法数字形态时才剥离后缀;"abc"/"1Lx" 之类不剥
  const m = /^([+-]?(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))[lLdDfF]?$/.exec(s);
  if (!m) {
    return undefined;
  }
  const n = Number(m[1]);
  return Number.isNaN(n) ? undefined : n;
}

function annNum(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (typeof v === "number") {
    return v;
  }
  if (typeof v === "string" && v.trim() !== "") {
    return javaNumberLiteral(v);
  }
  return undefined;
}

/** 从注解中取 example */
export function schemaExample(annotations: AnnotationInfo[]): string | undefined {
  const schema = findAnn(annotations, "Schema");
  const e1 = schema ? annStr(schema.args, "example") : undefined;
  if (e1) {
    return e1;
  }
  const modelProp = findAnn(annotations, "ApiModelProperty");
  return modelProp ? annStr(modelProp.args, "example") : undefined;
}

/* ---------------- .apifox-helper.properties 字段级规则 ---------------- */

/**
 * 取字段的枚举类型名:字段本身是枚举,或数组/集合的元素类型是枚举(如 List<HighRiskFactorCode>、MyEnum[]),
 * 与 .apifox-helper.properties 中 helper.findClass(it.type()?.name())?.isEnum() 的判定意图对齐。
 * 非枚举返回 undefined。
 */
function enumTypeNameOf(field: FieldInfo, ctx: ResolveContext): string | undefined {
  let t = parseTypeText(field.typeText);
  // 逐层剥掉数组维度与集合包装(限 8 层,防御异常类型声明)
  for (let depth = 0; depth < 8; depth++) {
    if (t.dims > 0) {
      t = { ...t, dims: t.dims - 1 };
      continue;
    }
    const name = simpleName(t.name);
    if (COLLECTIONS.has(name) && t.args[0]) {
      t = t.args[0];
      continue;
    }
    const info = resolveScopedType(ctx.index, name, ctx.scope);
    return info && info.kind === "enum" ? name : undefined;
  }
  return undefined;
}

interface FieldRuleEngineResult {
  /** field.ignore 命中 → 忽略字段 */
  ignored: boolean;
  /** field.name 覆盖字段名 */
  fieldName?: string;
  /** field.required 覆盖 required */
  required?: boolean;
  /** field.type 覆盖输出 schema 类型 */
  typeOverride?: FieldTypeOverride;
  /** 追加/设置 description 的规则结果 */
  appendDesc: (currentDesc: string | undefined, field: FieldInfo, ctx: ResolveContext) => string | undefined;
}

/** 字段的 @JsonUnwrapped 声明(enabled/prefix/suffix);enabled=false 视为未声明 */
interface JsonUnwrappedSpec {
  prefix: string;
  suffix: string;
}

/**
 * 读字段上的 @JsonUnwrapped:
 * - enabled=false 显式关闭,按普通嵌套字段处理;
 * - prefix/suffix 展开为展平字段名的前后缀。
 */
function jsonUnwrappedOf(field: FieldInfo): JsonUnwrappedSpec | undefined {
  const ann = findAnn(field.annotations, "JsonUnwrapped");
  if (!ann) {
    return undefined;
  }
  if (annBool(ann.args, "enabled") === false) {
    return undefined;
  }
  return {
    prefix: annStr(ann.args, "prefix") ?? "",
    suffix: annStr(ann.args, "suffix") ?? "",
  };
}

/** 展平中的类型身份链(检测 A 展平 B、B 展平 A 的循环) */
interface UnwrapContext {
  chain: string[];
}

/** field.type/param.type 允许的 schema 类型覆盖值 */
export interface FieldTypeOverride {
  type: string;
  format?: string;
}

const FIELD_TYPE_OVERRIDABLE = new Set(["string", "integer", "number", "boolean", "object", "array"]);

/** 解析 field.type 规则值:`type` 或 `type:format`(如 string、integer:int64);非法返回 undefined */
function parseFieldTypeOverride(raw: string): FieldTypeOverride | undefined {
  const m = /^([a-zA-Z]+)(?::([a-zA-Z0-9._-]+))?$/.exec(raw.trim());
  if (!m) {
    return undefined;
  }
  const type = m[1].toLowerCase();
  if (!FIELD_TYPE_OVERRIDABLE.has(type)) {
    return undefined;
  }
  return { type, format: m[2] };
}

/** 把 RuleContext 所需的字段元数据补齐到 ctx.fieldRules 对象 */
function fieldRuleContext(field: FieldInfo, classInfo: ClassInfo, ctx: ResolveContext): RuleContext {
  const enumName = enumTypeNameOf(field, ctx);
  return {
    annotations: field.annotations,
    javadocRaw: rawJavadocOf(field),
    subject: `${classInfo.simpleName}.${field.name}`,
    fieldName: field.name,
    isEnum: enumName !== undefined,
    enumSimpleName: enumName,
    fieldType: field.typeText.replace(/\s+/g, ""),
    fieldTypeSimple: simpleName(parseTypeText(field.typeText).name),
  };
}

/** 返回字段 javadoc 原文(供 #tag 语法);无则 undefined */
function rawJavadocOf(field: FieldInfo): string | undefined {
  return field.javadocRaw;
}

/** 从 rules 中收集适用于某字段的全部 field.* 规则并求值 */
function fieldRuleEngine(field: FieldInfo, classInfo: ClassInfo, ctx: ResolveContext): FieldRuleEngineResult {
  const result: FieldRuleEngineResult = {
    ignored: false,
    appendDesc: (_d, _f, _c) => _d,
  };
  // enumFieldDoc 开关不依赖 rules,单独处理(集合元素为枚举时同样追加,如 List<MyEnum>)
  const enumName = ctx.options?.enumFieldDoc === true ? enumTypeNameOf(field, ctx) : undefined;
  if (enumName) {
    result.appendDesc = (_currentDesc: string | undefined, _f, _c) =>
      _currentDesc ? `${_currentDesc}\n(枚举类:${enumName})` : `(枚举类:${enumName})`;
  }
  const rules = ctx.fieldRules;
  if (!rules) {
    return result;
  }
  // 按模块目录隔离(#17):字段规则只应用对声明类所在源文件生效的条目
  const entries = entriesForFile(rules, classInfo.fsPath);
  const rctx = fieldRuleContext(field, classInfo, ctx);
  const warn = (msg: string) => {
    ctx.fieldWarnings?.push(msg);
  };

  // field.ignore:任一命中 → 忽略
  // 语义:#tag/@ann 命中即忽略;groovy 安全形态返回非空/true 才忽略;
  // 字面量值视为“字段名等于该值”才忽略(对齐 demo 的 field.ignore=ignoreLog 用法)。
  for (const e of entries) {
    if (e.key !== "field.ignore" && e.key !== "json.rule.field.ignore") {
      continue;
    }
    const cond = evalCondition(e.cond, rctx, e.key, warn);
    if (!cond.supported) {
      warn(`${e.key} 条件无法求值,已跳过:${truncate(e.cond ?? "", 50)}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (!cond.hit) {
      continue;
    }
    const syn = detectValueSyntax(e.value);
    let ignoreNow = false;
    if (syn.type === "literal") {
      ignoreNow = syn.body === field.name;
    } else {
      const v = evalRuleValue(e.value, rctx, e.key, warn);
      if (v.skipped && v.reason) {
        warn(`${v.reason}(文件 ${e.file}:${e.line})`);
        continue;
      }
      ignoreNow = v.matched && v.value !== undefined && v.value !== "" && v.value !== "false";
    }
    if (ignoreNow) {
      result.ignored = true;
    }
  }
  if (result.ignored) {
    return result;
  }

  // field.name:覆盖输出名(仅字面量/简单值;规则命中且值可用才生效)
  for (const e of entries) {
    if (e.key !== "field.name") {
      continue;
    }
    const cond = evalCondition(e.cond, rctx, e.key, warn);
    if (!cond.supported || !cond.hit) {
      continue;
    }
    const v = evalRuleValue(e.value, rctx, e.key, warn);
    if (v.matched && v.value !== undefined && v.value.trim()) {
      result.fieldName = v.value;
    }
  }

  // field.required:命中 true → required;false → 非 required
  for (const e of entries) {
    if (e.key !== "field.required") {
      continue;
    }
    const cond = evalCondition(e.cond, rctx, e.key, warn);
    if (!cond.supported || !cond.hit) {
      continue;
    }
    const v = evalRuleValue(e.value, rctx, e.key, warn);
    if (v.matched) {
      result.required = v.value === "true" || v.value === "TRUE";
    }
  }

  // field.type:命中且值为合法类型声明(type 或 type:format)→ 覆盖输出 schema 类型;
  // 多条命中后者生效(后面的 entry 覆盖前面)
  for (const e of entries) {
    if (e.key !== "field.type" && e.key !== "json.rule.field.type") {
      continue;
    }
    const cond = evalCondition(e.cond, rctx, e.key, warn);
    if (!cond.supported) {
      warn(`${e.key} 条件无法求值,已跳过:${truncate(e.cond ?? "", 50)}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (!cond.hit) {
      continue;
    }
    const v = evalRuleValue(e.value, rctx, e.key, warn);
    if (v.skipped && v.reason) {
      warn(`${v.reason}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (!v.matched || v.value === undefined || !v.value.trim()) {
      continue;
    }
    const override = parseFieldTypeOverride(v.value);
    if (!override) {
      warn(`field.type 的值不是合法的类型声明(type 或 type:format):${truncate(v.value, 40)}(文件 ${e.file}:${e.line})`);
      continue;
    }
    result.typeOverride = override;
  }

  // field.doc / field.description:收集全部命中规则(追加)
  const docRules: { text: string }[] = [];
  for (const e of entries) {
    if (e.key !== "field.doc" && e.key !== "field.description" && e.key !== "json.rule.field.description") {
      continue;
    }
    const cond = evalCondition(e.cond, rctx, e.key, warn);
    if (!cond.supported) {
      warn(`${e.key} 条件无法求值,已跳过:${truncate(e.cond ?? "", 50)}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (!cond.hit) {
      continue;
    }
    const v = evalRuleValue(e.value, rctx, e.key, warn);
    if (v.skipped && v.reason) {
      warn(`${v.reason}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (v.matched && v.value !== undefined && v.value.trim()) {
      docRules.push({ text: v.value });
    }
  }
  if (docRules.length) {
    const prevAppend = result.appendDesc;
    result.appendDesc = (currentDesc, field, ctx) => {
      let d = prevAppend(currentDesc, field, ctx);
      for (const r of docRules) {
        if (!d) {
          d = r.text;
        } else if (!d.includes(r.text)) {
          d = d + "\n" + r.text;
        }
      }
      return d;
    };
  }
  return result;
}

/** param.* 参数级规则结果(path/query/header 参数与 multipart 表单字段共用) */
export interface ParamRuleResult {
  ignored: boolean;
  required?: boolean;
  typeOverride?: FieldTypeOverride;
  /** param.doc/param.description 追加的描述(按命中顺序) */
  appendDoc: string[];
}

/** 可参与参数级规则求值的最小参数形态(ParameterInfo 与 multipart 表单字段均满足) */
export interface ParamRuleSubject {
  name: string;
  typeText: string;
  description?: string | undefined;
  annotations?: AnnotationInfo[];
}

/**
 * 参数级规则:param.ignore / param.required / param.type / param.doc(同 json.rule.param.*)。
 * 谓词语义与 field.* 相同(#tag/@注解/groovy 安全形态可用 it.name()/it.type()),
 * 只是键名与作用域不同——参数不是类字段,雪花 ID 之类的按名/按型谓词可复用同一写法。
 * subject 用 `Controller.method` 前缀书写,保证告警能被子集同步的过滤按接口归属。
 */
export function paramRuleEngine(p: ParamRuleSubject, subject: string, ctx: ResolveContext): ParamRuleResult {
  const result: ParamRuleResult = { ignored: false, appendDoc: [] };
  const rules = ctx.fieldRules;
  if (!rules) {
    return result;
  }
  // 参数级规则跟随接口声明所在文件的模块作用域(#17);subject 前缀用于告警归属
  const entries = entriesForFile(rules, ctx.sourceFsPath);
  const t = parseTypeText(p.typeText);
  const info = resolveScopedType(ctx.index, t.name, ctx.scope);
  const rctx: RuleContext = {
    annotations: p.annotations ?? [],
    javadocRaw: p.description,
    subject: `${subject} 的参数 ${p.name}`,
    fieldName: p.name,
    isEnum: info?.kind === "enum",
    enumSimpleName: info?.kind === "enum" ? info.simpleName : undefined,
    fieldType: p.typeText.replace(/\s+/g, ""),
    fieldTypeSimple: simpleName(t.name),
  };
  const warn = (msg: string) => {
    ctx.fieldWarnings?.push(`${subject}: 参数 ${p.name}: ${msg}`);
  };

  // param.ignore:任一命中 → 忽略;字面量值视为"参数名等于该值"(与 field.ignore 同口径)
  for (const e of entries) {
    if (e.key !== "param.ignore") {
      continue;
    }
    const cond = evalCondition(e.cond, rctx, e.key, warn);
    if (!cond.supported) {
      warn(`param.ignore 条件无法求值,已跳过:${truncate(e.cond ?? "", 50)}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (!cond.hit) {
      continue;
    }
    const syn = detectValueSyntax(e.value);
    let ignoreNow = false;
    if (syn.type === "literal") {
      ignoreNow = syn.body === p.name;
    } else {
      const v = evalRuleValue(e.value, rctx, e.key, warn);
      if (v.skipped && v.reason) {
        warn(`${v.reason}(文件 ${e.file}:${e.line})`);
        continue;
      }
      ignoreNow = v.matched && v.value !== undefined && v.value !== "" && v.value !== "false";
    }
    if (ignoreNow) {
      result.ignored = true;
    }
  }
  if (result.ignored) {
    return result;
  }

  // param.required:命中 true → required;false → 非 required
  for (const e of entries) {
    if (e.key !== "param.required") {
      continue;
    }
    const cond = evalCondition(e.cond, rctx, e.key, warn);
    if (!cond.supported || !cond.hit) {
      continue;
    }
    const v = evalRuleValue(e.value, rctx, e.key, warn);
    if (v.matched) {
      result.required = v.value === "true" || v.value === "TRUE";
    }
  }

  // param.type:与 field.type 同语义(type 或 type:format,多条命中后者生效)
  for (const e of entries) {
    if (e.key !== "param.type" && e.key !== "json.rule.param.type") {
      continue;
    }
    const cond = evalCondition(e.cond, rctx, e.key, warn);
    if (!cond.supported) {
      warn(`param.type 条件无法求值,已跳过:${truncate(e.cond ?? "", 50)}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (!cond.hit) {
      continue;
    }
    const v = evalRuleValue(e.value, rctx, e.key, warn);
    if (v.skipped && v.reason) {
      warn(`${v.reason}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (!v.matched || v.value === undefined || !v.value.trim()) {
      continue;
    }
    const override = parseFieldTypeOverride(v.value);
    if (!override) {
      warn(`param.type 的值不是合法的类型声明(type 或 type:format):${truncate(v.value, 40)}(文件 ${e.file}:${e.line})`);
      continue;
    }
    result.typeOverride = override;
  }

  // param.doc / param.description:收集全部命中规则(追加)
  for (const e of entries) {
    if (e.key !== "param.doc" && e.key !== "param.description") {
      continue;
    }
    const cond = evalCondition(e.cond, rctx, e.key, warn);
    if (!cond.supported) {
      warn(`param.doc 条件无法求值,已跳过:${truncate(e.cond ?? "", 50)}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (!cond.hit) {
      continue;
    }
    const v = evalRuleValue(e.value, rctx, e.key, warn);
    if (v.skipped && v.reason) {
      warn(`${v.reason}(文件 ${e.file}:${e.line})`);
      continue;
    }
    if (v.matched && v.value !== undefined && v.value.trim()) {
      result.appendDoc.push(v.value);
    }
  }
  return result;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

