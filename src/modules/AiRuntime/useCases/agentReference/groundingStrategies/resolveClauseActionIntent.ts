import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { findGappedIntentPhrase, type IntentPhraseGaps } from './findGappedIntentPhrase';
import { findReferencedIntentPhrase } from './findReferencedIntentPhrase';
import { getClauseIntentVocabulary, type CreationProposal } from './getClauseIntentVocabulary';
import { getCommandLeadInEnds } from './getCommandLeadInEnds';
import { getIntentPhraseIndex } from './getIntentPhraseIndex';
import { getStatedDecibelLevelForms } from './getStatedDecibelLevelForms';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { isGenericDeviceIntent } from './isGenericDeviceIntent';
import { isNegatedIntent } from './isNegatedIntent';
import { normalizePromptText } from './normalizePromptText';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type ClauseActionIntent = {
    actionType: string;
    index: number;
    phrase: string;
    /** Where the project reference a referenced level phrase acts on sits in the clause. */
    referenceSlot?: { start: number; end: number };
    /** The track kind noun written right before that reference, which the object it names must fit. */
    referenceKindNoun?: string;
};

/** The earliest place the phrase names its action: contiguously, or across one gap the clause admits. */
function findPhraseIndex(maskedText: string, phrase: string, gaps: IntentPhraseGaps): number {
    const contiguousIndex = getIntentPhraseIndex(maskedText, phrase);
    const gapped = findGappedIntentPhrase(maskedText, phrase, gaps);
    if (gapped === null || (contiguousIndex >= 0 && contiguousIndex <= gapped.index)) {
        return contiguousIndex;
    }
    return gapped.index;
}

function getCreationProposal(
    expectedActionType: string | undefined,
    proposedNames: readonly string[]
): CreationProposal | undefined {
    if (expectedActionType === undefined || proposedNames.length === 0) {
        return undefined;
    }
    return { actionType: expectedActionType, proposedNames };
}

function resolveOpeningClauseActionIntent(
    maskedText: string,
    catalog: GroundingCatalog,
    expectedActionType: string | undefined,
    proposedNames: readonly string[]
): ClauseActionIntent | null {
    const creationProposal = getCreationProposal(expectedActionType, proposedNames);
    if (!isExplicitCommandClause(maskedText, catalog, creationProposal)) {
        return null;
    }
    const statedLevelForms = getStatedDecibelLevelForms(maskedText);
    const matches = catalog
        .flatMap((entry) => {
            const vocabulary = getClauseIntentVocabulary(entry, statedLevelForms, creationProposal);
            const referencedMatches = vocabulary.referencedPhrases.map((phrase): ClauseActionIntent => {
                const referenced = findReferencedIntentPhrase(maskedText, phrase);
                return {
                    actionType: entry.actionType,
                    index: referenced?.index ?? -1,
                    phrase,
                    referenceSlot: referenced?.slot,
                    referenceKindNoun: referenced?.kindNoun,
                };
            });
            const phraseMatches = vocabulary.phrases.map((phrase): ClauseActionIntent => ({
                actionType: entry.actionType,
                index: findPhraseIndex(maskedText, phrase, vocabulary.gaps),
                phrase,
            }));
            return [...phraseMatches, ...referencedMatches];
        })
        .filter((match) => match.index >= 0 && !isNegatedIntent(maskedText, match.phrase, match.index))
        .sort((left, right) => {
            const genericDifference =
                Number(isGenericDeviceIntent(left.phrase)) - Number(isGenericDeviceIntent(right.phrase));
            if (genericDifference !== 0) {
                return genericDifference;
            }
            if (left.index !== right.index) {
                return left.index - right.index;
            }
            return normalizePromptText(right.phrase).length - normalizePromptText(left.phrase).length;
        });
    const first = matches[0];
    if (!first) {
        return null;
    }
    const second = matches[1];
    if (
        second &&
        second.index === first.index &&
        normalizePromptText(second.phrase).length === normalizePromptText(first.phrase).length &&
        second.actionType !== first.actionType
    ) {
        const normalizedPhrase = normalizePromptText(first.phrase);
        if (expectedActionType && (normalizedPhrase === 'delete' || normalizedPhrase === 'remove')) {
            const expectedMatch = matches.find(
                (match) =>
                    match.index === first.index &&
                    normalizePromptText(match.phrase).length === normalizedPhrase.length &&
                    match.actionType === expectedActionType
            );
            if (expectedMatch) {
                return expectedMatch;
            }
        }
        return null;
    }
    return first;
}

function shiftIntent(intent: ClauseActionIntent, offset: number): ClauseActionIntent {
    return {
        ...intent,
        index: intent.index + offset,
        referenceSlot: intent.referenceSlot && {
            start: intent.referenceSlot.start + offset,
            end: intent.referenceSlot.end + offset,
        },
    };
}

/**
 * The action a clause commands. A clause that opens on its range or on the subordinate clause of
 * another action ("From beat 16 to beat 32 remove ...", "After I add a section Intro remove ...")
 * commands the expected action from where that lead-in ends.
 */
export function resolveClauseActionIntent(
    maskedText: string,
    catalog: GroundingCatalog,
    expectedActionType?: string,
    proposedNames: readonly string[] = []
): ClauseActionIntent | null {
    const opening = resolveOpeningClauseActionIntent(maskedText, catalog, expectedActionType, proposedNames);
    if (opening || expectedActionType === undefined) {
        return opening;
    }
    for (const offset of getCommandLeadInEnds(maskedText)) {
        const intent = resolveOpeningClauseActionIntent(
            maskedText.slice(offset),
            catalog,
            expectedActionType,
            proposedNames
        );
        if (intent?.actionType === expectedActionType) {
            return shiftIntent(intent, offset);
        }
    }
    return null;
}
