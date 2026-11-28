// Parser and evaluator for the DynamoDB expression subset the CourtMastr API emits:
// condition / filter / key-condition expressions and update expressions.
// Unsupported syntax throws a ValidationException so a gap in the fake fails loudly instead of passing silently.
import { validationError } from './errors';

export type AttributeValue = unknown;
export type Item = Record<string, AttributeValue>;

export interface ExpressionContext {
  readonly names: Record<string, string>;
  readonly values: Record<string, AttributeValue>;
  /** Placeholders that were referenced (used to reject unused names/values like DynamoDB does). */
  readonly usedNames: Set<string>;
  readonly usedValues: Set<string>;
}

type PathSegment = string | number;
export interface PathNode {
  readonly kind: 'path';
  readonly segments: readonly PathSegment[];
}
interface ValueNode {
  readonly kind: 'value';
  readonly value: AttributeValue;
}
interface SizeNode {
  readonly kind: 'size';
  readonly path: PathNode;
}
type Operand = PathNode | ValueNode | SizeNode;

type Comparator = '=' | '<>' | '<' | '<=' | '>' | '>=';
export type ConditionNode =
  | { readonly kind: 'and' | 'or'; readonly left: ConditionNode; readonly right: ConditionNode }
  | { readonly kind: 'not'; readonly inner: ConditionNode }
  | { readonly kind: 'compare'; readonly op: Comparator; readonly left: Operand; readonly right: Operand }
  | { readonly kind: 'between'; readonly target: Operand; readonly low: Operand; readonly high: Operand }
  | { readonly kind: 'in'; readonly target: Operand; readonly options: readonly Operand[] }
  | { readonly kind: 'exists' | 'not_exists'; readonly path: PathNode }
  | { readonly kind: 'begins_with' | 'contains'; readonly path: PathNode; readonly operand: Operand };

type SetTerm =
  | Operand
  | { readonly kind: 'if_not_exists'; readonly path: PathNode; readonly fallback: Operand }
  | { readonly kind: 'list_append'; readonly left: SetTerm; readonly right: SetTerm };
interface SetAction {
  readonly path: PathNode;
  readonly left: SetTerm;
  readonly op?: '+' | '-';
  readonly right?: SetTerm;
}
export interface UpdateNode {
  readonly set: readonly SetAction[];
  readonly remove: readonly PathNode[];
  readonly add: readonly { path: PathNode; value: ValueNode }[];
  readonly delete: readonly { path: PathNode; value: ValueNode }[];
}

// ---------------------------------------------------------------- tokenizer

interface Token {
  readonly type: 'ident' | 'name' | 'value' | 'number' | 'punct' | 'eof';
  readonly text: string;
}

const PUNCT = ['<>', '<=', '>=', '=', '<', '>', '(', ')', ',', '.', '[', ']', '+', '-'];

