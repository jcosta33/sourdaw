import { type IntentResult } from '../../models/IntentResult';
import { type ProjectContext } from '../../models/ProjectContext';
import { describePendingActionConfirmation } from '../describePendingActionConfirmation';

export function describeChatConfirmation(input: {
    result: IntentResult;
    context: ProjectContext;
    prompt: string;
    refinedCardProtections: ReadonlyArray<{ id: string; name: string }>;
}) {
    const { result, context, prompt, refinedCardProtections } = input;
    return describePendingActionConfirmation({
        actions: result.actions,
        context,
        prompt,
        workflowCapabilityId: result.workflowCapabilityId,
        perceptualConstraints: result.protectionFacts?.perceptualConstraints,
        inheritedProtectedUnchanged: [
            refinedCardProtections,
            result.refinementProtectedUnchanged ?? [],
            result.groundingBasis?.protectedUnchanged ?? [],
            result.protectionFacts?.protectedUnchanged ?? [],
        ].flat(),
        keptDirectionActionIndexes: result.keptDirectionActionIndexes ?? [],
    });
}
