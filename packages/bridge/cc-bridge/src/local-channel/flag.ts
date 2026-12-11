/**
 * Dark-launch gate for the local engine channel. The Mac app bundles this
 * bridge from the working tree, so without a gate the channel would ship to
 * users with the next Mac release — before user consent and the shell Agent
 * tools exist. Only an explicit development opt-in turns it on.
 */
export function engineChannelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NEXTING_ENGINE_CHANNEL === "1";
}
