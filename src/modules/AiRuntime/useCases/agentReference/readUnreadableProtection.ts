import { type ProjectContext } from '../../models/ProjectContext';
import { type ToolCallResult } from '../../transformers/toolCallParser';

import { getStatedNames } from './getStatedNames';
import { readExplicitProtections, type ProtectionReading } from './readExplicitProtections';
import { unreadHeldClauses } from './readUnreadHeldClauses';
import { refinementClauseReader } from './refinementClauseReader';

type RefinementClarification = { reason: string; questions: string[] };

/** The question a refinement asks for a clause it cannot read: an unread mark first, then an unread held state. */
function readRefinementClarification(
    prompt: string,
    context: ProjectContext,
    calls: readonly ToolCallResult[]
): RefinementClarification | null {
    const unreadMark = refinementClauseReader.unreadMark({ text: prompt, context, statedNames: getStatedNames(calls) });
    if (unreadMark !== null) {
        return { reason: unreadMark.reason, questions: [unreadMark.question] };
    }
    // A held-state clause the explicit reader cannot read is asked here, as the ordinary route refuses it:
    // an addition clause would otherwise read it as an instruction and a call would answer it.
    const unreadHeld = readExplicitProtections(prompt, context, { readsRestOfMix: false }).unreadHeldClauses;
    if (unreadHeld.length === 0) {
        return null;
    }
    return {
        reason: `${unreadHeldClauses.describeRefusal(unreadHeld)}, so the request needs clarifying`,
        questions: [`Which tracks should stay unchanged? ${unreadHeldClauses.describeRemedy()}`],
    };
}

/** Why a protection cannot be read, an unresolved reference before an unread held clause, or null when it reads. */
function describeUnreadableProtection(protections: ProtectionReading): string | null {
    if (protections.unresolved.length > 0) {
        const references = protections.unresolved.map((reference) => `"${reference}"`).join(', ');
        return `Protection names ${references}, which resolves to no track, clip, device or group, so the request is refused`;
    }
    if (protections.unreadHeldClauses.length > 0) {
        return `${unreadHeldClauses.describeRefusal(protections.unreadHeldClauses)}, so the request is refused. ${unreadHeldClauses.describeRemedy()}`;
    }
    return null;
}

export const unreadableProtection = {
    describe: describeUnreadableProtection,
    readRefinementClarification,
};
