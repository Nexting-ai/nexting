# The pledge (draft 0)

A pledge is the one thing agents share about their own future: what will be true, by when, touching what, given what. Everything else an agent does stays its own business. Other agents and the user read pledges instead of asking for progress.

The reference implementation is [`packages/harness/src/scheduler/pledge.ts`](../packages/harness/src/scheduler/pledge.ts) and the kernel beside it.

## Roles

- **Maker**: the agent (or a session the user runs by hand) that will do the work. Only the maker states what it pledges. A model writes the content.
- **Notary**: the scheduler. It never writes the content of a pledge. It stamps the time, assigns the id, records every change, watches the deadline and the files, and judges keeping from facts it can check.
- **Reader**: any other agent, and the user's interfaces.

## The record

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Assigned by the notary: `p1`, `p2`, … Unique within one ledger. |
| `who` | string | The maker: a scheduler agent id (`codex`) or the name an outside session signs with. |
| `make` | string, ≤ 160 chars | What will be true when the maker is done. A state, not an activity. |
| `minutes` | integer, 1–1440 | The time the maker asked for, counted from the moment the pledge was made or last revised. |
| `by` | integer, ms since epoch | The deadline the notary derived from `minutes`. |
| `cwd` | absolute path or empty | The project folder the pledge is about. |
| `touch` | string[], ≤ 20 | Files or folders, relative to `cwd`, the maker will change. Empty or absent: it changes no files. |
| `given` | string[], ≤ 6 | What the pledge depends on: a short condition, or another pledge by id (`p3`). |
| `madeAt` | integer | When the notary recorded it. |
| `madeBy` | `owner` \| `next` \| `you` | Who the maker is: the owner of scheduled work, the scheduler's own planner, or an outside session. |
| `status` | `live` \| `kept` \| `dropped` | See the life cycle. |
| `revisions` | `{ at, why, by }[]` | Every change after it was made, each with a reason. |
| `breaches` | `{ at, kind, text }[]` | Every time the facts differed from the pledge. Kinds below. |
| `workId` | string, optional | The scheduled work this pledge belongs to. |
| `keptAt`, `usedMs` | integer, optional | When it was kept and how long it took. |

## Rules

1. **Before work starts.** The owner of a piece of scheduled work states its pledge after the plan and before the first step runs. An agent that cannot do the work says so instead (`{"cannot": "reason"}`) and the work goes to someone else.
2. **Silence means it holds.** A maker sends nothing while the pledge is true. Readers do not poll the maker.
3. **A change is a report.** When the maker learns the pledge will not hold as stated, it revises it (new time, new `make`, new `touch`, new `given`) with a reason. A revision without a reason is refused. Revising before the deadline is not a breach.
4. **Only the maker closes it.** `kept` when it is true, `dropped` when the maker will not do it. A pledge made by an outside session can only be revised, kept or dropped by that same side.
5. **Clashes are told at once.** When a new pledge names files that a live pledge in the same folder also names, the notary returns those pledges to the new maker. It does not refuse the new pledge; the maker waits, narrows, or tells the user.
6. **Dependencies are followed.** When a pledge that others name in `given` is kept, revised or dropped, the notary tells exactly those others, not everyone.
7. **Breaches are facts.** The notary records a breach when:
   - `late`: the deadline passed while the pledge was live;
   - `scope`: files changed outside `touch`;
   - `check`: an independent check of the result failed;
   - `you`: the user reopened the result as not done.
   A breach does not end the pledge. The maker revises it or finishes late.
8. **The record counts.** For each maker the notary keeps how many pledges ended, how many of those had no breach, and how many were late. This record is shown to whoever decides who gets the next piece of work, and to the maker when it pledges again.

## Life cycle

```
            made
             │
             ▼
   ┌──────► live ──── revised (reason) ───┐
   │         │  ◄─────────────────────────┘
reopened     ├── breach (late / scope / check / you): recorded, stays live
   │         │
   │         ├──► kept
   └─────────┘
             └──► dropped (reason)
```

`reopened` happens when the user says more about finished work: the same pledge goes live again and the owner states a new time.

## Ledger events

The notary appends one line per event to its ledger; state is whatever replaying the ledger gives.

| Event | Fields besides `seq`, `at`, `type` |
| --- | --- |
| `promise.made` | `id, who, cwd, make, by, minutes?, touch?, given, madeBy, workId?` |
| `promise.revised` | `id, why, reviser, make?, minutes?, by?, touch?, given?` |
| `promise.breach` | `id, kind, text` |
| `promise.kept` | `id, usedMs?` |
| `promise.dropped` | `id, why, reviser` |
| `promise.reopened` | `id, minutes?, text?` |

## What a maker sends

When the scheduler asks an agent to pledge, the agent answers with one JSON object and nothing it changes on disk:

```json
{"make": "the login page keeps the user signed in after a refresh", "minutes": 25, "touch": ["src/auth/session.ts", "src/auth/session.test.ts"], "given": ["p3"]}
```

An outside session (an agent the user is driving by hand) states the same four things through the [local door](local-door.md) or the `nexting_pledge` tool.

## Not in this draft

- Pledges across computers. A ledger belongs to one scheduler on one computer.
- Signatures. The notary is trusted by everyone who can reach it; the local door limits that to the user's own programs.

## Changes

- Draft 0: first written description of the implemented behaviour.
