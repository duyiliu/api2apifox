/**
 * Java 类型声明文本的轻量解析器(输入是从源码切出的类型串,如
 * "ApiResult<List<UserVO>>"、"Map<String, List<User>>"、"String[][]")。
 */
export interface TypeRef {
  /** 不含泛型参数与数组维度的名字,可能是限定名(a.b.C) */
  name: string;
  /** 泛型实参 */
  args: TypeRef[];
  /** 数组维度 */
  dims: number;
  /** 通配符形式:"?"、"extends"、"super" */
  wildcard?: "?" | "extends" | "super";
}

export function parseTypeText(text: string): TypeRef {
  const parser = new TypeParser(text.replace(/\s+/g, " ").trim());
  const t = parser.parseType();
  return t;
}

/** 把 TypeRef 还原为稳定的 key 文本(用于 schema 命名) */
export function typeToKeyText(t: TypeRef): string {
  const base = t.name + (t.args.length ? "«" + t.args.map(typeToKeyText).join(",") + "»" : "");
  return base + "[]".repeat(t.dims);
}

/** 取最后一段简单名 */
export function simpleName(qualified: string): string {
  const i = qualified.lastIndexOf(".");
  return i >= 0 ? qualified.slice(i + 1) : qualified;
}

/** 泛型形参绑定:形参名 -> 具体类型实参(与 schemaResolver 的 DTO 泛型绑定同口径) */
export type TypeBindings = Map<string, TypeRef>;

/** 把 TypeRef 还原为源码风格的类型文本(仅用于替换后的重新渲染) */
export function typeRefText(t: TypeRef): string {
  const prefix =
    t.wildcard === "?" ? "?" : t.wildcard === "extends" ? "? extends " : t.wildcard === "super" ? "? super " : "";
  const base = t.wildcard === "?" ? "" : t.name;
  const args = t.wildcard === "?" || !t.args.length ? "" : "<" + t.args.map(typeRefText).join(", ") + ">";
  return `${prefix}${base}${args}${"[]".repeat(t.dims)}`;
}

/**
 * 类型文本里的泛型形参替换:把引用到绑定表的形参名就地换成实参。
 *
 * 只替换「单独的形参名」——限定名(`a.T.B`)、带泛型实参的同名类型(`T<X>`)、
 * 注解名(`@T`)与 wildcard 关键字都不替换;数组维度、通配符、类型注解等其余文本逐字保留,
 * 因此 `T[]` 且 `T = List<User>` 得到 `List<User>[]`,`List<@Valid T>` 得到 `List<@Valid User>`。
 *
 * `typeParams` 给出声明类型的形参名后,返回值额外报告「被引用但实例化不了」的形参
 * (继承时未给实参,或实参本身仍是形参),供调用方告警。
 */
export function substituteTypeText(
  text: string,
  bindings: TypeBindings | undefined,
  typeParams?: Iterable<string>
): TypeSubstitution {
  const params = new Set(typeParams ?? []);
  const referenced = new Set<string>();
  const unbound: string[] = [];
  const note = (name: string) => {
    if (!params.has(name) || referenced.has(name)) {
      return;
    }
    referenced.add(name);
    if (!resolveTypeBinding(name, bindings)) {
      unbound.push(name);
    }
  };
  let changed = false;
  const out = text.replace(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g, (token, offset: number, whole: string) => {
    const before = whole.slice(0, offset).replace(/\s+$/, "");
    const after = whole.slice(offset + token.length);
    // 限定名 / 注解名 / 带泛型实参的同名类型都不是形参引用
    if (before.endsWith("@")) {
      return token;
    }
    if (token.includes(".") || /^\s*</.test(after)) {
      return token;
    }
    note(token);
    const resolved = bindings?.size ? resolveTypeBinding(token, bindings) : undefined;
    if (resolved === undefined) {
      return token;
    }
    changed = true;
    return typeRefText(resolved);
  });
  return { text: changed ? out : text, unbound };
}

/**
 * 对 TypeRef 递归做泛型形参替换(与 substituteTypeText 同口径,但作用于结构化类型):
 *  - 名字命中绑定 → 用绑定值替换,并把外层数组维度并入(`U[]` 且 `U = User` → `User[]`);
 *  - 泛型实参递归替换(`List<U>` → `List<User>`);
 *  - 限定名 / 未命中绑定 / 自引用保持原样,不误替换。
 * 用于多级继承时把「组合实参」(`Base<List<U>>` / `Base<U[]>`)沿链实例化后再绑定到下一层。
 */
