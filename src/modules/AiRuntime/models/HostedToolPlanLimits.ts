/**
 * Default of the `maxModelOutputTokens` resource limit for tool planning. Multi-action DAW
 * plans (several tool calls per turn) can outgrow a couple thousand tokens; 8192 stays well
 * under every current hosted model's documented output ceiling while giving the planner enough
 * room that a legitimate plan is never cut mid-call.
 *
 * This is not the value a request carries: the compiled provider request that admits a
 * tool-planning attempt reads the configured limit, and wire requests across Anthropic,
 * OpenAI-compatible and WebLLM derive their output token limit from what that request
 * admitted. A separate constant could drift from the admitted ceiling.
 */
export const TOOL_PLAN_MAX_OUTPUT_TOKENS = 8192;
