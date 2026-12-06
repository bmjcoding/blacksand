// Keeps the provider key out of everything the gateway passes back to a caller.

const REDACTED = "[REDACTED_BY_BLACKSAND_GATEWAY]";

/**
 * Removes every literal occurrence of the provider key from a stream of text, whatever chunk boundaries it arrives on. The last
 * `key.length - 1` characters are always held back until more text or the end arrives, so a key split across chunks never leaves
 * in two halves. Whether the held text looks like the start of the key changes nothing about what is released or when. One more
 * character is held when the cut would fall inside a surrogate pair, so a character is never sent as two broken halves.
 */
export function createSecretScrubber(secret: string): { push(text: string): string; flush(): string } {
  const needle = secret.trim();
  const hold = needle.length - 1;
  let pending = "";
  return {
    push(text) {
      if (!needle) return text;
      pending = (pending + text).split(needle).join(REDACTED);
      let cut = Math.max(0, pending.length - hold);
      const last = pending.charCodeAt(cut - 1);
      if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
      const out = pending.slice(0, cut);
      pending = pending.slice(cut);
      return out;
    },
    flush() {
      const out = pending;
      pending = "";
      return out;
    },
  };
}
