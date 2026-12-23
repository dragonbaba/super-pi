/** UTF-16 units, measured before allocating a delegated prompt. */
export const MAX_TASK_CHARS = 16 * 1024;
export const MAX_FIELD_CHARS = 1024;
export const MAX_ADDRESS_CHARS = 64;

// The native grant format bounds one request. Each pending call owns at most one batch.
export const HARD_MAX_TASKS = 256;
export const DEFAULT_PENDING_CALLS = 64;
export const MAX_LIVE_TASK_RECORDS = DEFAULT_PENDING_CALLS * HARD_MAX_TASKS;