const tokenize = (source: string): Token[] => {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const punct = PUNCT.find((p) => source.startsWith(p, i));
    if (punct) {
      tokens.push({ type: 'punct', text: punct });
      i += punct.length;
      continue;
    }
    const match = /^([#:]?)([A-Za-z0-9_]+)/.exec(source.slice(i));
    if (!match) throw validationError(`Invalid expression near "${source.slice(i, i + 12)}"`);
    const [whole, sigil] = match;
    const type = sigil === '#' ? 'name' : sigil === ':' ? 'value' : /^\d+$/.test(whole) ? 'number' : 'ident';
    tokens.push({ type, text: whole });
    i += whole.length;
  }
  tokens.push({ type: 'eof', text: '' });
  return tokens;
};

class Parser {
  private pos = 0;
  private readonly tokens: Token[];

  constructor(
    source: string,
    private readonly ctx: ExpressionContext,
  ) {
    this.tokens = tokenize(source);
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  private next(): Token {
    const token = this.peek();
    this.pos += 1;
    return token;
  }

  private isKeyword(word: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token.type === 'ident' && token.text.toUpperCase() === word;
  }

  private isPunct(text: string): boolean {
    const token = this.peek();
    return token.type === 'punct' && token.text === text;
  }

  private expectPunct(text: string): void {
    const token = this.next();
    if (token.type !== 'punct' || token.text !== text) throw validationError(`Expected "${text}" but found "${token.text}"`);
  }

  end(): void {
    if (this.peek().type !== 'eof') throw validationError(`Unexpected token "${this.peek().text}"`);
  }

  // ---- shared pieces

  private name(): string {
    const token = this.next();
    if (token.type === 'name') {
      this.ctx.usedNames.add(token.text);
      const resolved = this.ctx.names[token.text];
      if (resolved === undefined) throw validationError(`An expression attribute name used in the document path is not defined: ${token.text}`);
      return resolved;
    }
    if (token.type === 'ident') return token.text;
    throw validationError(`Expected an attribute name but found "${token.text}"`);
  }

  path(): PathNode {
    const segments: PathSegment[] = [this.name()];
    for (;;) {
      if (this.isPunct('.')) {
        this.next();
        segments.push(this.name());
      } else if (this.isPunct('[')) {
        this.next();
        const index = this.next();
        if (index.type !== 'number') throw validationError('List index must be a number');
        segments.push(Number(index.text));
        this.expectPunct(']');
      } else {
        return { kind: 'path', segments };
      }
    }
  }

  private valueRef(): ValueNode {
    const token = this.next();
    if (token.type !== 'value') throw validationError(`Expected an expression attribute value but found "${token.text}"`);
    this.ctx.usedValues.add(token.text);
    if (!(token.text in this.ctx.values)) throw validationError(`An expression attribute value used in expression is not defined: ${token.text}`);
    return { kind: 'value', value: this.ctx.values[token.text] };
  }

  private operand(): Operand {
    const token = this.peek();
    if (token.type === 'value') return this.valueRef();
    if (token.type === 'ident' && token.text === 'size' && this.peek(1).text === '(') {
      this.next();
      this.expectPunct('(');
      const path = this.path();
      this.expectPunct(')');
      return { kind: 'size', path };
    }
    return this.path();
  }

  // ---- condition grammar

  condition(): ConditionNode {
    let left = this.andExpr();
    while (this.isKeyword('OR')) {
      this.next();
      left = { kind: 'or', left, right: this.andExpr() };
    }
    return left;
  }

  private andExpr(): ConditionNode {
    let left = this.notExpr();
    while (this.isKeyword('AND')) {
      this.next();
      left = { kind: 'and', left, right: this.notExpr() };
    }
    return left;
  }

  private notExpr(): ConditionNode {
    if (this.isKeyword('NOT')) {
      this.next();
      return { kind: 'not', inner: this.notExpr() };
    }
    return this.primary();
  }

  private primary(): ConditionNode {
    if (this.isPunct('(')) {
      this.next();
      const inner = this.condition();
      this.expectPunct(')');
      return inner;
    }
    const token = this.peek();
    if (token.type === 'ident' && this.peek(1).text === '(') {
      const fn = token.text;
      if (fn === 'attribute_exists' || fn === 'attribute_not_exists') {
        this.next();
        this.expectPunct('(');
        const path = this.path();
        this.expectPunct(')');
        return { kind: fn === 'attribute_exists' ? 'exists' : 'not_exists', path };
      }
      if (fn === 'begins_with' || fn === 'contains') {
        this.next();
        this.expectPunct('(');
        const path = this.path();
        this.expectPunct(',');
        const operand = this.operand();
        this.expectPunct(')');
        return { kind: fn, path, operand };
      }
      if (fn !== 'size') throw validationError(`Unsupported function in condition: ${fn}`);
    }
    const left = this.operand();
    if (this.isKeyword('BETWEEN')) {
      this.next();
      const low = this.operand();
      if (!this.isKeyword('AND')) throw validationError('BETWEEN requires AND');
      this.next();
      return { kind: 'between', target: left, low, high: this.operand() };
    }
    if (this.isKeyword('IN')) {
      this.next();
      this.expectPunct('(');
      const options: Operand[] = [this.operand()];
      while (this.isPunct(',')) {
        this.next();
        options.push(this.operand());
      }
      this.expectPunct(')');
      return { kind: 'in', target: left, options };
    }
    const op = this.next();
    if (op.type !== 'punct' || !['=', '<>', '<', '<=', '>', '>='].includes(op.text)) {
      throw validationError(`Expected a comparator but found "${op.text}"`);
    }
    return { kind: 'compare', op: op.text as Comparator, left, right: this.operand() };
  }

  // ---- update grammar

  update(): UpdateNode {
    const node = { set: [] as SetAction[], remove: [] as PathNode[], add: [] as UpdateNode['add'][number][], delete: [] as UpdateNode['delete'][number][] };
    const seen = new Set<string>();
    while (this.peek().type !== 'eof') {
      const clause = this.next();
      const keyword = clause.type === 'ident' ? clause.text.toUpperCase() : '';
      if (!['SET', 'REMOVE', 'ADD', 'DELETE'].includes(keyword)) throw validationError(`Unexpected token in update expression: ${clause.text}`);
      if (seen.has(keyword)) throw validationError(`The "${keyword}" section can only be used once in an update expression`);
      seen.add(keyword);
      do {
        if (node.set.length + node.remove.length + node.add.length + node.delete.length > 0 && this.isPunct(',')) this.next();
        const path = this.path();
        if (keyword === 'SET') {
          this.expectPunct('=');
          const left = this.setTerm();
          if (this.isPunct('+') || this.isPunct('-')) {
            const op = this.next().text as '+' | '-';
            node.set.push({ path, left, op, right: this.setTerm() });
          } else {
            node.set.push({ path, left });
          }
        } else if (keyword === 'REMOVE') {
          node.remove.push(path);
        } else {
          const value = this.valueRef();
          (keyword === 'ADD' ? node.add : node.delete).push({ path, value });
        }
      } while (this.isPunct(','));
    }
    return node;
  }

  private setTerm(): SetTerm {
    const token = this.peek();
    if (token.type === 'ident' && this.peek(1).text === '(' && (token.text === 'if_not_exists' || token.text === 'list_append')) {
      this.next();
      this.expectPunct('(');
      if (token.text === 'if_not_exists') {
        const path = this.path();
        this.expectPunct(',');
        const fallback = this.operand();
        this.expectPunct(')');
        return { kind: 'if_not_exists', path, fallback };
      }
      const left = this.setTerm();
      this.expectPunct(',');
      const right = this.setTerm();
      this.expectPunct(')');
      return { kind: 'list_append', left, right };
    }
    return this.operand();
  }
}

export const parseCondition = (source: string, ctx: ExpressionContext): ConditionNode => {
  const parser = new Parser(source, ctx);
  const node = parser.condition();
  parser.end();
  return node;
};

export const parseUpdate = (source: string, ctx: ExpressionContext): UpdateNode => {
  const parser = new Parser(source, ctx);
  const node = parser.update();
  parser.end();
  return node;
};

// ---------------------------------------------------------------- evaluation

const MISSING = Symbol('missing');
type Resolved = AttributeValue | typeof MISSING;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Set) && !(value instanceof Uint8Array);

export const getPath = (item: Item, path: PathNode): Resolved => {
  let current: unknown = item;
  for (const segment of path.segments) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment >= current.length) return MISSING;
      current = current[segment];
    } else {
      if (!isRecord(current) || !(segment in current)) return MISSING;
      current = current[segment];
    }
  }
  return current === undefined ? MISSING : current;
};

