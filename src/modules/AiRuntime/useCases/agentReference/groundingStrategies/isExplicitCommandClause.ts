import {
    getExecutableAppActionGroundingRules,
    type getExecutableAppActionGroundingCatalog,
} from '#/modules/Command/useCases';

import { findGappedIntentPhrase, type IntentPhraseGaps } from './findGappedIntentPhrase';
import { findReferencedIntentPhrase } from './findReferencedIntentPhrase';
import { getClauseIntentVocabulary, type CreationProposal } from './getClauseIntentVocabulary';
import { getPoliteCommandPrefixLength } from './getPoliteCommandPrefixLength';
import { getStatedDecibelLevelForms } from './getStatedDecibelLevelForms';
import { normalizePromptText } from './normalizePromptText';
import { stripSectionRangeLeadIn } from './stripSectionRangeLeadIn';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

function describesRatherThanCommands(suffix: string): boolean {
    return /^(?:is|means|seems|sounds|was|were)\b/u.test(suffix);
}

function startsWithPhrase(commandText: string, phrase: string): boolean {
    const normalizedPhrase = normalizePromptText(phrase);
    if (commandText === normalizedPhrase) {
        return true;
    }
    if (!commandText.startsWith(`${normalizedPhrase} `)) {
        return false;
    }
    return !describesRatherThanCommands(commandText.slice(normalizedPhrase.length).trim());
}

function startsWithGappedPhrase(commandSource: string, phrase: string, gaps: IntentPhraseGaps): boolean {
    const gapped = findGappedIntentPhrase(commandSource, phrase, gaps);
    if (gapped === null || gapped.index !== 0) {
        return false;
    }
    return !describesRatherThanCommands(normalizePromptText(commandSource.slice(gapped.end)));
}

function stripPoliteCommandPrefix(text: string): string {
    return text.slice(getPoliteCommandPrefixLength(text)).trim();
}

function namesSectionByRange(actionType: string): boolean {
    const kinds = getExecutableAppActionGroundingRules(actionType)?.valueRules.map((rule) => rule.kind) ?? [];
    return kinds.includes('section-reference') && kinds.includes('section-start-beat');
}

/** Whether the text after a leading beat range opens on the command of an action that names an existing section by it. */
function startsWithSectionRangeCommand(rangeRemainder: string, catalog: GroundingCatalog): boolean {
    const remainderText = normalizePromptText(rangeRemainder);
    return catalog.some(
        (entry) =>
            namesSectionByRange(entry.actionType) &&
            entry.intentPhrases.some((phrase) => startsWithPhrase(remainderText, phrase))
    );
}

export function isExplicitCommandClause(
    maskedText: string,
    catalog: GroundingCatalog,
    creationProposal?: CreationProposal
): boolean {
    const commandSource = stripPoliteCommandPrefix(maskedText);
    if (/^["'“”‘’]/u.test(commandSource)) {
        return false;
    }
    const rangeRemainder = stripSectionRangeLeadIn(commandSource);
    if (rangeRemainder !== null && startsWithSectionRangeCommand(rangeRemainder, catalog)) {
        return true;
    }
    const commandText = normalizePromptText(commandSource);
    if (commandText.startsWith('make ')) {
        return true;
    }
    if (catalog.some((entry) => entry.intentPhrases.some((phrase) => startsWithPhrase(commandText, phrase)))) {
        return true;
    }
    const statedLevelForms = getStatedDecibelLevelForms(commandSource);
    return catalog.some((entry) => {
        const vocabulary = getClauseIntentVocabulary(entry, statedLevelForms, creationProposal);
        if (!vocabulary.statesDeclaredLevel && vocabulary.gaps.proposedNames.length === 0) {
            return false;
        }
        return (
            vocabulary.phrases.some(
                (phrase) =>
                    startsWithPhrase(commandText, phrase) ||
                    startsWithGappedPhrase(commandSource, phrase, vocabulary.gaps)
            ) || vocabulary.referencedPhrases.some((phrase) => findReferencedIntentPhrase(maskedText, phrase) !== null)
        );
    });
}
