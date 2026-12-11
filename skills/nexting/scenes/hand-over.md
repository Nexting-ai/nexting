# Hand over a piece of work

For work with a clear edge that you can verify yourself afterwards. Prefer an agent that is strong at carrying out a defined change and has quota left.

Write the task with these parts:

- **Goal and why**: what should be true at the end, and what it is for.
- **Do not change**: files, interfaces and behaviour that must stay as they are.
- **Ruled out**: approaches already rejected, with the reason.
- **Done when**: checks the owner can run, and what you will check afterwards.
- **May touch**: the files or folders the change belongs in.

Ask the owner to hand back: result (done / partly / not done), each changed file in one line, which checks it ran and their outcome, and anything it is unsure of or could not verify.

Afterwards: read the diff, rerun the checks yourself, then report. You commit; the owner does not.
