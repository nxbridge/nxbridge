export class BridgeError extends Error {
  constructor(public code: string, message: string) { super(message); this.name = 'BridgeError'; }
}

export class DeliveryError extends BridgeError {
  constructor(code: string, message: string, public uncertain = false) { super(code, message); }
}


export class RuntimeRecoveryHold extends DeliveryError {
  readonly phase = 'prepare';
}

const pendingSessionObservations=new Set(['history_read_unverified','restart_profile_pending_tail','claude_session_unverified']);

export function sessionObservationPending(code:string|undefined):boolean{return pendingSessionObservations.has(code??'');}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
