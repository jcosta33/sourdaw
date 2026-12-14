import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { getMaskedInstructionEnd } from './getMaskedInstructionEnd';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type MaskedClause = AgentReferenceTextRange & { masked: string };

/**
 * Past the lines a clause ending on a colon introduces ("Turn down these tracks by 3 dB:\n- Bass\n-
 * Drums"), up to the first line that gives an instruction of its own.
 */
function extendOverListLines(prompt: string, maskedPrompt: string, end: number, catalog: GroundingCatalog): number {
    if (!prompt.slice(0, end).trimEnd().endsWith(':')) {
        return end;
    }
    let listEnd = end;
    for (const line of maskedPrompt.slice(end).matchAll(/[^\n]+/gu)) {
        if (resolveClauseActionIntent(line[0], catalog) !== null) {
            break;
        }
        listEnd = end + line.index + line[0].length;
    }
    return listEnd;
}

/**
 * The call's clause with every following clause that continues it rather than giving another
 * instruction: "add an EQ to Vocals and Keys" and "set Vocals volume to 75%, Drums to 60%" run whole.
 */
export function extendCompiledInstruction(input: {
    catalog: GroundingCatalog;
    clause: AgentReferenceTextRange;
    clauses: readonly MaskedClause[];
    maskedPrompt: string;
    negatedStarts?: ReadonlySet<number>;
    prompt: string;
}): AgentReferenceTextRange {
    const { catalog, clause, clauses, maskedPrompt, negatedStarts, prompt } = input;
    const end = Math.max(
        clause.end,
        getMaskedInstructionEnd({ maskedText: maskedPrompt, clauses, start: clause.start, catalog, negatedStarts })
    );
    return { start: clause.start, end: extendOverListLines(prompt, maskedPrompt, end, catalog) };
}
