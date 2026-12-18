import { getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

/** The arguments a command names what it creates or renames with. */
const NAME_ARGUMENTS: ReadonlySet<string> = new Set(['name', 'newName', 'label']);

/** Value-rule kinds that point at an object that already exists, so they carry no new name. */
const REFERENCE_KINDS: ReadonlySet<string> = new Set(['marker-reference', 'section-reference']);

/**
 * Whether the command takes a name or label argument, read from the command's own grounding rules rather
 * than a list kept here. Only such a command can own the quotation after "named", "called" or "titled":
 * for any other command the quoted words are free text that may carry a chord request.
 */
export function takesNameArgument(actionType: string): boolean {
    const rules = getExecutableAppActionGroundingRules(actionType);
    return (rules?.valueRules ?? []).some(
        (rule) => NAME_ARGUMENTS.has(rule.argument) && !REFERENCE_KINDS.has(rule.kind)
    );
}
