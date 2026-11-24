# Architecture decisions

Each record gives a decision's context, the decision with the alternatives it was weighed
against, and its consequences. A record changes only by a later one that says what it
replaces.

| Record | Decision |
|---|---|
| [0002](0002-ci-engine.md) | Run CI with a small launcher we own, on a Mac site and in a cloud account |
| [0003](0003-update-pipeline.md) | Evaluate every upstream once a day, under one 24-hour rule, with a morning message |
| [0004](0004-morning-message-and-machine-reports.md) | Send the morning message through a webhook routine, and hold provider moves until every machine reports |

The numbers start at 0002: 0001 recorded a deployment decision about services outside
Blacksand, and isn't part of this repository.
