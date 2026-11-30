export interface LoginAttemptState {
  attempts: number;
  lockSeconds: number;
  newlyLocked: boolean;
}

export interface LoginAttemptStore {
  getLockSeconds(email: string): Promise<number>;
  recordFailure(email: string): Promise<LoginAttemptState>;
  reset(email: string): Promise<void>;
}