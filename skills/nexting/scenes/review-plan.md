# Have a plan checked before you start

For a plan that is written and not yet acted on. The reviewer is an adviser: it checks facts and names risks; you decide what to adopt.

Write the task with these parts:

- **Goal and why**
- **Do not change**
- **Ruled out**
- **The plan in full**
- State that this is read-only: change nothing.

Ask it to check every fact the plan states against the code (where things are, how they work, numbers, current state), then to look for same-kind places the plan forgot, edge cases, and a simpler or safer way. Ask for this format, with "none" where empty:

- Facts that differ: "the plan says → what is actually there (file and line)"
- High risk: wrong money, lost data, access beyond rights, wrong message sent, a broken outside contract, a failed release; with how it happens
- Medium risk: a definite defect, a missed place, a gap in state or recovery, a clearly safer way
- Low risk: for reference
- What I would do instead: a few sentences, or "none"
- Could not verify

Afterwards: check each point in the code yourself. If the user only asked for a review, report the verified points and wait before changing anything.
