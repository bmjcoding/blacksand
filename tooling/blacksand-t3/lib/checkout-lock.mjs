// The checkout lock (state/checkout.lock): every run of this CLI holds it shared
// for its whole life, so nothing switches the clone's files under a run. The
// old history's migration bridge takes it exclusively to switch the clone (its
// gate, ~/.blacksand/t3/bin/t3-gate.mjs, and its migrate); a run that starts
// while that's held stops before it does anything. A run started through that
// gate, or by the gate's recover, was handed the gate's hold
// (BLACKSAND_T3_CHECKOUT_FD) and keeps it. The hold this run keeps is named in
// that variable either way, so the bridge's migrate (which lets its own hold
// go before it takes the lock exclusively) finds it, as merged on the old
// history. A process this one starts doesn't get the descriptor: it checks
// the one named is that lock file before it keeps it.

import * as fs from "node:fs";
import * as path from "node:path";

import { tryFlock } from "./lock.mjs";

/** The variable a run through the migration gate finds the gate's shared hold in. */
export const CHECKOUT_FD_ENV = "BLACKSAND_T3_CHECKOUT_FD";

/**
 * Holds the checkout lock in `state` shared for the rest of this process: the
 * descriptor (left open on purpose, and named in `env`), or null while it's
 * held exclusively. A hold handed in `env` (an open descriptor on that same
 * file, shared or the recover's exclusive one) is kept instead.
 */
export function holdCheckout(state, env = process.env) {
  const file = path.join(state, "checkout.lock");
  const handed = Number(env[CHECKOUT_FD_ENV]);
  if (Number.isInteger(handed) && handed > 2) {
    try {
      const [held, there] = [fs.fstatSync(handed), fs.statSync(file)];
      if (held.dev === there.dev && held.ino === there.ino) return handed;
    } catch {}
  }
  delete env[CHECKOUT_FD_ENV];
  fs.mkdirSync(state, { recursive: true });
  const fd = tryFlock(file, { flags: fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, shared: true });
  if (fd !== null) env[CHECKOUT_FD_ENV] = String(fd);
  return fd;
}