const resolve = (item: Item, operand: Operand): Resolved => {
  if (operand.kind === 'value') return operand.value;
  if (operand.kind === 'path') return getPath(item, operand);
  const value = getPath(item, operand.path);
  if (value === MISSING) return MISSING;
  if (typeof value === 'string') return Buffer.byteLength(value);
  if (Array.isArray(value)) return value.length;
  if (value instanceof Set) return value.size;
  if (value instanceof Uint8Array) return value.byteLength;
  if (isRecord(value)) return Object.keys(value).length;
  return MISSING;
};

/** DynamoDB orders strings by UTF-8 bytes, numbers numerically. Different types never compare. */
export const compareValues = (a: Resolved, b: Resolved): number | null => {
  if (a === MISSING || b === MISSING) return null;
  if (typeof a === 'number' && typeof b === 'number') return a === b ? 0 : a < b ? -1 : 1;
  if (typeof a === 'string' && typeof b === 'string') return Buffer.compare(Buffer.from(a), Buffer.from(b));
  if (a instanceof Uint8Array && b instanceof Uint8Array) return Buffer.compare(Buffer.from(a), Buffer.from(b));
  return null;
};

const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a instanceof Set && b instanceof Set) return a.size === b.size && [...a].every((v) => b.has(v));
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
};

