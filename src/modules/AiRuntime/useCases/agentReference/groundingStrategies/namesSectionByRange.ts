import { getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

/** Whether the action names an existing section by the beat range it states and takes no new name, as a removal does. */
export function namesSectionByRange(actionType: string): boolean {
    const kinds = getExecutableAppActionGroundingRules(actionType)?.valueRules.map((rule) => rule.kind) ?? [];
    return (
        kinds.includes('section-reference') &&
        kinds.includes('section-start-beat') &&
        !kinds.includes('section-new-name')
    );
}
