import type { Engine } from './client.js';

export type SessionRowIdentity = { engine: Engine; sourceDeviceId: string; sessionId: string };
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);

/** A path is shared by many conversations. Preserve the row's native identity;
 * only an absent source can inherit the authenticated connection's computer. */
export function sessionRowIdentity(engine: Engine, row: { sessionId?: unknown; sourceDeviceId?: unknown }, connectionSource?: unknown): SessionRowIdentity | undefined {
  const sourceDeviceId = row.sourceDeviceId === undefined ? connectionSource : row.sourceDeviceId;
  if (!identifier(row.sessionId) || !identifier(sourceDeviceId)) return undefined;
  return { engine, sourceDeviceId, sessionId: row.sessionId };
}

/** Metadata only: no HTML interpolation, new authority, or visible UI change. */
export function bindSessionRowIdentity(element: Pick<HTMLElement, 'setAttribute' | 'removeAttribute'>, identity: SessionRowIdentity | undefined): void {
  for (const name of ['data-engine', 'data-source-device-id', 'data-session-id']) element.removeAttribute(name);
  if (!identity) return;
  element.setAttribute('data-engine', identity.engine);
  element.setAttribute('data-source-device-id', identity.sourceDeviceId);
  element.setAttribute('data-session-id', identity.sessionId);
}
