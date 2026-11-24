// The CI bucket, through the AWS CLI. Each site writes under its own prefix (records, outputs, its heartbeat, a proposal for the signer) and reads
// an operator's requests and, in the cloud, the Mac site's heartbeat. Nothing here is a lock: two sites never wait on each other.

import type { Exec } from "./exec.ts";

export interface Bucket {
  /** The text at `key` and when the bucket last wrote it (ms), or null when there's none. */
  read(key: string): Promise<{ text: string; modified: number } | null>;
  write(key: string, text: string): Promise<void>;
  upload(file: string, key: string): Promise<void>;
  download(key: string, file: string): Promise<boolean>;
  /** Object keys under `prefix`, at most `limit`. */
  list(prefix: string, limit: number): Promise<string[]>;
  remove(key: string): Promise<void>;
  /** Copies what's new from the folder `dir` to `prefix`, or (down) from `prefix` to `dir`. */
  sync(dir: string, prefix: string, direction: "up" | "down"): Promise<void>;
  /** The size of `key` in bytes, or null when there's none. */
  size(key: string): Promise<number | null>;
}

/** The AWS CLI in `region`, for `bucket`. Every call has a deadline and reads no profile but the machine's. */
export function awsBucket(exec: Exec, { bucket, region }: { bucket: string; region: string }): Bucket {
  const env = { ...process.env, AWS_REGION: region, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" };
  const aws = (args: string[], input = "", timeoutMs = 300_000) => exec("aws", args, { env, input, timeoutMs });
  const url = (key: string) => `s3://${bucket}/${key}`;
  const must = async (what: string, ran: ReturnType<typeof aws>) => {
    const done = await ran;
    if (done.status !== 0) throw new Error(`aws ${what} failed: ${done.stderr.trim().slice(0, 1000)}`);
    return done.stdout;
  };
  return {
    async read(key) {
      const head = await aws(["s3api", "head-object", "--bucket", bucket, "--key", key, "--query", "LastModified", "--output", "text"]);
      if (head.status !== 0) return null;
      const body = await aws(["s3", "cp", "--only-show-errors", url(key), "-"]);
      const modified = Date.parse(head.stdout.trim());
      return body.status === 0 && Number.isFinite(modified) ? { text: body.stdout, modified } : null;
    },
    async write(key, text) {
      await must(`writing ${key}`, aws(["s3", "cp", "--only-show-errors", "-", url(key)], text));
    },
    async upload(file, key) {
      await must(`uploading ${key}`, aws(["s3", "cp", "--only-show-errors", file, url(key)], "", 1_800_000));
    },
    async download(key, file) {
      return (await aws(["s3", "cp", "--only-show-errors", url(key), file], "", 1_800_000)).status === 0;
    },
    async list(prefix, limit) {
      const keys = JSON.parse((await must(`listing ${prefix}`, aws(["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", prefix, "--max-items", String(limit), "--query", "Contents[].Key", "--output", "json"]))) || "null") as unknown;
      return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [];
    },
    async remove(key) {
      await must(`removing ${key}`, aws(["s3", "rm", "--only-show-errors", url(key)]));
    },
    async sync(dir, prefix, direction) {
      const [from, to] = direction === "up" ? [dir, url(prefix)] : [url(prefix), dir];
      await must(`syncing ${prefix}`, aws(["s3", "sync", "--only-show-errors", "--no-follow-symlinks", from, to], "", 1_800_000));
    },
    async size(key) {
      const ran = await aws(["s3api", "head-object", "--bucket", bucket, "--key", key, "--query", "ContentLength", "--output", "text"]);
      const size = Number(ran.stdout.trim());
      return ran.status === 0 && Number.isSafeInteger(size) ? size : null;
    },
  };
}
