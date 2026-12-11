# Have changes reviewed

For changes that are made and not yet handed to the user. Prefer a different model from the one that wrote them.

Write the task with these parts:

- **What the change is for**
- **Where it is**: the folder, and how to see the change (for example "the uncommitted changes in this folder" or a branch name)
- State that this is read-only: change nothing, commit nothing.

Ask the reviewer to review only this change, to check callers, existing design choices and tests before raising a point, and not to report style. Each finding gets a level and must say how it happens in this project as it is used now:

- High: wrong money, lost data, access beyond rights, wrong message sent, a broken outside contract, a failed release
- Medium: a definite defect, a missed same-kind place, a gap in state or recovery, a clear conflict with the stated goal
- Low: improvements and rare corner cases, for reference

Format: `number. [High/Medium/Low] file:line and the problem`, then how it happens, then consequence and same-kind places. With nothing to report: "no problems found".

Afterwards: verify each finding in the code; drop what does not hold. If the user only asked for a review, report first and change later.
