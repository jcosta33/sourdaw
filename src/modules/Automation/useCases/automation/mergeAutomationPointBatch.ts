import { type AutomationPoint } from '../../models/Automation';

import { mergeAutomationPointBatchWithOrigins } from './mergeAutomationPointBatchWithOrigins';

export function mergeAutomationPointBatch(
    existing: readonly AutomationPoint[],
    incoming: readonly AutomationPoint[],
    mergeEpsilon: number,
    options?: { protectedIndices?: ReadonlySet<number> }
): AutomationPoint[] | null {
    return (
        mergeAutomationPointBatchWithOrigins(
            existing,
            existing.map(() => null),
            incoming,
            { mergeEpsilon, protectedIndices: options?.protectedIndices }
        )?.points ?? null
    );
}
