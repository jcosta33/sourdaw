import { getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

/** The value kinds whose argument is a name or label the request writes, which a quoted string may be. */
const NAME_VALUE_KINDS: ReadonlySet<string> = new Set([
    'text-after-connector',
    'text-after-keyword-if-present',
    'string-literal',
    'marker-name',
    'section-name',
    'section-new-name',
]);

/** Whether an action takes a name or label argument, read from its descriptor's value rules. */
export function takesNameOrLabel(actionName: string): boolean {
    return (getExecutableAppActionGroundingRules(actionName)?.valueRules ?? []).some((rule) =>
        NAME_VALUE_KINDS.has(rule.kind)
    );
}
