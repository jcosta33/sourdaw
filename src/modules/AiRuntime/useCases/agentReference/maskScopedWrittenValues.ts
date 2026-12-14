import { type ProjectContext } from '../../models/ProjectContext';

import { type WrittenValueTarget } from './collectBatchWrittenValueTargets';
import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { maskWrittenValues } from './maskWrittenValues';

/**
 * Masks each written value only within its writing instruction's extended span when known,
 * falling back to whole-text masking for unplaced calls or bare `valueTexts` batches.
 */
export function maskScopedWrittenValues(input: {
    context: ProjectContext;
    extendRange: (range: AgentReferenceTextRange) => AgentReferenceTextRange;
    text: string;
    valueTexts: readonly string[];
    writtenValueTargets: readonly WrittenValueTarget[] | undefined;
}): string {
    const { context, extendRange, text, valueTexts, writtenValueTargets } = input;
    if (writtenValueTargets === undefined) {
        return maskWrittenValues(text, valueTexts, context);
    }
    return writtenValueTargets.reduce((current, { value, instruction }) => {
        if (instruction === undefined) {
            return maskWrittenValues(current, [value], context);
        }
        const { start, end } = extendRange(instruction);
        const maskedSlice = maskWrittenValues(current.slice(start, end), [value], context);
        return `${current.slice(0, start)}${maskedSlice}${current.slice(end)}`;
    }, text);
}
