import {
    getExecutableAppActionGroundingRules,
    type getExecutableAppActionGroundingCatalog,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { type ActionPromptScope } from './promptScope';
import { readActionClause } from './readActionClause';
import { refuseUndeclaredTimePhrases } from './refuseUndeclaredTimePhrases';

type DeclaredTimeQualifierInput = {
    actionName: string;
    actionScope: ActionPromptScope;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    context: ProjectContext;
    prompt: string;
};

function getPlaceNames(context: ProjectContext): string[] {
    const sections = context.sections ?? [];
    const markers = context.markers ?? [];
    return [...sections, ...markers].map((place) => place.name);
}

/** The time guard for an action that declares the time phrases it can honour; null for any other action. */
export function groundDeclaredTimeQualifiers({
    actionName,
    actionScope,
    catalog,
    context,
    prompt,
}: DeclaredTimeQualifierInput): string | null {
    const declared = getExecutableAppActionGroundingRules(actionName)?.timeQualifiers;
    if (declared === undefined) {
        return null;
    }
    const clause = actionScope.actionClause ?? readActionClause({ prompt, actionScope, catalog });
    return refuseUndeclaredTimePhrases(declared, clause, getPlaceNames(context));
}
