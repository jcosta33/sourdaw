import { type HostedToolPlanUsage } from '../../../models/HostedToolPlanUsage';

import type { ProviderStreamWriter } from './toolPlanningTypes';

export const providerReportedUsage = {
    record(providerSource: ProviderStreamWriter, usage: HostedToolPlanUsage): void {
        providerSource.push({
            type: 'usage',
            mode: 'final',
            usage: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cachedInputTokens: usage.cacheReadInputTokens,
                cacheWriteInputTokens: usage.cacheWriteInputTokens,
                reasoningTokens: usage.reasoningTokens,
            },
            provenance: 'provider-reported',
        });
    },
};
