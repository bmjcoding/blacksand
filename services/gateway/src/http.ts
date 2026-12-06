// What every route shares: the refusal a caller reads, the bearer comparison, the bounded body read and the JSON answer.
import { timingSafeEqual } from "node:crypto";
import type http from "node:http";

/** A refusal the gateway answers with `{ "error": { "code", "message" } }`. */
export class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function checkBearer(expectedToken: string, header: string | undefined): boolean {
  const expected = Buffer.from(`Bearer ${expectedToken}`);
  const actual = Buffer.from(header ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function readBody(request: http.IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    signal.throwIfAborted();
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > maxBytes) throw new Refusal(413, "payload_too_large", `The request body is larger than ${maxBytes} bytes.`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function sendJson(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

/** Every refusal the gateway writes itself names its code in `x-blacksand-refusal`, so a caller can tell it from an upstream's answer. */
export function sendRefusal(response: http.ServerResponse, refusal: Refusal): void {
  sendJson(response, refusal.status, { error: { code: refusal.code, message: refusal.message } }, { "x-blacksand-refusal": refusal.code });
}
