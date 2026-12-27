import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import {
    type CumulativePreview,
    type RetainedCommandSet,
    type RetainedCompilation,
} from '../../models/RetainedCompilation';

import { type ExecutedRead } from './contracts';

type PreviewCompilation = Extract<RetainedCompilation, { kind: 'preview' }>;

function withCumulative(preview: PreviewCompilation, cumulative?: CumulativePreview): PreviewCompilation {
    return cumulative === undefined ? preview : { ...preview, cumulative };
}

function retainedCompilationOf(executed: ExecutedRead, retainable: RetainedCommandSet): RetainedCompilation {
    const { briefChangeLines, composedBrief, mixIntent, mixAlternatives, constraintReading } = executed;
    if (briefChangeLines && composedBrief && mixIntent) {
        const compiled: Extract<RetainedCompilation, { kind: 'brief' }> = {
            kind: 'brief',
            ...retainable,
            changeLines: briefChangeLines,
            brief: composedBrief,
            mixIntent,
        };
        if (mixAlternatives !== undefined) {
            compiled.mixAlternatives = mixAlternatives;
        }
        if (constraintReading !== undefined) {
            compiled.constraintReading = constraintReading;
        }
        return compiled;
    }
    if (executed.measuredPreview !== undefined && executed.measuredPreview !== null) {
        const { measuredPreview, cumulative } = executed;
        return withCumulative({ kind: 'preview', ...retainable, measuredPreview }, cumulative);
    }
    if (executed.recipe !== undefined && executed.recipe !== null) {
        return { kind: 'recipe', ...retainable, recipe: executed.recipe, metricRecipe: executed.metricRecipe };
    }
    return { kind: 'transform', ...retainable };
}

export function retainExecutedCompilations(
    executedReads: readonly ExecutedRead[],
    turnReceipts: readonly ApplicationToolReceipt[],
    retainedCompilations: Map<string, RetainedCompilation>
): void {
    for (const [index, executed] of executedReads.entries()) {
        const admitted = turnReceipts[index];
        if (
            executed.commands === null ||
            admitted?.status !== 'success' ||
            admitted.revision === null ||
            admitted.callId !== executed.receipt.callId ||
            (executed.composedBrief !== undefined &&
                executed.composedBrief !== null &&
                (executed.mixIntent === undefined || executed.mixIntent === null))
        ) {
            continue;
        }
        retainedCompilations.set(
            admitted.callId,
            retainedCompilationOf(executed, {
                callId: admitted.callId,
                revision: admitted.revision,
                commands: executed.commands,
            })
        );
    }
}
