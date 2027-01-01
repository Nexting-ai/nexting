const attentionKeys = {
  approval: "workspace.mission.ask.approval",
  question: "workspace.mission.ask.question",
  attention: "workspace.mission.ask.attention",
  decision: "workspace.events.decide",
  unread: "workspace.sidebar.statusCompletedUnread",
  failure: "workspace.sidebar.statusFailedUnread",
} as const;

export type Signals = { running?: boolean; attention?: keyof typeof attentionKeys };
