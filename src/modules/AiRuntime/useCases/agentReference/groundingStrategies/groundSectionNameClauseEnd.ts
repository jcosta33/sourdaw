import {
    type getExecutableAppActionGroundingCatalog,
    type getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { getPromptClauses } from './getPromptClauses';
import { getSectionNameSlot } from './getSectionNameSlot';
import { getSectionNewNameFromPrompt } from './getSectionNewNameFromPrompt';
import { getValueMismatchReason } from './getValueMismatchReason';
import { isCutOfLongerSectionName } from './isCutOfLongerSectionName';
import { maskActionPrompt } from './maskActionPrompt';
import { maskProjectReferences } from './maskProjectReferences';
import { namesSectionByRange } from './namesSectionByRange';
import { resolveClauseActionIntent } from './resolveClauseActionIntent';
import { splitAttachedSourceClauses } from './splitAttachedSourceClauses';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type GroundingRules = NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>;

function startsNextCommandClause(input: {
    actionName: string;
    catalog: GroundingCatalog;
    context: ProjectContext;
    groundingRules: GroundingRules;
    prompt: string;
    scopeEnd: number;
}): boolean {
    const { actionName, catalog, context, groundingRules, prompt, scopeEnd } = input;
    const maskedPrompt = maskActionPrompt({
        actionName,
        prompt,
        context,
        masksProjectReferences: groundingRules.targetRules.length > 0,
    });
    const nextClause = splitAttachedSourceClauses(getPromptClauses(prompt, maskedPrompt), catalog).find(
        (clause) => clause.start >= scopeEnd
    );
    return (
        nextClause !== undefined &&
        resolveClauseActionIntent(
            maskProjectReferences(prompt, context).slice(nextClause.start, nextClause.end),
            catalog
        ) !== null
    );
}

function getRangeNamedSectionClauseEndReason(input: {
    actionName: string;
    catalog: GroundingCatalog;
    context: ProjectContext;
    groundingRules: GroundingRules;
    prompt: string;
    scopeEnd: number;
    scopeText: string;
}): string | null {
    const { actionName, catalog, context, groundingRules, prompt, scopeEnd, scopeText } = input;
    const slot = getSectionNameSlot(scopeText);
    if (slot?.readsToClauseEnd !== true) {
        return null;
    }
    if (isCutOfLongerSectionName(slot.text, context.sections ?? [])) {
        return getValueMismatchReason('name');
    }
    const startsCommand = startsNextCommandClause({
        actionName,
        catalog,
        context,
        groundingRules,
        prompt,
        scopeEnd,
    });
    return startsCommand ? null : getValueMismatchReason('name');
}

/**
 * The clause splitter cuts at a bare "and", "but", "then" or a period, so a name read to the clause end may be
 * only the front of a longer name ("Verse and Chorus", "St. Louis"). The name stands only when nothing
 * but closing punctuation follows the clause, or when no section's full name goes on past it and the next
 * clause is itself a command. The next clause is the one the action's own split cuts after the name.
 */
export function groundSectionNameClauseEnd(input: {
    actionName: string;
    catalog: GroundingCatalog;
    context: ProjectContext;
    groundingRules: GroundingRules;
    prompt: string;
    scopeStart: number | undefined;
    scopeText: string;
}): string | null {
    const { actionName, catalog, context, groundingRules, prompt, scopeStart, scopeText } = input;
    if (scopeStart === undefined) {
        return null;
    }
    const scopeEnd = scopeStart + scopeText.length;
    if (/^[\s.?!]*$/u.test(prompt.slice(scopeEnd))) {
        return null;
    }

    const sectionNewNameRule = groundingRules.valueRules.find((rule) => rule.kind === 'section-new-name');
    if (sectionNewNameRule === undefined && namesSectionByRange(actionName)) {
        return getRangeNamedSectionClauseEndReason({
            actionName,
            catalog,
            context,
            groundingRules,
            prompt,
            scopeEnd,
            scopeText,
        });
    }

    if (sectionNewNameRule !== undefined && getSectionNewNameFromPrompt(scopeText) !== null) {
        const startsCommand = startsNextCommandClause({
            actionName,
            catalog,
            context,
            groundingRules,
            prompt,
            scopeEnd,
        });
        return startsCommand ? null : getValueMismatchReason(sectionNewNameRule.argument);
    }

    return null;
}
