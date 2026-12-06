/**
 * The AI turn's public surface.
 *
 * Four modules, one contract:
 *
 *  - `./chat`               the streaming entry point (`chatStream`)
 *  - `./agent-loop`         the step loop, its options/result types
 *  - `./compaction-summary` when the loop compacts, and the summary call
 *  - `./model-images`       image payloads inside the model prompt
 *
 * Callers outside this folder import from here, never from a sibling module —
 * which is what keeps the split free to move again without a repo-wide rewrite.
 */

export { chatStream } from './chat';
export type { ChatStreamOptions, ChatCompactionOptions, ResumeState } from './chat';
export { resumeFingerprint } from './chat';
export { runAgentLoop, isAbort } from './agent-loop';
export type {
  RunAgentLoopOptions,
  AgentLoopResult,
  AgentLoopCheckpoint,
  StopReason,
} from './agent-loop';
export { generateCompactionSummary } from './compaction-summary';
export type {
  StepCompactionRequest,
  StepCompactionResult,
  GenerateCompactionSummaryOptions,
} from './compaction-summary';
export {
  toolResultOutputHasImage,
  sanitizeToolOutput,
  sanitizeToolResultImages,
  extractImagesFromParts,
  buildImageUserMessage,
} from './model-images';
