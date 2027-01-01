/**
 * Token usage a hosted provider reported for one tool-planning request. Each field is
 * `null` when the provider's response carried no figure for it — a cache write, for
 * instance, is Anthropic-only and stays `null` for every other provider.
 *
 * Kept with the models because the rejected-tool error carries the shape too and only use
 * cases may reach into repositories; the tool-plan module re-exports it so existing adapter
 * imports keep resolving.
 */
export type HostedToolPlanUsage = {
    /** Total billed input, including provider-reported cache reads and cache creation. */
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadInputTokens: number | null;
    cacheWriteInputTokens: number | null;
    /** Thinking tokens the provider billed as output; only the Anthropic dialect reports them. */
    reasoningTokens: number | null;
};
