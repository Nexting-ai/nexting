import { desktopI18n, type PlainDesktopMessageKey } from "../../../electron/shared/desktop-i18n";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import type { TodoItem } from "./task-model";

export default function TodoChecklist({ todos, language, showState = false }: {
  todos: readonly TodoItem[];
  language: Language;
  showState?: boolean;
}) {
  return (
    <ul className="task-panel__checklist">
      {todos.map((todo, index) => (
        <li key={index} data-status={todo.status}>
          <span className="task-panel__todo-mark" aria-hidden="true">
            {todo.status === "completed" ? (
              <Icon name="check" size={11} />
            ) : ["failed", "cancelled"].includes(todo.status) ? (
              <Icon name="close" size={10} />
            ) : !["pending", "in_progress"].includes(todo.status) ? (
              "?"
            ) : null}
          </span>
          {!showState && <span className="task-panel__todo-state">{todoStatusLabel(todo.status, language)}: </span>}
          <span className="task-panel__todo-content">{todo.content}</span>
          {showState && <small>{todoStatusLabel(todo.status, language)}</small>}
        </li>
      ))}
    </ul>
  );
}

function todoStatusLabel(status: string, language: Language): string {
  const labels: Partial<Record<string, PlainDesktopMessageKey>> = {
    "completed": "text.nextingAgentTaskSucceeded",
    "in_progress": "workspace.task.goalStatus.active",
    "pending": "workspace.task.todoStatus.pending",
    "failed": "diagnostics.check-error",
    "cancelled": "computer-link.delegate.cancelled",
  };
  const key = Object.hasOwn(labels, status) ? labels[status] : undefined;
  return desktopI18n(language).t(key ?? "network.opsUnknown");
}
