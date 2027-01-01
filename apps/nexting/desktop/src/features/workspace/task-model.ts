export type TodoItem = { content: string; status: string };
export type ScheduleNotice = {
  scheduleId: string;
  occurrenceAt: string;
  prompt: string;
  timely: boolean;
  sourceSessionId: string;
};
const noticeId = (notice: ScheduleNotice) =>
  `${notice.sourceSessionId ? notice.sourceSessionId + "/" : ""}${notice.scheduleId}@${notice.occurrenceAt}`;
export { noticeId };
