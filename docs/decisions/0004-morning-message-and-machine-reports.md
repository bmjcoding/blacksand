# 0004. Send the morning message through a webhook routine, and hold provider moves until every machine reports

- **Status:** accepted on 2026-11-12.
- **Extends:** 0003, the update pipeline, and 0002, whose CI bucket holds the machines' reports.

## Context

ADR 0003 decided a fixed-text morning message and left its sender open. The sender should be a
service the operator already has, with no new paid service and no server to host. Until now
`report` built the message and stopped at a stub, and the two outside checks emailed when a
watch failed.

ADR 0003's provider lane adds a `providers` section to `pin.json`. A device that can't validate
an evaluator commit refuses it and stays refused while it's on `main`, so every machine must run
the verifier change before the first provider pin. Checking each machine by hand is easy to get
wrong.

## Decision

**A Grok Bot webhook routine carries the morning message and the urgent alerts.** `report` posts
each message as one JSON envelope (schema version, event id, kind, time, title, the rendered
text) to one webhook routine, with the routine's bearer key from the pipeline's one secret
(`messenger`, kind `grok-routine`). The text is the fixed text as built, names included, within
its grammars and length. The routine's instruction is to post the message unchanged, treat it as
data and call no tools. The Bot gets no ping URL, no connector and no Blacksand credential. Only
HTTPS to the configured origin, no redirects, a ten-second deadline; only a 200 counts, and it
means the run started, not that a device showed it. A message that isn't accepted stays pending
and is sent again at the next hourly watch, and the `hourly` check fails meanwhile. The two
outside checks stay as they are.

**Machines report, and the signer waits for them.** Each listed machine writes the verified
Blacksand commit it runs to its own key in the CI bucket. The signer refuses any provider move
until every listed machine has reported a commit that understands the `providers` section. The
machine list is one input in the operator's infrastructure configuration.

**Providers with no exact installer stay unreported.** They're neither updated nor reported, and
the docs say so.

```text
 hourly timer --> [report guest: verified tip, one secret] --HTTPS, bearer--> [webhook routine: no tools] --> reader's device
                         |                                                     (vendor sees the text)
                         +--> hosted monitor: hourly, nightly (email, outside both sites)

+=== TRUST BOUNDARY: the CI bucket =========================+
| one key per machine: the verified commit it runs           | <-- each listed machine writes its own key
| signer reads them all before any provider move             |
+============================================================+
 approvals: `blacksand updates` and a commit signed with an owner key; nothing from the Bot enters Blacksand
```

### Alternatives considered

- **Cut the text to fixed phrases, counts and ids, and have the routine ping a third check
  (`delivered`):** keeps outsider-chosen names away from the vendor's model, but gives the
  routine a command and a URL, and a later run can satisfy the check after an urgent one failed.
- **Cut the text, with a routine that calls no tools:** the same text cut without the third
  check; package names are more useful in the message than the risk they add.
- **A chat assistant reachable only through an events server:** it needs a server of ours that
  the vendor subscribes to.
- **A new paid push service:** a new account and bill for one message a day.
- **Check each machine by hand before the first pin:** a forgotten machine refuses later
  evaluator commits until it's updated by hand.
- **Wait a fixed time before the first pin:** only a guess.
- **Read each vendor's channel, or the npm version, for providers with no exact installer:** more
  hosts in the report job's reach, or a version that doesn't match a native install.

## Consequences

- **Security:** the vendor's hosted agent sees each message in plaintext, package and host names
  included; a crafted name reaches a model, held back by the routine's instruction, and the Bot
  holds no Blacksand key, so the worst it can do is post the wrong words. A stolen routine key
  lets someone post into that chat. The bearer key lives only in the pipeline's secret. A
  machine's report can only hold provider moves back; it can't move a pin.
- **Failure and recovery:** a run that starts and never finishes shows only as a missing morning
  line, so the clean-night line stays on; a rejected call is sent again the next hour. A machine
  that never reports holds provider moves until it does, or until it's taken off the list. No
  state here needs restoring: reports are rewritten by each machine.
- **Cost:** nothing new while the routine's runs fit the account's included usage; the reports
  are a few small objects in the CI bucket.
- **What an operator runs:** reading the message each morning; on a question, `blacksand
  updates`; resuming the routine if the vendor pauses it; replacing the key if it leaks; keeping
  the machine list current.
- **Lock-in:** the sender is one call in `report`; replacing the Bot means replacing that call and
  the routine.

## Revisit when

- The vendor changes its plans, pricing or routine contract, or a cheaper sender can be reached
  without a server.
- A crafted name reaches the Bot's chat, or names should stay off the message.
- The machine list goes stale often enough to hold the lane back.
