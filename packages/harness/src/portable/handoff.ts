// How much of a session's context a hand-over carries, and where its brief came from.

export type CodexBriefSource =
  | "provided_zero"
  | "pre_cached_turn_end"
  | "cheap_mini"
  | "cold_frontier_on_demand";

export type ContextHandoffReliability = "self_contained" | "verified_brief" | "unreliable";

export type ContextHandoffMetadata = Readonly<{
  reliability: ContextHandoffReliability;
  briefSource?: CodexBriefSource;
  briefGenerationCostTokens?: number;
  isSelfLocating?: boolean;
}>;