export const evaluateCondition = (node: ConditionNode, item: Item | undefined): boolean => {
  const target = item ?? {};
  switch (node.kind) {
    case 'and':
      return evaluateCondition(node.left, item) && evaluateCondition(node.right, item);
    case 'or':
      return evaluateCondition(node.left, item) || evaluateCondition(node.right, item);
    case 'not':
      return !evaluateCondition(node.inner, item);
    case 'exists':
      return getPath(target, node.path) !== MISSING;
    case 'not_exists':
      return getPath(target, node.path) === MISSING;
    case 'begins_with': {
      const value = getPath(target, node.path);
      const prefix = resolve(target, node.operand);
      return typeof value === 'string' && typeof prefix === 'string' && value.startsWith(prefix);
    }
    case 'contains': {
      const value = getPath(target, node.path);
      const needle = resolve(target, node.operand);
      if (typeof value === 'string' && typeof needle === 'string') return value.includes(needle);
      if (value instanceof Set) return value.has(needle);
      if (Array.isArray(value)) return value.some((v) => deepEqual(v, needle));
      return false;
    }
    case 'between': {
      const value = resolve(target, node.target);
      const low = compareValues(value, resolve(target, node.low));
      const high = compareValues(value, resolve(target, node.high));
      return low !== null && high !== null && low >= 0 && high <= 0;
    }
    case 'in': {
      const value = resolve(target, node.target);
      return value !== MISSING && node.options.some((option) => deepEqual(value, resolve(target, option)));
    }
    case 'compare': {
      const left = resolve(target, node.left);
      const right = resolve(target, node.right);
      if (node.op === '=') return left !== MISSING && right !== MISSING && deepEqual(left, right);
      if (node.op === '<>') return left !== MISSING && right !== MISSING && !deepEqual(left, right);
      const cmp = compareValues(left, right);
      if (cmp === null) return false;
      if (node.op === '<') return cmp < 0;
      if (node.op === '<=') return cmp <= 0;
      if (node.op === '>') return cmp > 0;
      return cmp >= 0;
    }
  }
};

/** Collects every path the condition references at top level (used to check key conditions). */
export const conditionPaths = (node: ConditionNode): string[] => {
  switch (node.kind) {
    case 'and':
    case 'or':
      return [...conditionPaths(node.left), ...conditionPaths(node.right)];
    case 'not':
      return conditionPaths(node.inner);
    case 'exists':
    case 'not_exists':
    case 'begins_with':
    case 'contains':
      return [String(node.path.segments[0])];
    case 'between':
    case 'in':
    case 'compare': {
      const operands = node.kind === 'compare' ? [node.left, node.right] : node.kind === 'between' ? [node.target, node.low, node.high] : [node.target, ...node.options];
      return operands.filter((o): o is PathNode => o.kind === 'path').map((o) => String(o.segments[0]));
    }
  }
};

/** Finds `<attr> = :value` inside a top-level AND chain (the partition key part of a key condition). */
export const findEquality = (node: ConditionNode, attribute: string): AttributeValue | typeof MISSING => {
  if (node.kind === 'and') {
    const left = findEquality(node.left, attribute);
    return left !== MISSING ? left : findEquality(node.right, attribute);
  }
  if (node.kind === 'compare' && node.op === '=') {
    if (node.left.kind === 'path' && node.left.segments.length === 1 && node.left.segments[0] === attribute && node.right.kind === 'value') return node.right.value;
    if (node.right.kind === 'path' && node.right.segments.length === 1 && node.right.segments[0] === attribute && node.left.kind === 'value') return node.left.value;
  }
  return MISSING;
};

