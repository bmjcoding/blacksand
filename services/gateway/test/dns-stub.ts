// A loopback UDP DNS stub for transport and egress tests: `answer(name, type)` decides each reply. Returns the server, every
// query seen (`name/type`), and its `host:port` for `resolverFor`. A reply of "silent" never answers (to test cancellation).
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { isIP } from "node:net";

export type DnsReply = { rcode: number; addresses: string[] } | "silent";

function record(address: string): Buffer {
  const v4 = isIP(address) === 4;
  const head = Buffer.from([0xc0, 0x0c, 0, v4 ? 1 : 28, 0, 1, 0, 0, 0, 60, 0, v4 ? 4 : 16]);
  if (v4) return Buffer.concat([head, Buffer.from(address.split(".").map(Number))]);
  const groups = address.split("::");
  const left = groups[0] ? groups[0].split(":") : [];
  const right = groups.length > 1 && groups[1] ? groups[1].split(":") : [];
  const all = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  const bytes = Buffer.alloc(16);
  all.forEach((g, i) => bytes.writeUInt16BE(parseInt(g, 16), i * 2));
  return Buffer.concat([head, bytes]);
}

export async function dnsStub(answer: (name: string, type: "A" | "AAAA" | number) => DnsReply) {
  const server = createSocket("udp4");
  const queries: string[] = [];
  server.on("message", (query, peer) => {
    let at = 12;
    const labels: string[] = [];
    while (query[at]! > 0) (labels.push(query.subarray(at + 1, at + 1 + query[at]!).toString()), (at += query[at]! + 1));
    const question = query.subarray(12, at + 5);
    const code = query.readUInt16BE(at + 1);
    const type = code === 1 ? "A" : code === 28 ? "AAAA" : code;
    const name = labels.join(".");
    queries.push(`${name}/${type}`);
    const reply = answer(name, type);
    if (reply === "silent") return;
    const records = reply.addresses.filter((a) => isIP(a) === (type === "A" ? 4 : 6)).map(record);
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8180 | reply.rcode, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(records.length, 6);
    server.send(Buffer.concat([header, question, ...records]), peer.port, peer.address);
  });
  server.bind(0, "127.0.0.1");
  await once(server, "listening");
  return { server, queries, address: `127.0.0.1:${server.address().port}`, close: () => server.close() };
}
