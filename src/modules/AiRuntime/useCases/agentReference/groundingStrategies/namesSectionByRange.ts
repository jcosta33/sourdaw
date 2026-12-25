import { getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

/** Whether the action names an existing section by the beat range it states, as a removal or rename does. */
export function namesSectionByRange(actionType: string): boolean {
    const kinds = getExecutableAppActionGroundingRules(actionType)?.valueRules.map((rule) => rule.kind) ?? [];
    return kinds.includes('section-reference') && kinds.includes('section-start-beat');
}
