// Expressions for the Graphics tab: a property can work out its value from a short program, as in After Effects
// (wiggle(2, 30), loopOut(), time * 90, thisComp.layer("Ball").transform.position + [0, 100]). The language is a small
// part of JavaScript run by its own interpreter, not by the page's JavaScript: it can only reach the composition's
// values and the functions listed here, and it stops after a fixed number of steps, so a project file cannot do
// anything else on the computer and a loop cannot hang the app.
//
// Supported: numbers, strings, arrays, var/let/const, = += -= *= /=, ++ --, + - * / % (arrays add and subtract
// element by element and scale by numbers), comparisons, && || ! ?:, if/else, for, function, return, comments. The
// value is the last expression the program evaluates.
import type { Prop } from "../model";
import { keyedValue } from "./curves";
import { isSpatial, layerEnd, propValue, setExprHook, xfAt, type Comp, type EvalCtx, type Layer, type XfName } from "./model";
import { comps } from "./state";

// ------------------------------------------------------------ tokens

type TokType = "num" | "str" | "id" | "op" | "eof";
interface Tok {
  type: TokType;
  v: string;
  pos: number;
}

export class ExprError extends Error {}

const OPS = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "+=", "-=", "*=", "/=", "++", "--", "+", "-", "*", "/", "%", "<", ">", "=", "!", "?", ":", "(", ")", "[", "]", "{", "}", ",", ";", "."];

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (src.startsWith("//", i)) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (src.startsWith("/*", i)) {
      const e = src.indexOf("*/", i + 2);
      i = e < 0 ? src.length : e + 2;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(\d*\.?\d+(?:[eE][+-]?\d+)?|\d+\.)/.exec(src.slice(i))!;
      out.push({ type: "num", v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1,
        s = "";
      while (j < src.length && src[j] !== ch) {
        if (src[j] === "\\" && j + 1 < src.length) {
          const n = src[j + 1];
          s += n === "n" ? "\n" : n === "t" ? "\t" : n;
          j += 2;
        } else s += src[j++];
      }
      if (j >= src.length) throw new ExprError("unterminated string");
      out.push({ type: "str", v: s, pos: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i))!;
      out.push({ type: "id", v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExprError(`unexpected "${ch}"`);
    out.push({ type: "op", v: op, pos: i });
    i += op.length;
  }
  out.push({ type: "eof", v: "", pos: src.length });
  return out;
}

// ------------------------------------------------------------ syntax tree

type Node =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "lit"; v: boolean | null | undefined }
  | { k: "id"; name: string }
  | { k: "arr"; items: Node[] }
  | { k: "un"; op: string; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "and" | "or"; a: Node; b: Node }
  | { k: "cond"; c: Node; a: Node; b: Node }
  | { k: "mem"; o: Node; name: string }
  | { k: "idx"; o: Node; i: Node }
  | { k: "call"; f: Node; args: Node[] }
  | { k: "assign"; op: string; t: Node; v: Node }
  | { k: "upd"; op: string; t: Node; prefix: boolean }
  | { k: "fn"; params: string[]; body: Stmt[] };

type Stmt =
  | { k: "expr"; e: Node }
  | { k: "var"; decls: { name: string; v: Node | null }[] }
  | { k: "if"; c: Node; a: Stmt; b: Stmt | null }
  | { k: "block"; body: Stmt[] }
  | { k: "for"; init: Stmt | null; c: Node | null; u: Node | null; body: Stmt }
  | { k: "ret"; e: Node | null }
  | { k: "fundecl"; name: string; fn: Node }
  | { k: "empty" };

class Parser {
  private i = 0;
  constructor(private toks: Tok[]) {}
  private get t() {
    return this.toks[this.i];
  }
  private is(v: string) {
    return this.t.type === "op" && this.t.v === v;
  }
  private isWord(v: string) {
    return this.t.type === "id" && this.t.v === v;
  }
  private eat(v: string) {
    if (!this.is(v)) throw new ExprError(`expected "${v}" at ${this.t.pos}${this.t.v ? ` (found "${this.t.v}")` : ""}`);
    this.i++;
  }
  private ident(): string {
    if (this.t.type !== "id") throw new ExprError(`expected a name at ${this.t.pos}`);
    return this.toks[this.i++].v;
  }
  program(): Stmt[] {
    const out: Stmt[] = [];
    while (this.t.type !== "eof") out.push(this.stmt());
    return out;
  }
  private semi() {
    if (this.is(";")) this.i++;
  }
  private stmt(): Stmt {
    if (this.is(";")) {
      this.i++;
      return { k: "empty" };
    }
    if (this.is("{")) {
      this.i++;
      const body: Stmt[] = [];
      while (!this.is("}")) {
        if (this.t.type === "eof") throw new ExprError('expected "}"');
        body.push(this.stmt());
      }
      this.i++;
      return { k: "block", body };
    }
    if (this.isWord("var") || this.isWord("let") || this.isWord("const")) {
      const s = this.varDecl();
      this.semi();
      return s;
    }
    if (this.isWord("if")) {
      this.i++;
      this.eat("(");
      const c = this.expr();
      this.eat(")");
      const a = this.stmt();
      let b: Stmt | null = null;
      if (this.isWord("else")) {
        this.i++;
        b = this.stmt();
      }
      return { k: "if", c, a, b };
    }
    if (this.isWord("for")) {
      this.i++;
      this.eat("(");
      let init: Stmt | null = null;
      if (!this.is(";")) init = this.isWord("var") || this.isWord("let") ? this.varDecl() : { k: "expr", e: this.expr() };
      this.eat(";");
      const c = this.is(";") ? null : this.expr();
      this.eat(";");
      const u = this.is(")") ? null : this.expr();
      this.eat(")");
      return { k: "for", init, c, u, body: this.stmt() };
    }
    if (this.isWord("return")) {
      this.i++;
      const e = this.is(";") || this.is("}") || this.t.type === "eof" ? null : this.expr();
      this.semi();
      return { k: "ret", e };
    }
    if (this.isWord("function")) {
      this.i++;
      const name = this.ident();
      return { k: "fundecl", name, fn: this.fnRest() };
    }
    const e = this.expr();
    this.semi();
    return { k: "expr", e };
  }
  private varDecl(): Stmt {
    this.i++;
    const decls: { name: string; v: Node | null }[] = [];
    do {
      const name = this.ident();
      let v: Node | null = null;
      if (this.is("=")) {
        this.i++;
        v = this.assign();
      }
      decls.push({ name, v });
    } while (this.is(",") && ++this.i);
    return { k: "var", decls };
  }
  private fnRest(): Node {
    this.eat("(");
    const params: string[] = [];
    while (!this.is(")")) {
      params.push(this.ident());
      if (!this.is(")")) this.eat(",");
    }
    this.eat(")");
    const blk = this.stmt();
    if (blk.k !== "block") throw new ExprError("expected a function body");
    return { k: "fn", params, body: blk.body };
  }
  expr(): Node {
    let e = this.assign();
    // the comma operator: the last value counts
    while (this.is(",")) {
      this.i++;
      const b = this.assign();
      e = { k: "bin", op: ",", a: e, b };
    }
    return e;
  }
  private assign(): Node {
    const t = this.cond();
    if (this.t.type === "op" && ["=", "+=", "-=", "*=", "/="].includes(this.t.v)) {
      const op = this.toks[this.i++].v;
      if (t.k !== "id" && t.k !== "mem" && t.k !== "idx") throw new ExprError("cannot assign to that");
      return { k: "assign", op, t, v: this.assign() };
    }
    return t;
  }
  private cond(): Node {
    const c = this.binary(0);
    if (this.is("?")) {
      this.i++;
      const a = this.assign();
      this.eat(":");
      return { k: "cond", c, a, b: this.assign() };
    }
    return c;
  }
  private static LEVELS = [["||"], ["&&"], ["==", "!=", "===", "!=="], ["<", ">", "<=", ">="], ["+", "-"], ["*", "/", "%"]];
  private binary(level: number): Node {
    if (level >= Parser.LEVELS.length) return this.unary();
    let a = this.binary(level + 1);
    while (this.t.type === "op" && Parser.LEVELS[level].includes(this.t.v)) {
      const op = this.toks[this.i++].v;
      const b = this.binary(level + 1);
      a = op === "&&" ? { k: "and", a, b } : op === "||" ? { k: "or", a, b } : { k: "bin", op, a, b };
    }
    return a;
  }
  private unary(): Node {
    if (this.t.type === "op" && ["-", "+", "!"].includes(this.t.v)) {
      const op = this.toks[this.i++].v;
      return { k: "un", op, a: this.unary() };
    }
    if (this.is("++") || this.is("--")) {
      const op = this.toks[this.i++].v;
      return { k: "upd", op, t: this.unary(), prefix: true };
    }
    return this.postfix();
  }
  private postfix(): Node {
    let e = this.primary();
    for (;;) {
      if (this.is(".")) {
        this.i++;
        e = { k: "mem", o: e, name: this.ident() };
      } else if (this.is("[")) {
        this.i++;
        const i = this.expr();
        this.eat("]");
        e = { k: "idx", o: e, i };
      } else if (this.is("(")) {
        this.i++;
        const args: Node[] = [];
        while (!this.is(")")) {
          args.push(this.assign());
          if (!this.is(")")) this.eat(",");
        }
        this.i++;
        e = { k: "call", f: e, args };
      } else if (this.is("++") || this.is("--")) {
        e = { k: "upd", op: this.toks[this.i++].v, t: e, prefix: false };
      } else return e;
    }
  }
  private primary(): Node {
    const t = this.t;
    if (t.type === "num") {
      this.i++;
      return { k: "num", v: parseFloat(t.v) };
    }
    if (t.type === "str") {
      this.i++;
      return { k: "str", v: t.v };
    }
    if (t.type === "id") {
      this.i++;
      if (t.v === "true" || t.v === "false") return { k: "lit", v: t.v === "true" };
      if (t.v === "null") return { k: "lit", v: null };
      if (t.v === "undefined") return { k: "lit", v: undefined };
      if (t.v === "function") return this.fnRest();
      return { k: "id", name: t.v };
    }
    if (this.is("(")) {
      this.i++;
      const e = this.expr();
      this.eat(")");
      return e;
    }
    if (this.is("[")) {
      this.i++;
      const items: Node[] = [];
      while (!this.is("]")) {
        items.push(this.assign());
        if (!this.is("]")) this.eat(",");
      }
      this.i++;
      return { k: "arr", items };
    }
    throw new ExprError(t.type === "eof" ? "unexpected end" : `unexpected "${t.v}" at ${t.pos}`);
  }
}

const parsed = new Map<string, Stmt[] | ExprError>();
/** The program of an expression (kept, so a frame does not parse it again). */
export function parse(src: string): Stmt[] {
  let p = parsed.get(src);
  if (!p) {
    try {
      p = new Parser(tokenize(src)).program();
    } catch (e) {
      p = e instanceof ExprError ? e : new ExprError(String(e));
    }
    if (parsed.size > 500) parsed.clear();
    parsed.set(src, p);
  }
  if (p instanceof ExprError) throw p;
  return p;
}

// ------------------------------------------------------------ values

/** A function the expressions may call: only these (no JavaScript function is reachable). */
class Fn {
  constructor(
    readonly name: string,
    readonly call: (args: Val[]) => Val,
  ) {}
}
/** A property seen from an expression: its value now, and its keys and values at other times. */
class PropRef {
  constructor(
    readonly name: string,
    readonly at: (compTime: number) => number[],
    readonly now: number,
    readonly prop?: Prop,
    readonly layer?: Layer,
  ) {}
}
/** An object with fixed members (a layer, the composition, Math): nothing else can be reached from it. */
type Obj = { __obj: true; get: (name: string) => Val | undefined };
type Val = number | string | boolean | null | undefined | Val[] | Fn | PropRef | Obj | UserFn;
interface UserFn {
  __user: true;
  params: string[];
  body: Stmt[];
  scope: Scope;
}

const obj = (members: Record<string, () => Val>): Obj => ({
  __obj: true,
  get: (n) => (Object.prototype.hasOwnProperty.call(members, n) ? members[n]() : undefined),
});
const isObj = (v: Val): v is Obj => !!v && typeof v === "object" && !Array.isArray(v) && "__obj" in v;
const isUser = (v: Val): v is UserFn => !!v && typeof v === "object" && !Array.isArray(v) && "__user" in v;

const unwrap = (v: number[]): Val => (v.length === 1 ? v[0] : v.slice());
/** A property becomes its value when used in arithmetic or as the result. */
function val(v: Val): Val {
  return v instanceof PropRef ? unwrap(v.at(v.now)) : v;
}
function num(v: Val, what = "a number"): number {
  v = val(v);
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (Array.isArray(v) && v.length === 1) return num(v[0], what);
  throw new ExprError(`${what} was expected`);
}
function vec(v: Val): number[] {
  v = val(v);
  if (Array.isArray(v)) return v.map((x) => num(x));
  return [num(v)];
}

function arith(op: string, a: Val, b: Val): Val {
  a = val(a);
  b = val(b);
  if (op === "+" && (typeof a === "string" || typeof b === "string")) return String(Array.isArray(a) ? a.join(",") : a) + String(Array.isArray(b) ? b.join(",") : b);
  if (Array.isArray(a) || Array.isArray(b)) {
    const A = Array.isArray(a) ? a.map((x) => num(x)) : null,
      B = Array.isArray(b) ? b.map((x) => num(x)) : null;
    if (op === "+" || op === "-") {
      // vectors add element by element; a number is added to each element
      const n = Math.max(A?.length ?? 0, B?.length ?? 0);
      return Array.from({ length: n }, (_, i) => {
        const x = A ? (A[i] ?? 0) : num(a),
          y = B ? (B[i] ?? 0) : num(b);
        return op === "+" ? x + y : x - y;
      });
    }
    if (A && B) return A.map((x, i) => (op === "*" ? x * (B[i] ?? 1) : op === "/" ? x / (B[i] ?? 1) : x % (B[i] ?? 1)));
    const s = num(A ? b : a);
    const V = (A ?? B)!;
    return V.map((x) => (op === "*" ? x * s : op === "/" ? (A ? x / s : s / x) : A ? x % s : s % x));
  }
  const x = num(a),
    y = num(b);
  switch (op) {
    case "+":
      return x + y;
    case "-":
      return x - y;
    case "*":
      return x * y;
    case "/":
      return x / y;
    case "%":
      return x % y;
  }
  throw new ExprError(op);
}

function compare(op: string, a: Val, b: Val): boolean {
  a = val(a);
  b = val(b);
  if (op === "==" || op === "===" || op === "!=" || op === "!==") {
    const eq = Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b;
    return op.startsWith("!") ? !eq : eq;
  }
  const x = typeof a === "string" ? a : num(a),
    y = typeof b === "string" ? b : num(b);
  return op === "<" ? x < y : op === ">" ? x > y : op === "<=" ? x <= y : x >= y;
}

const truthy = (v: Val) => {
  v = val(v);
  return Array.isArray(v) ? true : !!v;
};

// ------------------------------------------------------------ running

class Scope {
  private vars = new Map<string, Val>();
  constructor(
    private parent: Scope | null,
    private globals: (name: string) => Val | undefined,
  ) {}
  has(name: string): boolean {
    return this.vars.has(name) || (this.parent?.has(name) ?? false);
  }
  get(name: string): Val {
    if (this.vars.has(name)) return this.vars.get(name);
    if (this.parent) return this.parent.get(name);
    const g = this.globals(name);
    if (g === undefined) throw new ExprError(`"${name}" is not defined`);
    return g;
  }
  /** An assignment changes the variable where it was declared; an undeclared name becomes a variable here. */
  set(name: string, v: Val) {
    if (!this.vars.has(name) && this.parent?.has(name)) this.parent.set(name, v);
    else this.vars.set(name, v);
  }
  declare(name: string, v: Val) {
    this.vars.set(name, v);
  }
  child() {
    return new Scope(this, this.globals);
  }
}

const STEP_LIMIT = 200_000;
class Returned {
  constructor(readonly v: Val) {}
}

class Runner {
  steps = 0;
  last: Val = undefined;
  tick() {
    if (++this.steps > STEP_LIMIT) throw new ExprError("the expression runs too long");
  }
  block(body: Stmt[], s: Scope) {
    // functions declared anywhere in a block can be called before them
    for (const st of body) if (st.k === "fundecl") s.declare(st.name, { __user: true, params: (st.fn as { params: string[] }).params, body: (st.fn as { body: Stmt[] }).body, scope: s });
    for (const st of body) this.stmt(st, s);
  }
  stmt(st: Stmt, s: Scope) {
    this.tick();
    switch (st.k) {
      case "expr":
        this.last = this.ev(st.e, s);
        return;
      case "var":
        for (const d of st.decls) s.declare(d.name, d.v ? this.ev(d.v, s) : undefined);
        return;
      case "if":
        if (truthy(this.ev(st.c, s))) this.stmt(st.a, s);
        else if (st.b) this.stmt(st.b, s);
        return;
      case "block":
        return this.block(st.body, s.child());
      case "for": {
        const fs = s.child();
        if (st.init) this.stmt(st.init, fs);
        while (!st.c || truthy(this.ev(st.c, fs))) {
          this.tick();
          this.stmt(st.body, fs);
          if (st.u) this.ev(st.u, fs);
        }
        return;
      }
      case "ret":
        throw new Returned(st.e ? this.ev(st.e, s) : undefined);
      case "fundecl":
      case "empty":
        return;
    }
  }
  callUser(f: UserFn, args: Val[]): Val {
    const s = f.scope.child();
    f.params.forEach((p, i) => s.declare(p, args[i]));
    try {
      this.block(f.body, s);
    } catch (e) {
      if (e instanceof Returned) return e.v;
      throw e;
    }
    return undefined;
  }
  ev(n: Node, s: Scope): Val {
    this.tick();
    switch (n.k) {
      case "num":
      case "str":
      case "lit":
        return n.v;
      case "id":
        return s.get(n.name);
      case "arr":
        return n.items.map((x) => val(this.ev(x, s)));
      case "un": {
        const a = this.ev(n.a, s);
        if (n.op === "!") return !truthy(a);
        const v = val(a);
        if (Array.isArray(v)) return v.map((x) => (n.op === "-" ? -num(x) : num(x)));
        return n.op === "-" ? -num(v) : num(v);
      }
      case "bin":
        if (n.op === ",") {
          this.ev(n.a, s);
          return this.ev(n.b, s);
        }
        if (["==", "!=", "===", "!==", "<", ">", "<=", ">="].includes(n.op)) return compare(n.op, this.ev(n.a, s), this.ev(n.b, s));
        return arith(n.op, this.ev(n.a, s), this.ev(n.b, s));
      case "and": {
        const a = this.ev(n.a, s);
        return truthy(a) ? this.ev(n.b, s) : a;
      }
      case "or": {
        const a = this.ev(n.a, s);
        return truthy(a) ? a : this.ev(n.b, s);
      }
      case "cond":
        return truthy(this.ev(n.c, s)) ? this.ev(n.a, s) : this.ev(n.b, s);
      case "mem":
        return member(this.ev(n.o, s), n.name);
      case "idx": {
        const o = this.ev(n.o, s);
        const i = val(this.ev(n.i, s));
        if (typeof i === "string") return member(o, i);
        return index(o, num(i));
      }
      case "call": {
        const f = this.ev(n.f, s);
        const args = n.args.map((a) => this.ev(a, s));
        if (f instanceof Fn) return f.call(args);
        if (isUser(f)) return this.callUser(f, args);
        // effect("Blur") returns a group: calling it with a name or a number picks a parameter
        if (isObj(f)) {
          const c = f.get("__call");
          if (c instanceof Fn) return c.call(args);
        }
        throw new ExprError("that is not a function");
      }
      case "assign": {
        let v = this.ev(n.v, s);
        if (n.op !== "=") v = arith(n.op[0], this.read(n.t, s), v);
        this.write(n.t, val(v), s);
        return v;
      }
      case "upd": {
        const old = num(this.read(n.t, s));
        const nv = n.op === "++" ? old + 1 : old - 1;
        this.write(n.t, nv, s);
        return n.prefix ? nv : old;
      }
      case "fn":
        return { __user: true, params: n.params, body: n.body, scope: s };
    }
  }
  private read(t: Node, s: Scope): Val {
    return this.ev(t, s);
  }
  private write(t: Node, v: Val, s: Scope) {
    if (t.k === "id") return s.set(t.name, v);
    if (t.k === "idx") {
      // only arrays the expression made itself can be changed
      const o = this.ev(t.o, s);
      const i = num(this.ev(t.i, s));
      if (Array.isArray(o) && i >= 0 && i < 10000) {
        o[Math.floor(i)] = v;
        return;
      }
    }
    throw new ExprError("cannot assign to that");
  }
}

function member(o: Val, name: string): Val {
  if (o instanceof PropRef) {
    switch (name) {
      case "value":
        return unwrap(o.at(o.now));
      case "name":
        return o.name;
      case "valueAtTime":
        return new Fn(name, (a) => unwrap(o.at(num(a[0]))));
      case "velocity":
        return velocityOf(o, o.now);
      case "speed":
        return Math.hypot(...vec(velocityOf(o, o.now)));
      case "velocityAtTime":
        return new Fn(name, (a) => velocityOf(o, num(a[0])));
      case "speedAtTime":
        return new Fn(name, (a) => Math.hypot(...vec(velocityOf(o, num(a[0])))));
      case "numKeys":
        return o.prop?.anim ? o.prop.keys.length : 0;
      case "key":
        return new Fn(name, (a) => keyObj(o, num(a[0])));
      case "nearestKey":
        return new Fn(name, (a) => {
          const p = o.prop;
          if (!p?.anim || !p.keys.length || !o.layer) throw new ExprError("the property has no keys");
          const local = num(a[0]) - o.layer.start;
          let best = 0;
          p.keys.forEach((k, i) => Math.abs(k.t - local) < Math.abs(p.keys[best].t - local) && (best = i));
          return keyObj(o, best + 1);
        });
    }
    // position[0], position.length and the like
    return member(unwrap(o.at(o.now)), name);
  }
  if (isObj(o)) {
    const v = o.get(name);
    if (v === undefined) throw new ExprError(`no "${name}" here`);
    return v;
  }
  if ((Array.isArray(o) || typeof o === "string") && name === "length") return o.length;
  throw new ExprError(`no "${name}" here`);
}

function index(o: Val, i: number): Val {
  o = val(o);
  if (Array.isArray(o) || typeof o === "string") {
    const v = o[Math.floor(i)];
    if (v === undefined) throw new ExprError(`index ${i} is out of range`);
    return v;
  }
  if (typeof o === "number" && i === 0) return o;
  throw new ExprError("that cannot be indexed");
}

function velocityOf(o: PropRef, t: number): Val {
  const d = 1 / 240;
  const a = o.at(t - d / 2),
    b = o.at(t + d / 2);
  return unwrap(b.map((x, i) => (x - (a[i] ?? 0)) / d));
}

function keyObj(o: PropRef, n: number): Obj {
  const p = o.prop;
  const k = p?.anim ? p.keys[Math.round(n) - 1] : undefined;
  if (!k || !o.layer) throw new ExprError(`there is no key ${n}`);
  const start = o.layer.start;
  return obj({ time: () => k.t + start, value: () => unwrap(k.v), index: () => Math.round(n) });
}

// ------------------------------------------------------------ noise and random

function hash(n: number): number {
  let x = Math.imul((n | 0) ^ 0x9e3779b9, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}
const strHash = (s: string) => {
  let x = 2166136261;
  for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619);
  return x >>> 0;
};

/** Smooth noise in −1..1, a new random slope at every whole number (gradient noise). */
export function noise1(x: number, seed = 0): number {
  const i = Math.floor(x),
    f = x - i;
  const g0 = hash(i * 7919 + seed * 104729) * 2 - 1,
    g1 = hash((i + 1) * 7919 + seed * 104729) * 2 - 1;
  const u = f * f * f * (f * (f * 6 - 15) + 10);
  return 2 * ((1 - u) * g0 * f + u * g1 * (f - 1));
}

/** After Effects' wiggle: the value plus smooth random motion, `freq` times a second, up to about `amp`. */
export function wiggle(base: number[], seed: number, t: number, freq: number, amp: number, octaves = 1, ampMult = 0.5): number[] {
  return base.map((v, d) => {
    let sum = 0,
      a = 1,
      f = freq,
      norm = 0;
    for (let o = 0; o < Math.max(1, Math.min(10, Math.floor(octaves))); o++) {
      // off the whole numbers, where gradient noise is always 0 (a wiggle would rest there on whole beats)
      sum += a * noise1(t * f + o * 31.7 + 0.371 + d * 0.293, seed + d * 101 + o * 7);
      norm += a;
      a *= ampMult;
      f *= 2;
    }
    return v + (sum / Math.max(1e-9, norm)) * amp * 1.4;
  });
}

// ------------------------------------------------------------ interpolation helpers

function cubic(x1: number, y1: number, x2: number, y2: number, x: number) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let lo = 0,
    hi = 1;
  const bx = (u: number) => 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u;
  for (let i = 0; i < 30; i++) {
    const m = (lo + hi) / 2;
    if (bx(m) < x) lo = m;
    else hi = m;
  }
  const u = (lo + hi) / 2;
  return 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;
}

/** linear(t, tMin, tMax, a, b) and linear(t, a, b) (t from 0 to 1), and the eased ones, as in After Effects. */
function interp(curve: (x: number) => number): (args: Val[]) => Val {
  return (args) => {
    let t: number, t0: number, t1: number, a: Val, b: Val;
    if (args.length >= 5) [t, t0, t1, a, b] = [num(args[0]), num(args[1]), num(args[2]), val(args[3]), val(args[4])];
    else [t, t0, t1, a, b] = [num(args[0]), 0, 1, val(args[1]), val(args[2])];
    const x = t1 === t0 ? (t >= t1 ? 1 : 0) : Math.max(0, Math.min(1, (t - t0) / (t1 - t0)));
    const f = curve(x);
    return arith("+", a, arith("*", arith("-", b, a), f));
  };
}

// ------------------------------------------------------------ the environment

let depth = 0;
const errors = new WeakMap<Prop, string>();
/** The error of a property's expression the last time it ran (undefined: it worked). */
export const exprError = (p: Prop) => errors.get(p);

/** A property of any layer, as the expressions see it. */
function xfRef(c: Comp, l: Layer, name: XfName, now: number): PropRef {
  const nat = naturalSize(c, l);
  return new PropRef(
    name,
    (ct) => {
      const x = xfAt(l, ct, nat, c);
      const one = { rotation: x.rotation, opacity: x.opacity * 100, rotX: x.rotX, rotY: x.rotY } as Record<string, number>;
      return name in one ? [one[name]] : (x[name as "anchor" | "position" | "scale" | "orientation" | "poi"] as number[]);
    },
    now,
    l.props[name],
    l,
  );
}

/** natural sizes come from render.ts, which imports this file's hook: passed in to avoid a loop */
let naturalSize: (c: Comp, l: Layer) => [number, number] = (c) => [c.width, c.height];
export const setNaturalSize = (f: typeof naturalSize) => (naturalSize = f);

function propRef(c: Comp, l: Layer, name: string, path: string, p: Prop | undefined, def: number[], now: number): PropRef {
  return new PropRef(name, (ct) => propValue(p, ct - l.start, def, c, l, path), now, p, l);
}

function layerObj(c: Comp, l: Layer, now: number): Obj {
  const xf = (n: XfName) => () => xfRef(c, l, n, now);
  const transform = obj({
    position: xf("position"),
    scale: xf("scale"),
    rotation: xf("rotation"),
    zRotation: xf("rotation"),
    xRotation: xf("rotX"),
    yRotation: xf("rotY"),
    orientation: xf("orientation"),
    pointOfInterest: xf("poi"),
    opacity: xf("opacity"),
    anchorPoint: xf("anchor"),
  });
  return obj({
    name: () => l.name,
    index: () => c.layers.indexOf(l) + 1,
    inPoint: () => l.start,
    outPoint: () => layerEnd(l),
    startTime: () => l.start - (l.in || 0) / (l.speed || 1),
    width: () => naturalSize(c, l)[0],
    height: () => naturalSize(c, l)[1],
    transform: () => transform,
    position: xf("position"),
    scale: xf("scale"),
    rotation: xf("rotation"),
    opacity: xf("opacity"),
    anchorPoint: xf("anchor"),
    hasParent: () => !!l.parent,
    parent: () => {
      const p = c.layers.find((q) => q.id === l.parent);
      if (!p) throw new ExprError("the layer has no parent");
      return layerObj(c, p, now);
    },
    timeRemap: () => {
      if (!l.remap) throw new ExprError("time remapping is off");
      return propRef(c, l, "Time Remap", "remap", l.remap, [l.in], now);
    },
    effect: () =>
      new Fn("effect", (a) => {
        const key = val(a[0]);
        const e = typeof key === "number" ? l.fx[Math.round(key) - 1] : l.fx.find((x) => x.type === key || x.id === key || (x as { name?: string }).name === key);
        if (!e) throw new ExprError(`no effect "${String(key)}"`);
        const param = (pk: Val) => {
          const names = Object.keys(e.params);
          const k = typeof pk === "number" ? names[Math.round(pk) - 1] : names.find((n) => n.toLowerCase() === String(pk).toLowerCase());
          if (!k) throw new ExprError(`no parameter "${String(pk)}"`);
          return propRef(c, l, k, `fx:${e.id}:${k}`, e.params[k], e.params[k].v, now);
        };
        return obj({ __call: () => new Fn("param", (b) => param(val(b[0]))), param: () => new Fn("param", (b) => param(val(b[0]))) });
      }),
    mask: () =>
      new Fn("mask", (a) => {
        const key = val(a[0]);
        const m = typeof key === "number" ? l.masks?.[Math.round(key) - 1] : l.masks?.find((x) => x.name === key);
        if (!m) throw new ExprError(`no mask "${String(key)}"`);
        const r = (n: "feather" | "opacity" | "expansion") => () => propRef(c, l, n, `mask:${m.id}:${n}`, m[n], m[n].v, now);
        return obj({ maskFeather: r("feather"), maskOpacity: r("opacity"), maskExpansion: r("expansion") });
      }),
    toComp: () =>
      new Fn("toComp", (a) => {
        // a point in the layer's own pixels -> composition pixels (through its parents)
        const [x, y] = vec(a[0]);
        const m = worldAt(c, l, now);
        return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
      }),
    fromComp: () =>
      new Fn("fromComp", (a) => {
        const [x, y] = vec(a[0]);
        const m = worldAt(c, l, now);
        const det = m.a * m.d - m.b * m.c || 1e-12;
        const dx = x - m.e,
          dy = y - m.f;
        return [(m.d * dx - m.c * dy) / det, (-m.b * dx + m.a * dy) / det];
      }),
  });
}

let worldOf: (c: Comp, l: Layer, t: number) => { a: number; b: number; c: number; d: number; e: number; f: number } = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
export const setWorldOf = (f: typeof worldOf) => (worldOf = f);
const worldAt = (c: Comp, l: Layer, t: number) => worldOf(c, l, t);

function compObj(c: Comp, now: number): Obj {
  return obj({
    name: () => c.name,
    width: () => c.width,
    height: () => c.height,
    duration: () => c.dur,
    frameDuration: () => 1 / c.fps,
    numLayers: () => c.layers.length,
    layer: () =>
      new Fn("layer", (a) => {
        const key = val(a[0]);
        const l = typeof key === "number" ? c.layers[Math.round(key) - 1] : c.layers.find((q) => q.name === key);
        if (!l) throw new ExprError(`no layer "${String(key)}"`);
        return layerObj(c, l, now);
      }),
  });
}

const MATH = obj({
  ...Object.fromEntries(
    (["abs", "acos", "asin", "atan", "atan2", "ceil", "cos", "exp", "floor", "log", "max", "min", "pow", "round", "sin", "sqrt", "tan", "sign", "trunc", "hypot", "log10", "log2", "cbrt", "sinh", "cosh", "tanh"] as const).map((n) => [
      n,
      () => new Fn(n, (a) => (Math[n] as (...x: number[]) => number)(...a.map((x) => num(x)))),
    ]),
  ),
  PI: () => Math.PI,
  E: () => Math.E,
  SQRT2: () => Math.SQRT2,
  LN2: () => Math.LN2,
  LN10: () => Math.LN10,
});

/** Runs a property's expression at layer seconds `local`; `keyed` is its value from the keys. */
export function runExpr(p: Prop, local: number, keyed: number[], ctx: EvalCtx): number[] {
  const { c, l, path } = ctx;
  if (depth > 6) return keyed;
  depth++;
  try {
    const prog = parse(p.expr ?? "value");
    let time = local + l.start;
    let value: Val = unwrap(keyed);
    const spatial = isSpatial(path);
    const self = new PropRef(path, (ct) => keyedValue(p, ct - l.start, spatial), time, p, l);
    // random numbers: the same at the same frame, different for each layer and property (seedRandom changes them)
    let seed = strHash(l.id + path);
    let timeless = false;
    let calls = 0;
    const rnd = () => hash(seed + (timeless ? 0 : Math.round(time * c.fps) * 7727) + calls++ * 131);
    const random = (a: Val[]): Val => {
      if (!a.length) return rnd();
      const lo = a.length > 1 ? val(a[0]) : 0,
        hi = val(a.length > 1 ? a[1] : a[0]);
      if (Array.isArray(hi) || Array.isArray(lo)) {
        const H = vec(hi),
          L = Array.isArray(lo) ? vec(lo) : H.map(() => num(lo));
        return H.map((h, i) => L[i] + rnd() * (h - L[i]));
      }
      return num(lo) + rnd() * (num(hi) - num(lo));
    };
    /** loopOut/loopIn (the last or first `n` segments, all when 0) and their Duration forms (that many seconds). */
    const loop = (out: boolean, byDur: boolean) => (a: Val[]): Val => {
      const type = String(a.length ? val(a[0]) : "cycle");
      const n = a.length > 1 ? num(a[1]) : 0;
      const ks = p.anim ? p.keys : [];
      if (ks.length < 2) return value;
      const local = time - l.start;
      const last = ks.length - 1;
      let t0: number, t1: number;
      if (byDur && n > 0) {
        t0 = out ? ks[last].t - n : ks[0].t;
        t1 = out ? ks[last].t : ks[0].t + n;
      } else {
        const m = Math.round(n);
        t0 = ks[out ? (m > 0 ? Math.max(0, last - m) : 0) : 0].t;
        t1 = ks[out ? last : m > 0 ? Math.min(last, m) : last].t;
      }
      const span = t1 - t0;
      if (span <= 0 || (out ? local <= t1 : local >= t0)) return value;
      const at = (lt: number) => keyedValue(p, lt, spatial);
      const d = out ? local - t1 : t0 - local;
      const cycles = Math.floor(d / span);
      let lt: number;
      switch (type) {
        case "pingpong": {
          const ph = d % (2 * span);
          const back = ph < span;
          lt = out ? (back ? t1 - ph : t0 + (ph - span)) : back ? t0 + ph : t1 - (ph - span);
          return unwrap(at(lt));
        }
        case "offset": {
          const v0 = at(t0);
          const delta = at(t1).map((x, i) => x - (v0[i] ?? 0));
          const ph = d % span;
          lt = out ? t0 + ph : t1 - ph;
          const k = cycles + 1;
          return unwrap(at(lt).map((x, i) => x + (out ? 1 : -1) * delta[i] * k));
        }
        case "continue": {
          const edge = out ? t1 : t0;
          const dt = 1 / 240;
          const v0 = at(edge),
            vel = out ? at(edge).map((x, i) => (x - at(edge - dt)[i]) / dt) : at(edge + dt).map((x, i) => (x - v0[i]) / dt);
          return unwrap(v0.map((x, i) => x + vel[i] * (out ? d : -d)));
        }
        default: {
          const ph = d % span;
          lt = out ? t0 + ph : t1 - ph;
          return unwrap(at(lt));
        }
      }
    };
    const ease = (a: number, b: number, cc: number, dd: number) => interp((x) => cubic(a, b, cc, dd, x));
    const thisLayer = layerObj(c, l, time);
    const thisComp = compObj(c, time);
    const globals: Record<string, () => Val> = {
      value: () => value,
      time: () => time,
      thisProperty: () => self,
      thisLayer: () => thisLayer,
      thisComp: () => thisComp,
      comp: () =>
        new Fn("comp", (a) => {
          const name = String(val(a[0]));
          const other = comps().find((q) => q.name === name);
          if (!other) throw new ExprError(`no composition "${name}"`);
          return compObj(other, time);
        }),
      Math: () => MATH,
      velocity: () => velocityOf(self, time),
      speed: () => Math.hypot(...vec(velocityOf(self, time))),
      numKeys: () => (p.anim ? p.keys.length : 0),
      key: () => new Fn("key", (a) => keyObj(self, num(a[0]))),
      valueAtTime: () => new Fn("valueAtTime", (a) => unwrap(self.at(num(a[0])))),
      wiggle: () =>
        new Fn("wiggle", (a) => {
          const at = a.length > 4 ? num(a[4]) : time;
          const base = a.length > 4 ? self.at(at) : vec(value);
          return unwrap(wiggle(base, seed % 100000, at, num(a[0]), num(a[1]), a.length > 2 ? num(a[2]) : 1, a.length > 3 ? num(a[3]) : 0.5));
        }),
      loopOut: () => new Fn("loopOut", loop(true, false)),
      loopIn: () => new Fn("loopIn", loop(false, false)),
      loopOutDuration: () => new Fn("loopOutDuration", loop(true, true)),
      loopInDuration: () => new Fn("loopInDuration", loop(false, true)),
      random: () => new Fn("random", random),
      gaussRandom: () =>
        new Fn("gaussRandom", (a) => {
          // a bell curve: mostly near the middle of the range, about 90% inside it
          const g = () => 0.5 + (Math.sqrt(-2 * Math.log(Math.max(1e-12, rnd()))) * Math.cos(2 * Math.PI * rnd())) / 6.6;
          if (!a.length) return g();
          const lo = a.length > 1 ? val(a[0]) : 0,
            hi = val(a.length > 1 ? a[1] : a[0]);
          if (Array.isArray(hi) || Array.isArray(lo)) {
            const H = vec(hi),
              L = Array.isArray(lo) ? vec(lo) : H.map(() => num(lo));
            return H.map((h, i) => L[i] + g() * (h - L[i]));
          }
          return num(lo) + g() * (num(hi) - num(lo));
        }),
      seedRandom: () =>
        new Fn("seedRandom", (a) => {
          seed = strHash(l.id + path) + Math.round(num(a[0])) * 92821;
          timeless = a.length > 1 && truthy(a[1]);
          calls = 0;
          return undefined;
        }),
      noise: () => new Fn("noise", (a) => {
        const v = vec(a[0]);
        return v.reduce((s, x, i) => s + noise1(x, 17 + i * 53), 0) / Math.sqrt(v.length);
      }),
      linear: () => new Fn("linear", interp((x) => x)),
      ease: () => new Fn("ease", ease(1 / 3, 0, 2 / 3, 1)),
      easeIn: () => new Fn("easeIn", ease(1 / 3, 0, 2 / 3, 2 / 3)),
      easeOut: () => new Fn("easeOut", ease(1 / 3, 1 / 3, 2 / 3, 1)),
      clamp: () =>
        new Fn("clamp", (a) => {
          const v = val(a[0]);
          const lo = val(a[1]),
            hi = val(a[2]);
          const one = (x: number, i: number) => Math.min(Array.isArray(hi) ? num(hi[i]) : num(hi), Math.max(Array.isArray(lo) ? num(lo[i]) : num(lo), x));
          return Array.isArray(v) ? vec(v).map(one) : one(num(v), 0);
        }),
      add: () => new Fn("add", (a) => arith("+", a[0], a[1])),
      sub: () => new Fn("sub", (a) => arith("-", a[0], a[1])),
      mul: () => new Fn("mul", (a) => arith("*", a[0], a[1])),
      div: () => new Fn("div", (a) => arith("/", a[0], a[1])),
      length: () =>
        new Fn("length", (a) => {
          const v = a.length > 1 ? vec(arith("-", a[1], a[0])) : vec(a[0]);
          return Math.hypot(...v);
        }),
      normalize: () =>
        new Fn("normalize", (a) => {
          const v = vec(a[0]);
          const len = Math.hypot(...v) || 1;
          return v.map((x) => x / len);
        }),
      dot: () => new Fn("dot", (a) => vec(a[0]).reduce((s, x, i) => s + x * (vec(a[1])[i] ?? 0), 0)),
      cross: () =>
        new Fn("cross", (a) => {
          const [x1, y1, z1 = 0] = vec(a[0]),
            [x2, y2, z2 = 0] = vec(a[1]);
          return [y1 * z2 - z1 * y2, z1 * x2 - x1 * z2, x1 * y2 - y1 * x2];
        }),
      lookAt: () =>
        new Fn("lookAt", (a) => {
          // 2D: the rotation (degrees) that points from the first point to the second
          const [x1, y1] = vec(a[0]),
            [x2, y2] = vec(a[1]);
          return (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
        }),
      degreesToRadians: () => new Fn("degreesToRadians", (a) => (num(a[0]) * Math.PI) / 180),
      radiansToDegrees: () => new Fn("radiansToDegrees", (a) => (num(a[0]) * 180) / Math.PI),
      timeToFrames: () => new Fn("timeToFrames", (a) => Math.round((a.length ? num(a[0]) : time) * (a.length > 1 ? num(a[1]) : c.fps))),
      framesToTime: () => new Fn("framesToTime", (a) => num(a[0]) / (a.length > 1 ? num(a[1]) : c.fps)),
      posterizeTime: () =>
        new Fn("posterizeTime", (a) => {
          // the rest of the expression (and the value) at a lower frame rate
          const fps = Math.max(0.0001, num(a[0]));
          time = Math.floor(time * fps + 1e-6) / fps;
          value = unwrap(keyedValue(p, time - l.start, spatial));
          return undefined;
        }),
      hslToRgb: () =>
        new Fn("hslToRgb", (a) => {
          const [hh, s, li, al = 1] = vec(a[0]);
          const k = (n: number) => (n + hh * 12) % 12;
          const f = (n: number) => li - s * Math.min(li, 1 - li) * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
          return [f(0), f(8), f(4), al];
        }),
      index: () => c.layers.indexOf(l) + 1,
      inPoint: () => l.start,
      outPoint: () => layerEnd(l),
      transform: () => thisLayer.get("transform"),
      position: () => thisLayer.get("position"),
      scale: () => thisLayer.get("scale"),
      rotation: () => thisLayer.get("rotation"),
      opacity: () => thisLayer.get("opacity"),
      anchorPoint: () => thisLayer.get("anchorPoint"),
      effect: () => thisLayer.get("effect"),
      mask: () => thisLayer.get("mask"),
      toComp: () => thisLayer.get("toComp"),
      fromComp: () => thisLayer.get("fromComp"),
      parent: () => thisLayer.get("parent"),
      hasParent: () => !!l.parent,
      width: () => thisLayer.get("width"),
      height: () => thisLayer.get("height"),
      name: () => l.name,
    };
    const scope = new Scope(null, (n) => (Object.prototype.hasOwnProperty.call(globals, n) ? globals[n]() : undefined));
    const r = new Runner();
    try {
      r.block(prog, scope.child());
    } catch (e) {
      if (!(e instanceof Returned)) throw e;
      r.last = e.v;
    }
    const out = val(r.last);
    let res: number[];
    if (typeof out === "number" || typeof out === "boolean") res = [num(out)];
    else if (Array.isArray(out)) res = out.map((x) => num(x));
    else throw new ExprError("the expression gives no number");
    if (res.some((x) => !Number.isFinite(x))) throw new ExprError("the result is not a finite number");
    // as many numbers as the property has (a single number fills all of them, as for a scale)
    const full = keyed.map((k, i) => (res.length === 1 && keyed.length > 1 ? res[0] : (res[i] ?? k)));
    errors.delete(p);
    return full.length ? full : res;
  } catch (e) {
    errors.set(p, e instanceof ExprError ? e.message : e instanceof Error ? e.message : String(e));
    return keyed;
  } finally {
    depth--;
  }
}

/** Checks an expression's syntax (for the editor): the message, or null when it parses. */
export function syntaxError(src: string): string | null {
  try {
    parse(src);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

setExprHook(runExpr);
