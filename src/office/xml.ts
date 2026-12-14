// A small XML reader for the office formats: elements by their local name (w:p → "p"), attributes by both the
// full and the local name, text kept exactly (spaces matter in w:t). Runs the same in the app and in node tests.

export interface XNode {
  /** local name, without the namespace prefix */
  n: string;
  /** attributes: by full name ("w:val") and by local name ("val") */
  a: Record<string, string>;
  c: (XNode | string)[];
  /** the name as written (p:sp), when it had a prefix; writeXml puts it back */
  q?: string;
  /** the attributes' names as written, in order (a has local aliases too) */
  k?: string[];
}

const ENT: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
export function unesc(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return ENT[e] ?? m;
  });
}
const local = (q: string) => {
  const i = q.indexOf(":");
  return i < 0 ? q : q.slice(i + 1);
};

export function parseXml(src: string): XNode {
  const root: XNode = { n: "#root", a: {}, c: [] };
  const stack: XNode[] = [root];
  let i = 0;
  const len = src.length;
  const attrRe = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  while (i < len) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      const t = src.slice(i);
      if (t) stack[stack.length - 1].c.push(unesc(t));
      break;
    }
    if (lt > i) stack[stack.length - 1].c.push(unesc(src.slice(i, lt)));
    if (src.startsWith("<!--", lt)) {
      const e = src.indexOf("-->", lt + 4);
      i = e < 0 ? len : e + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const e = src.indexOf("]]>", lt + 9);
      stack[stack.length - 1].c.push(src.slice(lt + 9, e < 0 ? len : e));
      i = e < 0 ? len : e + 3;
      continue;
    }
    if (src[lt + 1] === "?" || src[lt + 1] === "!") {
      const e = src.indexOf(">", lt);
      i = e < 0 ? len : e + 1;
      continue;
    }
    // a tag: find its end outside quoted attribute values
    let j = lt + 1, q = "";
    for (; j < len; j++) {
      const ch = src[j];
      if (q) {
        if (ch === q) q = "";
      } else if (ch === '"' || ch === "'") q = ch;
      else if (ch === ">") break;
    }
    const body = src.slice(lt + 1, j);
    i = j + 1;
    if (body[0] === "/") {
      const name = local(body.slice(1).trim());
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].n === name) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const self = body.endsWith("/");
    const inner = self ? body.slice(0, -1) : body;
    const sp = inner.search(/\s/);
    const qname = sp < 0 ? inner : inner.slice(0, sp);
    const el: XNode = { n: local(qname), a: {}, c: [] };
    if (qname !== el.n) el.q = qname;
    if (sp >= 0) {
      el.k = [];
      attrRe.lastIndex = 0;
      const rest = inner.slice(sp);
      let m: RegExpExecArray | null;
      while ((m = attrRe.exec(rest))) {
        const v = unesc(m[3] ?? m[4] ?? "");
        el.a[m[1]] = v;
        el.k!.push(m[1]);
        const l = local(m[1]);
        if (!(l in el.a)) el.a[l] = v;
      }
    }
    stack[stack.length - 1].c.push(el);
    if (!self) stack.push(el);
  }
  return (root.c.find((x) => typeof x !== "string") as XNode) ?? root;
}

export const kids = (n: XNode | undefined, name?: string): XNode[] => (n ? (n.c.filter((x) => typeof x !== "string" && (!name || x.n === name)) as XNode[]) : []);
export const kid = (n: XNode | undefined, name: string): XNode | undefined => n?.c.find((x) => typeof x !== "string" && x.n === name) as XNode | undefined;
/** the first element down a path of local names */
export function path(n: XNode | undefined, ...names: string[]): XNode | undefined {
  for (const nm of names) n = kid(n, nm);
  return n;
}
export function textOf(n: XNode | undefined): string {
  if (!n) return "";
  let s = "";
  for (const x of n.c) s += typeof x === "string" ? x : textOf(x);
  return s;
}
/** all elements below with this local name, in document order */
export function findAll(n: XNode, name: string, out: XNode[] = []): XNode[] {
  for (const x of n.c) {
    if (typeof x === "string") continue;
    if (x.n === name) out.push(x);
    findAll(x, name, out);
  }
  return out;
}
/** an OOXML on/off property: <w:b/>, <w:b w:val="0"/>, <b val="false"/> */
export function onOff(n: XNode | undefined): boolean | undefined {
  if (!n) return undefined;
  const v = n.a.val;
  return v === undefined || !(v === "0" || v === "false" || v === "off" || v === "none");
}

const escT = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escA = (s: string) => escT(s).replace(/"/g, "&quot;");
/** An element written back as it was read: the same prefixes, attributes and text. */
export function writeXml(n: XNode): string {
  const name = n.q ?? n.n;
  const keys = n.k ?? Object.keys(n.a);
  let s = `<${name}`;
  for (const k of keys) if (n.a[k] !== undefined) s += ` ${k}="${escA(n.a[k])}"`;
  if (!n.c.length) return s + "/>";
  s += ">";
  for (const x of n.c) s += typeof x === "string" ? escT(x) : writeXml(x);
  return s + `</${name}>`;
}
/** A new element, as if read: el("a:off", { x: "0", y: "0" }) */
export function el(q: string, attrs: Record<string, string | number | undefined> = {}, c: (XNode | string)[] = []): XNode {
  const n: XNode = { n: local(q), a: {}, c, k: [] };
  if (q !== n.n) n.q = q;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined) continue;
    n.a[k] = String(v);
    n.k!.push(k);
    const l = local(k);
    if (!(l in n.a)) n.a[l] = String(v);
  }
  return n;
}
/** set (or with undefined, drop) an attribute by its written name */
export function setAttr(n: XNode, k: string, v: string | number | undefined) {
  const l = local(k);
  n.k ??= Object.keys(n.a);
  if (v === undefined) {
    delete n.a[k];
    if (l !== k) delete n.a[l];
    n.k = n.k.filter((x) => x !== k);
    return;
  }
  if (!(k in n.a)) n.k.push(k);
  n.a[k] = String(v);
  if (l !== k) n.a[l] = String(v);
}