export function substituteTypeRef(t: TypeRef, bindings: TypeBindings | undefined, seen: Set<string> = new Set()): TypeRef {
  const isVariable = !t.name.includes(".") && !t.wildcard;
  const bound = isVariable ? resolveTypeBinding(t.name, bindings) : undefined;
  if (bound && !seen.has(t.name)) {
    const nextSeen = new Set(seen).add(t.name);
    const resolved: TypeRef = {
      ...bound,
      args: bound.args.map((a) => substituteTypeRef(a, bindings, nextSeen)),
      dims: bound.dims + t.dims,
    };
    // 通配符/维度以绑定值为准,仅合并外层维度;数组维度叠加已在 dims 完成
    return resolved;
  }
  if (!t.args.length) {
    return t;
  }
  return { ...t, args: t.args.map((a) => substituteTypeRef(a, bindings, seen)) };
}

/**
 * 沿绑定链求形参的最终实参(`T -> U -> User` 返回 `User`)。
 * 未绑定、自引用(`T -> T`)或链最终仍停在形参上时返回 undefined(未实例化)。
 */
export function resolveTypeBinding(
  name: string,
  bindings: TypeBindings | undefined,
  seen: Set<string> = new Set()
): TypeRef | undefined {
  if (!bindings) {
    return undefined;
  }
  const bound = bindings.get(name);
  if (!bound || seen.has(name)) {
    return undefined;
  }
  // 绑定值本身指向另一个形参时继续沿链解析
  if (!bound.args.length && bound.dims === 0 && !bound.wildcard && !bound.name.includes(".") && bindings.has(bound.name)) {
    return resolveTypeBinding(bound.name, bindings, new Set(seen).add(name));
  }
  return bound;
}

export interface TypeSubstitution {
  /** 替换后的类型文本;无可替换形参时与原文本逐字相同 */
  text: string;
  /** 被引用但无法实例化的形参名(继承时未给实参) */
  unbound: string[];
}

class TypeParser {
  private pos = 0;
  constructor(private readonly text: string) {}

  parseType(): TypeRef {
    let t = this.parseBase();
    while (this.peek() === "[") {
      this.expect("[");
      this.expect("]");
      t = { ...t, dims: t.dims + 1 };
    }
    return t;
  }

  private parseBase(): TypeRef {
    this.skipSpaces();
    // 类型注解(如 List<@NotNull @Valid Foo>)不参与类型身份,跳过
    while (this.peek() === "@") {
      this.pos++;
      const ident = /^\w+(?:\.\w+)*/.exec(this.text.slice(this.pos));
      if (ident) {
        this.pos += ident[0].length;
      }
      this.skipSpaces();
      if (this.peek() === "(") {
        // 注解实参按括号配平整体跳过(字符串字面量内的括号不计)
        let depth = 0;
        let inStr = "";
        while (this.pos < this.text.length) {
          const c = this.text[this.pos++];
          if (inStr) {
            if (c === inStr && this.text[this.pos - 2] !== "\\") {
              inStr = "";
            }
          } else if (c === '"' || c === "'") {
            inStr = c;
          } else if (c === "(") {
            depth++;
          } else if (c === ")" && --depth === 0) {
            break;
          }
        }
      }
      this.skipSpaces();
    }
    if (this.peek() === "?") {
      this.pos++;
      this.skipSpaces();
      if (this.matchWord("extends")) {
        const inner = this.parseType();
        return { ...inner, wildcard: "extends" };
      }
      if (this.matchWord("super")) {
        const inner = this.parseType();
        return { ...inner, wildcard: "super" };
      }
      return { name: "Object", args: [], dims: 0, wildcard: "?" };
    }
    const nameMatch = /^\w+(?:\.\w+)*/.exec(this.text.slice(this.pos));
    if (!nameMatch) {
      return { name: this.text.trim() || "Object", args: [], dims: 0 };
    }
    this.pos += nameMatch[0].length;
    let args: TypeRef[] = [];
    this.skipSpaces();
    if (this.peek() === "<") {
      this.pos++;
      args = this.parseArgs();
      this.expect(">");
    }
    return { name: nameMatch[0], args, dims: 0 };
  }

  private parseArgs(): TypeRef[] {
    const args: TypeRef[] = [];
    for (;;) {
      args.push(this.parseType());
      this.skipSpaces();
      if (this.peek() === ",") {
        this.pos++;
        continue;
      }
      break;
    }
    return args;
  }

  private peek(): string {
    return this.text[this.pos] ?? "";
  }

  private skipSpaces(): void {
    while (this.text[this.pos] === " ") {
      this.pos++;
    }
  }

  private expect(ch: string): void {
    if (this.text[this.pos] === ch) {
      this.pos++;
    }
  }

  private matchWord(word: string): boolean {
    if (this.text.startsWith(word, this.pos)) {
      this.pos += word.length;
      this.skipSpaces();
      return true;
    }
    return false;
  }
}
