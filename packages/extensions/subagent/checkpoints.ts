// Compatibility entry; implementation is owned by the native session layer.
export * from "@super-pi/coding-agent/internal/tasks/checkpoints";
import { CHECKPOINT_BYTES } from "@super-pi/coding-agent/internal/tasks/checkpoints";

export const CHECKPOINT_PLANNING = `Checkpoint storage holds up to ${CHECKPOINT_BYTES} bytes of completed context. Work continues when the snapshot fills. A partial snapshot can omit later effects. Verify the workspace before resuming and never replay completed operations.`;
