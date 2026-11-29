import { AnnotationInfo } from "./annotation";
import { annStr, findAnn } from "./model";

/**
 * Jackson 类级 `@JsonNaming` 支持的属性命名策略。
 * `none` 表示显式恢复 Jackson 默认命名(不转换),用于 `@JsonNaming` 无参或 `LowerCamelCaseStrategy`。
 */
export type JsonNamingStyle =
  | "none"
  | "snake"
  | "kebab"
  | "lower"
  | "lower-dot"
  | "upper-camel";

export interface JsonNamingResolution {
  /** 类上声明的策略;`none` 表示显式恢复默认命名 */
  naming: JsonNamingStyle;
  /** 无法识别的策略类原文(= 或全限定类名),由调用方告警 */
  unsupported?: string;
}

/**
 * 读取类级 `@JsonNaming`。
 * 值可能是源码形态(`PropertyNamingStrategies.SnakeCaseStrategy.class`,
 * 含全限定写法)或字节码形态(`com.fasterxml.jackson.databind.PropertyNamingStrategies$SnakeCaseStrategy`),
 * 因此按最后一段类名匹配,同时接受旧版 `PropertyNamingStrategy` 里的别名类。
 * 未声明返回 undefined(不覆盖外层/父类策略)。
 */
export function readJsonNaming(annotations: AnnotationInfo[]): JsonNamingResolution | undefined {
  const ann = findAnn(annotations, "JsonNaming");
  if (!ann) {
    return undefined;
  }
  const raw = annStr(ann.args, "value");
  if (!raw) {
    // 无参时默认 PropertyNamingStrategy.class,即不指定策略
    return { naming: "none" };
  }
  const className = raw
    .trim()
    .replace(/\.class$/, "")
    .split(/[.$]/)
    .filter(Boolean)
    .pop();
  switch (className) {
    case "SnakeCaseStrategy":
    case "LowerCaseWithUnderscoresStrategy":
      return { naming: "snake" };
    case "KebabCaseStrategy":
      return { naming: "kebab" };
    case "LowerCaseStrategy":
      return { naming: "lower" };
    case "UpperCamelCaseStrategy":
    case "PascalCaseStrategy":
      return { naming: "upper-camel" };
    case "LowerDotCaseStrategy":
      return { naming: "lower-dot" };
    case "LowerCamelCaseStrategy":
    case "PropertyNamingStrategy":
    case "PropertyNamingStrategies":
      return { naming: "none" };
    default:
      return { naming: "none", unsupported: raw.trim() };
  }
}

/**
 * 按策略转换一个隐式属性名(Java 字段名)。
 * 转换规则逐字移植 Jackson `PropertyNamingStrategies` 的实现,示例:
 * snake `userName` → `user_name`、kebab `userName` → `user-name`、lower `userName` → `username`、
 * upper-camel `userName` → `UserName`、lower-dot `userName` → `user.name`。
 */
export function applyJsonNaming(naming: JsonNamingStyle, input: string): string {
  switch (naming) {
    case "snake":
      return snakeCase(input);
    case "kebab":
      return lowerCaseWithSeparator(input, "-");
    case "lower-dot":
      return lowerCaseWithSeparator(input, ".");
    case "lower":
      return input ? input.toLowerCase() : input;
    case "upper-camel":
      return upperCamelCase(input);
    case "none":
      return input;
  }
}

/** Java Character.isUpperCase 的近似(排除无大小写区分的字符,如数字) */
function isUpperCase(ch: string): boolean {
  const lower = ch.toLowerCase();
  return lower !== ch && ch === ch.toUpperCase();
}

/** Jackson SnakeCaseStrategy.translate */
function snakeCase(input: string): string {
  let result = "";
  let wasPrevTranslated = false;
  for (let i = 0; i < input.length; i++) {
    let c = input.charAt(i);
    if (i > 0 || c !== "_") {
      if (isUpperCase(c)) {
        if (!wasPrevTranslated && result.length > 0 && result.charAt(result.length - 1) !== "_") {
          result += "_";
        }
        c = c.toLowerCase();
        wasPrevTranslated = true;
      } else {
        wasPrevTranslated = false;
      }
      result += c;
    }
  }
  return result.length > 0 ? result : input;
}

/**
 * Jackson `PropertyNamingStrategies.NamingBase.translateLowerCaseWithSeparator`
 * (KebabCase / LowerDotCase 共用):连续大写按缩写处理,分隔符插在最后一个大写字母前。
 */
function lowerCaseWithSeparator(input: string, separator: string): string {
  const length = input.length;
  if (!length) {
    return input;
  }
  let result = "";
  let upperCount = 0;
  for (let i = 0; i < length; i++) {
    const ch = input.charAt(i);
    const lc = ch.toLowerCase();
    if (lc === ch) {
      if (upperCount > 1) {
        result = result.slice(0, -1) + separator + result.slice(result.length - 1);
      }
      upperCount = 0;
    } else {
      if (upperCount === 0 && i > 0) {
        result += separator;
      }
      upperCount++;
    }
    result += lc;
  }
  return result;
}

/** Jackson UpperCamelCaseStrategy.translate:仅首字母转大写 */
function upperCamelCase(input: string): string {
  if (!input.length) {
    return input;
  }
  const first = input.charAt(0);
  const upper = first.toUpperCase();
  return first === upper ? input : upper + input.slice(1);
}

