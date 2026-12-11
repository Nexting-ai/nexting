/** Called once after a phone-created task's first turn ends. Desktop indexes
 * the shared rollout as a viewer; success must never release the send runner. */
export function registerNewCodexSessionInSidebar(
  threadId: string,
  phoneCreatedThreads: Set<string>,
  register: (threadId: string) => boolean,
): false {
  phoneCreatedThreads.add(threadId);
  try {
    register(threadId);
  } catch {
    // Desktop availability cannot break continued phone conversation.
  }
  return false;
}
