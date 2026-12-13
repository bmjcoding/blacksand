// Strict JSON (S §6.2, §3.1): the one parser for policy, grants, control bodies, request bodies, journal and record lines.
//
// What it refuses, each with a fixed code:
// - bytes over `maxBytes` (`payload_too_large`), checked before decoding;
// - bytes that are not UTF-8, and a byte order mark (`invalid_utf8`);
// - anything outside RFC 8259 (`invalid_request`): trailing data, control characters in strings, lone surrogates spelled as
//   `\u` escapes, numbers that do not fit a finite double;
// - an object key seen twice in the same object at any depth, compared after escapes are decoded (`duplicate_key`);
// - arrays and objects nested deeper than `maxDepth` (`too_deep`).
//
// The text is parsed by hand, never by `JSON.parse`, so a duplicate key cannot slip through as "last one wins". Objects are
// ordinary objects whose keys are defined as own data properties, the way `JSON.parse` does it: `__proto__` is a key like any
// other and never changes a prototype. Where the protection ends: this checks syntax and shape only. Callers still check
// which keys and values they accept.

export type JsonErrorCode = "invalid_utf8" | "payload_too_large" | "invalid_request" | "duplicate_key" | "too_deep";

export class JsonError extends Error {
  readonly code: JsonErrorCode;
  constructor(code: JsonErrorCode, message: string) {
    super(message);
    this.name = "JsonError";
    this.code = code;
  }
}

export interface StrictJsonOptions {
  /** Largest accepted input, in bytes. */
  maxBytes: number;
  /** Deepest accepted nesting: a top-level object or array is depth 1, a scalar depth 0. */
  maxDepth: number;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function parseStrictJson(bytes: Buffer | Uint8Array, opts: StrictJsonOptions): unknown {
  if (bytes.byteLength > opts.maxBytes) throw new JsonError("payload_too_large", `JSON is ${bytes.byteLength} bytes, over the ${opts.maxBytes} byte limit`);
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw new JsonError("invalid_utf8", "JSON is not valid UTF-8");
  }
  if (text.charCodeAt(0) === 0xfeff) throw new JsonError("invalid_utf8", "JSON starts with a byte order mark");
  return new Parser(text, opts.maxDepth).document();
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

class Parser {
  readonly #text: string;
  readonly #maxDepth: number;
  #at = 0;

  constructor(text: string, maxDepth: number) {
    this.#text = text;
    this.#maxDepth = maxDepth;
  }

  document(): unknown {
    const value = this.#value(0);
    this.#space();
    if (this.#at !== this.#text.length) this.#fail("unexpected data after the JSON value");
    return value;
  }

  #fail(what: string): never {
    throw new JsonError("invalid_request", `invalid JSON at character ${this.#at}: ${what}`);
  }

  #space(): void {
    const text = this.#text;
    for (;;) {
      const c = text.charCodeAt(this.#at);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.#at++;
      else return;
    }
  }

  #value(depth: number): unknown {
    this.#space();
    const c = this.#text[this.#at];
    if (c === "{") return this.#object(depth + 1);
    if (c === "[") return this.#array(depth + 1);
    if (c === '"') return this.#string();
    if (c === "t") return this.#literal("true", true);
    if (c === "f") return this.#literal("false", false);
    if (c === "n") return this.#literal("null", null);
    return this.#number();
  }

  #literal<T>(word: string, value: T): T {
    if (!this.#text.startsWith(word, this.#at)) this.#fail("unexpected token");
    this.#at += word.length;
    return value;
  }

  #number(): number {
    NUMBER.lastIndex = this.#at;
    const match = NUMBER.exec(this.#text);
    if (!match) this.#fail("unexpected token");
    const value = Number(match[0]);
    if (!Number.isFinite(value)) this.#fail("number does not fit a finite double");
    this.#at += match[0].length;
    return value;
  }

  #enter(depth: number): void {
    if (depth > this.#maxDepth) throw new JsonError("too_deep", `JSON nests deeper than ${this.#maxDepth}`);
    this.#at++;
  }

  #object(depth: number): Record<string, unknown> {
    this.#enter(depth);
    const out: Record<string, unknown> = {};
    this.#space();
    if (this.#text[this.#at] === "}") {
      this.#at++;
      return out;
    }
    for (;;) {
      this.#space();
      if (this.#text[this.#at] !== '"') this.#fail("expected a string key");
      const key = this.#string();
      if (Object.hasOwn(out, key)) throw new JsonError("duplicate_key", `JSON object repeats the key ${JSON.stringify(key)}`);
      this.#space();
      if (this.#text[this.#at] !== ":") this.#fail("expected ':'");
      this.#at++;
      // A data property, as JSON.parse makes it: `__proto__` stays a plain key.
      Object.defineProperty(out, key, { value: this.#value(depth), writable: true, enumerable: true, configurable: true });
      this.#space();
      const next = this.#text[this.#at++];
      if (next === "}") return out;
      if (next !== ",") this.#fail("expected ',' or '}'");
    }
  }

  #array(depth: number): unknown[] {
    this.#enter(depth);
    const out: unknown[] = [];
    this.#space();
    if (this.#text[this.#at] === "]") {
      this.#at++;
      return out;
    }
    for (;;) {
      out.push(this.#value(depth));
      this.#space();
      const next = this.#text[this.#at++];
      if (next === "]") return out;
      if (next !== ",") this.#fail("expected ',' or ']'");
    }
  }

  #string(): string {
    const text = this.#text;
    this.#at++; // opening quote
    let out = "";
    let run = this.#at;
    for (;;) {
      const c = text.charCodeAt(this.#at);
      if (Number.isNaN(c)) this.#fail("unterminated string");
      if (c === 0x22) {
        out += text.slice(run, this.#at++);
        return out;
      }
      if (c < 0x20) this.#fail("control character in string");
      if (c !== 0x5c) {
        this.#at++;
        continue;
      }
      out += text.slice(run, this.#at);
      const e = text[this.#at + 1];
      this.#at += 2;
      if (e === '"') out += '"';
      else if (e === "\\") out += "\\";
      else if (e === "/") out += "/";
      else if (e === "b") out += "\b";
      else if (e === "f") out += "\f";
      else if (e === "n") out += "\n";
      else if (e === "r") out += "\r";
      else if (e === "t") out += "\t";
      else if (e === "u") {
        const unit = this.#hex4();
        if (unit >= 0xd800 && unit <= 0xdbff) {
          if (text[this.#at] !== "\\" || text[this.#at + 1] !== "u") this.#fail("lone surrogate escape");
          this.#at += 2;
          const low = this.#hex4();
          if (low < 0xdc00 || low > 0xdfff) this.#fail("lone surrogate escape");
          out += String.fromCharCode(unit, low);
        } else if (unit >= 0xdc00 && unit <= 0xdfff) {
          this.#fail("lone surrogate escape");
        } else {
          out += String.fromCharCode(unit);
        }
      } else {
        this.#at -= 2;
        this.#fail("invalid escape");
      }
      run = this.#at;
    }
  }

  #hex4(): number {
    const digits = this.#text.slice(this.#at, this.#at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(digits)) this.#fail("invalid \\u escape");
    this.#at += 4;
    return Number.parseInt(digits, 16);
  }
}
