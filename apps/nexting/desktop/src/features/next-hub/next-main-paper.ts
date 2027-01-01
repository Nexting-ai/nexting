type Tool = { callId?: string; tool: string; status: string; params?: { content?: string }; result?: string };
export type MainMessage = {
  id: string; role: string; content: string; toolCalls?: Tool[];
  created_at?: string; replyTo?: string; proactive?: boolean; agentTaskId?: string;
  turnStatus?: string; error?: string;
  attachments?: { url: string; filename?: string; mediaType?: string }[];
};
export type MainPage = { messages: MainMessage[]; cursor?: string; hasMore: boolean };
