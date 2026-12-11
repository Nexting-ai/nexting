import { open, seal, unwrap, wrap, type Identity } from './crypto.js';
import { OFFICIAL_PUSH_BUNDLE_ID, PUSH_EXCHANGE_TIMEOUT_MS, parsePushFrame, parsePushResult, pushAAD, pushFrame, pushScopeKey,
  type PushFrame, type PushRegistration, type PushResultState, type PushScope } from '../../../packages/bridge/cc-bridge/src/selfhost/push-protocol.js';

export type PushRequest = { op: 'register'; registration: PushRegistration } | { op: 'unregister' };

/** Only the app Nexting's gateway delivers to registers its token. A build
 * with another bundle identifier keeps local notifications only. */
export function shouldRegisterPush(bundleId: string): boolean { return bundleId === OFFICIAL_PUSH_BUNDLE_ID; }

/**
 * The phone's half of one push registration exchange (see push-protocol.ts).
 * The token is sealed with a secret only the bridge's identity key can open,
 * after the bridge proved it holds that key and this phone proved it holds
 * its registered device key.
 */
export class BrowserPushRegistration {
  private readonly secret = crypto.getRandomValues(new Uint8Array(32));
  private readonly expires: number;
  private stage: 'new' | 'challenge' | 'result' | 'done' | 'failed' = 'new';
  constructor(readonly scope: PushScope, private readonly identity: Identity, private readonly bridgePublicKey: string,
    private readonly request: PushRequest, private readonly now = Date.now) {
    pushScopeKey(scope);
    if (request.op === 'register' && request.registration.deviceId !== scope.senderDeviceId) throw new Error('Push registration is for another device');
    this.expires = this.now() + PUSH_EXCHANGE_TIMEOUT_MS;
  }
  private check(): void {
    if (this.stage === 'failed' || this.now() >= this.expires) { this.stage = 'failed'; throw new Error('Notification registration expired'); }
  }
  async begin(): Promise<PushFrame> {
    this.check();
    if (this.stage !== 'new') throw new Error('Notification registration already started');
    this.stage = 'challenge';
    return pushFrame('selfhost_push_begin', this.scope, await wrap(this.secret, this.bridgePublicKey, pushAAD(this.scope, 'begin-wrap')));
  }
  /** challenge -> the sealed register/unregister frame; result -> its state. */
  async receive(value: unknown): Promise<PushFrame | PushResultState> {
    try {
      this.check();
      const frame = parsePushFrame(value);
      if (pushScopeKey(frame) !== pushScopeKey(this.scope)) throw new Error('Wrong notification registration identity');
      if (frame.type === 'selfhost_push_challenge' && this.stage === 'challenge') {
        this.stage = 'result';
        const wrapped = await open(frame.payload, this.secret, pushAAD(this.scope, 'challenge'));
        const peerSecret = await unwrap(wrapped, this.identity, pushAAD(this.scope, 'peer-wrap'));
        this.check();
        const registering = this.request.op === 'register';
        const body = registering ? (this.request as { registration: PushRegistration }).registration : { deviceId: this.scope.senderDeviceId };
        const payload = await seal(JSON.stringify(body), peerSecret, pushAAD(this.scope, registering ? 'register' : 'unregister'));
        return pushFrame(registering ? 'selfhost_push_register' : 'selfhost_push_unregister', this.scope, payload);
      }
      if (frame.type !== 'selfhost_push_result' || this.stage !== 'result') throw new Error('Unexpected notification registration response');
      const state = parsePushResult(JSON.parse(await open(frame.payload, this.secret, pushAAD(this.scope, 'result'))));
      this.stage = 'done';
      return state;
    } catch (error) { this.stage = 'failed'; throw error; }
  }
}