export const isMissing = (value: unknown): value is typeof MISSING => value === MISSING;

const setPath = (item: Item, path: PathNode, value: AttributeValue): void => {
  let current: unknown = item;
  path.segments.forEach((segment, index) => {
    const last = index === path.segments.length - 1;
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) throw validationError('The document path provided in the update expression is invalid for update');
      if (last) {
        if (segment >= current.length) current.push(value);
        else current[segment] = value;
      } else {
        current = current[segment];
      }
    } else {
      if (!isRecord(current)) throw validationError('The document path provided in the update expression is invalid for update');
      if (last) current[segment] = value;
      else {
        if (!(segment in current)) throw validationError('The document path provided in the update expression is invalid for update');
        current = current[segment];
      }
    }
  });
};

const removePath = (item: Item, path: PathNode): void => {
  const parentPath: PathNode = { kind: 'path', segments: path.segments.slice(0, -1) };
  const parent = path.segments.length === 1 ? item : getPath(item, parentPath);
  const last = path.segments[path.segments.length - 1];
  if (typeof last === 'number' && Array.isArray(parent)) parent.splice(last, 1);
  else if (typeof last === 'string' && isRecord(parent)) delete parent[last];
};

const evaluateSetTerm = (item: Item, term: SetTerm): AttributeValue => {
  if (term.kind === 'if_not_exists') {
    const current = getPath(item, term.path);
    const value = current === MISSING ? resolve(item, term.fallback) : current;
    if (value === MISSING) throw validationError('The provided expression refers to an attribute that does not exist in the item');
    return value;
  }
  if (term.kind === 'list_append') {
    const left = evaluateSetTerm(item, term.left);
    const right = evaluateSetTerm(item, term.right);
    if (!Array.isArray(left) || !Array.isArray(right)) throw validationError('list_append requires lists');
    return [...left, ...right];
  }
  const value = resolve(item, term);
  if (value === MISSING) throw validationError('The provided expression refers to an attribute that does not exist in the item');
  return value;
};

/** Applies an update expression to a copy of `item`; key attributes may not be modified. */
export const applyUpdate = (original: Item, node: UpdateNode, keyAttributes: readonly string[]): Item => {
  const item = structuredClone(original);
  const touched = [...node.set.map((a) => a.path), ...node.remove, ...node.add.map((a) => a.path), ...node.delete.map((a) => a.path)];
  for (const path of touched) {
    if (keyAttributes.includes(String(path.segments[0]))) throw validationError(`Cannot update attribute ${String(path.segments[0])}. This attribute is part of the key`);
  }
  // DynamoDB evaluates every right-hand side against the item as it was before the update.
  const assignments = node.set.map((action) => {
    const left = evaluateSetTerm(original, action.left);
    if (!action.op) return { path: action.path, value: left };
    const right = evaluateSetTerm(original, action.right as SetTerm);
    if (typeof left !== 'number' || typeof right !== 'number') throw validationError('An operand in the update expression has an incorrect data type');
    return { path: action.path, value: action.op === '+' ? left + right : left - right };
  });
  for (const { path, value } of assignments) setPath(item, path, structuredClone(value));
  for (const path of node.remove) removePath(item, path);
  for (const { path, value } of node.add) {
    const current = getPath(item, path);
    if (typeof value.value === 'number') {
      if (current !== MISSING && typeof current !== 'number') throw validationError('An operand in the update expression has an incorrect data type');
      setPath(item, path, (current === MISSING ? 0 : (current as number)) + value.value);
    } else if (value.value instanceof Set) {
      const next = new Set(current instanceof Set ? current : []);
      for (const v of value.value) next.add(v);
      setPath(item, path, next);
    } else {
      throw validationError('ADD supports only numbers and sets');
    }
  }
  for (const { path, value } of node.delete) {
    const current = getPath(item, path);
    if (!(value.value instanceof Set)) throw validationError('DELETE supports only sets');
    if (current instanceof Set) {
      const next = new Set([...current].filter((v) => !(value.value as Set<unknown>).has(v)));
      if (next.size === 0) removePath(item, path);
      else setPath(item, path, next);
    }
  }
  return item;
};
