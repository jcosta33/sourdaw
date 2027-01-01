/**
 * Transformer: tool-call parsing contracts.
 *
 * Strict all-or-nothing planning parsing is implemented separately; this module is the stable
 * import path for its contracts.
 */

export { parseToolPlanningOutcome, type ToolCallResult, type ToolPlanningOutcome } from './strictToolPlanningParser';
