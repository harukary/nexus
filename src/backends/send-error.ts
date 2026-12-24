/** The adapter can establish that the native approval request is no longer available. */
export class ApprovalContextMissingError extends Error {
  constructor(public readonly requestKey: string) {
    super(`approval request context not found for key: ${requestKey}`);
    this.name = "ApprovalContextMissingError";
  }
}

/** A backend input was rejected before its message could be submitted. */
export class BackendMessageNotSentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BackendMessageNotSentError";
  }
}

/** Native submission was refused before accepting the input because its target changed. */
export class BackendTurnConflictError extends BackendMessageNotSentError {
  constructor(public readonly reason: "inactive" | "busy" | "changed", options?: ErrorOptions) {
    super(reason === "inactive" ? "no active turn to steer" : reason === "busy" ? "conversation already has active turn" : "active turn changed", options);
    this.name = "BackendTurnConflictError";
  }
}

/** A known native session cannot be resumed; the caller must choose a new execution generation. */
export class BackendSessionUnavailableError extends BackendMessageNotSentError {
  constructor(message:string,options?:ErrorOptions){
    super(message,options);
    this.name="BackendSessionUnavailableError";
  }
}
