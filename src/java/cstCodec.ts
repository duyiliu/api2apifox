/**
 * java-parser CST 的可序列化编解码(Issue #47)。
 * chevrotain 的 CST token 内部携带 tokenType(词法规则对象)与正则引用,直接
 * JSON.stringify 会因共享引用爆炸;下游分析只消费 name/children/location/
 * leadingComments 与 token 的 image+offset+line,这里把 CST 精简成纯 JSON 结构,
 * 磁盘缓存往返时分析结果与原始解析完全一致(见 src/test/cstCodec.test.ts)。
 */
import { CstNode, isToken } from "./cst";

export interface SlimToken {
  image: string;
  startOffset: number;
  endOffset: number;
  startLine?: number;
  endLine?: number;
}

export interface SlimLocation {
  startOffset: number;
  endOffset: number;
  startLine?: number;
  endLine?: number;
}

export interface SlimCstNode {
  name: string;
  location?: SlimLocation;
  leadingComments?: SlimToken[];
  children?: Record<string, (SlimCstNode | SlimToken)[]>;
}

function slimTokenOf(t: { image: string; startOffset: number; endOffset: number; startLine?: number; endLine?: number }): SlimToken {
  const out: SlimToken = { image: t.image, startOffset: t.startOffset, endOffset: t.endOffset };
  if (t.startLine !== undefined) {
    out.startLine = t.startLine;
  }
  if (t.endLine !== undefined) {
    out.endLine = t.endLine;
  }
  return out;
}

function slimElementOf(el: unknown): SlimCstNode | SlimToken {
  if (isToken(el as never)) {
    return slimTokenOf(el as never);
  }
  return slimNodeOf(el as CstNode);
}

function slimNodeOf(node: CstNode): SlimCstNode {
  const out: SlimCstNode = { name: node.name };
  if (node.location) {
    const loc: SlimLocation = { startOffset: node.location.startOffset, endOffset: node.location.endOffset };
    if (node.location.startLine !== undefined) {
      loc.startLine = node.location.startLine;
    }
    if (node.location.endLine !== undefined) {
      loc.endLine = node.location.endLine;
    }
    out.location = loc;
  }
  if (node.leadingComments?.length) {
    out.leadingComments = node.leadingComments.map((c) => slimTokenOf(c));
  }
  if (node.children) {
    const children: Record<string, (SlimCstNode | SlimToken)[]> = {};
    for (const [key, elements] of Object.entries(node.children)) {
      children[key] = elements.map((el) => slimElementOf(el));
    }
    out.children = children;
  }
  return out;
}

/** 递归版会在深链式调用(超深嵌套)源文件上爆栈;显式栈迭代先收集再自底向上组装 */
export function slimCst(root: CstNode): SlimCstNode {
  // 第一遍:DFS 收集全部节点(先序)与父链顺序
  const order: CstNode[] = [];
  const stack: CstNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    order.push(node);
    const children = node.children;
    if (children) {
      for (const key of Object.keys(children)) {
        const elements = children[key];
        for (let i = elements.length - 1; i >= 0; i--) {
          const el = elements[i] as CstNode;
          if (!isToken(el as never) && typeof el === "object" && el !== null && "children" in (el as object)) {
            stack.push(el);
          }
        }
      }
    }
  }
  // 第二遍:自底向上(子先于父)组装 slim 节点
  const slimOf = new Map<CstNode, SlimCstNode>();
  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i];
    const out: SlimCstNode = { name: node.name };
    if (node.location) {
      const loc: SlimLocation = { startOffset: node.location.startOffset, endOffset: node.location.endOffset };
      if (node.location.startLine !== undefined) {
        loc.startLine = node.location.startLine;
      }
      if (node.location.endLine !== undefined) {
        loc.endLine = node.location.endLine;
      }
      out.location = loc;
    }
    if (node.leadingComments?.length) {
      out.leadingComments = node.leadingComments.map((c) => slimTokenOf(c));
    }
    if (node.children) {
      const children: Record<string, (SlimCstNode | SlimToken)[]> = {};
      for (const [key, elements] of Object.entries(node.children)) {
        children[key] = elements.map((el) =>
          typeof el === "object" && el !== null && "children" in (el as object) && !isToken(el as never)
            ? slimOf.get(el as CstNode)!
            : slimElementOf(el)
        );
      }
      out.children = children;
    }
    slimOf.set(node, out);
  }
  return slimOf.get(root)!;
}

/** 缓存读回的 slim CST 直接当 CST 用:下游只消费被保留的字段,结构在写时已定型 */
export function slimToCst(slim: SlimCstNode): CstNode {
  return slim as unknown as CstNode;
}

/** 读缓存时的最小形状校验;防手工破坏/格式演进后误用(shape 不合格直接弃置重算) */
export function isSlimCstShape(value: unknown): value is SlimCstNode {
  if (!value || typeof value !== "object") {
    return false;
  }
  const node = value as { name?: unknown; children?: unknown };
  if (typeof node.name !== "string" || !node.name) {
    return false;
  }
  if (node.children !== undefined && (typeof node.children !== "object" || node.children === null)) {
    return false;
  }
  return true;
}
