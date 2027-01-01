import { type AutomationPoint } from '../../models/Automation';

import { mergeAutomationPointBatchWithOrigins } from './mergeAutomationPointBatchWithOrigins';

export function mergeAutomationPointBatch(
    existing: readonly AutomationPoint[],
    incoming: readonly AutomationPoint[],
    mergeEpsilon: number
): AutomationPoint[] | null {
    return (
        mergeAutomationPointBatchWithOrigins(
            existing,
            existing.map(() => null),
            incoming,
            { mergeEpsilon, incomingOrigin: () => null }
        )?.points ?? null
    );
}
