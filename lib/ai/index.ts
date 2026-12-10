/**
 * The AI turn's public surface.
 *
 * Callers outside this folder import from here, never from a sibling module —
 * which is what keeps the split free to move again without a repo-wide rewrite.
 *
 *  - `./chat`               the streaming entry point (`chatStream`)
 *  - `./agent-loop`         the step loop, its options/result types
 *  - `./compaction-summary` when the loop compacts, and the summary call
 *  - `./image-capability`   what a turn can consume, and which tools that hides
 *  - `./wire-profile`       where each protocol can carry a tool-produced image
 *  - `./prompt-images`      the one projection every prompt goes through
 *  - `./image-support`      what a turn can consume, and the OCR describer behind it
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
  canConsumeImages,
  filterToolsByImageCapability,
  visionEnabled,
} from './image-capability';
export type { ImageCapability, ImageDescription, ImagePayload } from './image-capability';
export { toolImagePlacement } from './wire-profile';
export type { ToolImagePlacement } from './wire-profile';
export { projectPromptImages } from './prompt-images';
export type {
  ImageProjectionContext,
  PromptImageSource,
} from './prompt-images';
export { isOcrAvailable, resolveImageSupport } from './image-support';
export type { ResolvedImageSupport } from './image-support';
