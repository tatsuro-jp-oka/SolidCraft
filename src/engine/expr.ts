/**
 * Tiny safe expression evaluator for parametric dimensions.
 * No eval / Function: a recursive-descent parser over + - * / ^ ( ) , and
 * identifiers (parameters and a fixed set of math functions/constants).
 *
 *   "length * 2"        -> uses parameter `length`
 *   "max(3, width/2)"   -> function call
 *   "pi * r^2"          -> constants + power
 */

export class ExprError extends Error {}

type Token =
  | { t: 'num'; v: number }
  | { t: 'id'; v: string }
  | { t: 'op'; v: string }
  | { t: 'end' }

const FUNCS: Record<string, (...a: number[]) => number> = {
  abs: Math.abs,
  sqrt: Math.sqrt,
  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  tan: (x) => Math.tan(x),
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  atan2: Math.atan2,
  min: Math.min,
  max: Math.max,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  pow: Math.pow,
  hypot: Math.hypot,
  deg: (x) => (x * 180) / Math.PI,
  rad: (x) => (x * Math.PI) / 180,
}

const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E }

function tokenize(src: string): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (/[0-9.]/.test(c)) {
      let j = i
      while (j < src.length && /[0-9.]/.test(src[j])) j++
      // scientific notation: 1e-3
      if (j < src.length && (src[j] === 'e' || src[j] === 'E')) {
        let k = j + 1
        if (src[k] === '+' || src[k] === '-') k++
        if (/[0-9]/.test(src[k] ?? '')) {
          while (k < src.length && /[0-9]/.test(src[k])) k++
          j = k
        }
      }
      const num = Number(src.slice(i, j))
      if (!Number.isFinite(num)) throw new ExprError(`Invalid number "${src.slice(i, j)}"`)
      out.push({ t: 'num', v: num })
      i = j
      continue
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++
      out.push({ t: 'id', v: src.slice(i, j) })
      i = j
      continue
    }
    if ('+-*/^(),%'.includes(c)) {
      out.push({ t: 'op', v: c })
      i++
      continue
    }
    throw new ExprError(`Unexpected character "${c}" in expression`)
  }
  out.push({ t: 'end' })
  return out
}

class Parser {
  private pos = 0
  constructor(
    private toks: Token[],
    private lookup: (name: string) => number | undefined,
  ) {}

  private peek(): Token {
    return this.toks[this.pos]
  }
  private isOp(v: string): boolean {
    const t = this.peek()
    return t.t === 'op' && t.v === v
  }
  private eatOp(v: string): boolean {
    if (this.isOp(v)) {
      this.pos++
      return true
    }
    return false
  }
  private expectOp(v: string): void {
    if (!this.eatOp(v)) throw new ExprError(`Expected "${v}"`)
  }

  parse(): number {
    const v = this.add()
    if (this.peek().t !== 'end') throw new ExprError('Unexpected trailing input in expression')
    return v
  }

  private add(): number {
    let v = this.mul()
    for (;;) {
      if (this.eatOp('+')) v += this.mul()
      else if (this.eatOp('-')) v -= this.mul()
      else return v
    }
  }

  private mul(): number {
    let v = this.unary()
    for (;;) {
      if (this.eatOp('*')) v *= this.unary()
      else if (this.eatOp('/')) {
        const d = this.unary()
        if (d === 0) throw new ExprError('Division by zero')
        v /= d
      } else if (this.eatOp('%')) {
        const d = this.unary()
        if (d === 0) throw new ExprError('Division by zero')
        v %= d
      } else return v
    }
  }

  private unary(): number {
    if (this.eatOp('-')) return -this.unary()
    if (this.eatOp('+')) return this.unary()
    return this.power()
  }

  private power(): number {
    const base = this.primary()
    if (this.eatOp('^')) return Math.pow(base, this.unary())
    return base
  }

  private primary(): number {
    const t = this.peek()
    if (t.t === 'num') {
      this.pos++
      return t.v
    }
    if (t.t === 'op' && t.v === '(') {
      this.pos++
      const v = this.add()
      this.expectOp(')')
      return v
    }
    if (t.t === 'id') {
      this.pos++
      if (this.isOp('(')) {
        this.pos++
        const args: number[] = []
        if (!this.isOp(')')) {
          for (;;) {
            args.push(this.add())
            if (!this.eatOp(',')) break
          }
        }
        this.expectOp(')')
        const fn = FUNCS[t.v.toLowerCase()]
        if (!fn) throw new ExprError(`Unknown function "${t.v}"`)
        const r = fn(...args)
        if (!Number.isFinite(r)) throw new ExprError(`Function "${t.v}" did not return a finite number`)
        return r
      }
      const c = CONSTS[t.v.toLowerCase()]
      if (c !== undefined) return c
      const v = this.lookup(t.v)
      if (v === undefined) throw new ExprError(`Unknown parameter "${t.v}"`)
      return v
    }
    throw new ExprError('Unexpected end of expression')
  }
}

export function evalExpr(expr: number | string, params: Record<string, number>): number {
  if (typeof expr === 'number') {
    if (!Number.isFinite(expr)) throw new ExprError('Expression is not a finite number')
    return expr
  }
  const src = expr.trim()
  if (src === '') throw new ExprError('Empty expression')
  // Fast path: bare number literal
  const direct = Number(src)
  if (Number.isFinite(direct)) return direct
  const r = new Parser(tokenize(src), (n) => params[n]).parse()
  if (!Number.isFinite(r)) throw new ExprError(`Expression "${src}" is not a finite number`)
  return r
}

/** Names referenced by an expression (identifiers that are not functions/constants). */
export function referencedNames(expr: number | string): string[] {
  if (typeof expr === 'number') return []
  const names = new Set<string>()
  try {
    const toks = tokenize(expr)
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]
      if (t.t !== 'id') continue
      const next = toks[i + 1]
      if (next && next.t === 'op' && next.v === '(') continue // function call
      if (CONSTS[t.v.toLowerCase()] !== undefined) continue
      names.add(t.v)
    }
  } catch {
    /* invalid expression is reported when evaluated */
  }
  return [...names]
}

/**
 * Resolve all parameters (order independent: parameters may reference each other)
 * using memoised evaluation with cycle detection.
 */
export function resolveParameters(defs: { name: string; value: number | string }[]): Record<string, number> {
  const byName = new Map(defs.map((d) => [d.name, d.value]))
  const resolved: Record<string, number> = {}
  const visiting = new Set<string>()

  const resolve = (name: string): number => {
    if (name in resolved) return resolved[name]
    if (!byName.has(name)) throw new ExprError(`Unknown parameter "${name}"`)
    if (visiting.has(name)) throw new ExprError(`Parameter "${name}" references itself`)
    visiting.add(name)
    try {
      const v = evalExpr(byName.get(name)!, proxy)
      resolved[name] = v
      return v
    } finally {
      visiting.delete(name)
    }
  }

  // `proxy` supplies lazily resolved values for forward references
  const proxy = new Proxy({} as Record<string, number>, {
    get: (_t, prop) => {
      if (typeof prop !== 'string') return undefined
      return resolve(prop)
    },
    has: (_t, prop) => typeof prop === 'string' && byName.has(prop),
    ownKeys: () => [...byName.keys()],
    getOwnPropertyDescriptor: (_t, prop) =>
      typeof prop === 'string' && byName.has(prop) ? { enumerable: true, configurable: true } : undefined,
  })

  for (const d of defs) resolve(d.name)
  return resolved
}
