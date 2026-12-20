export type AutomationParameterTarget = {
    trackId: string;
    parameterTargetId: string;
};

export type AutomationParameterRangeResolver = (
    input: AutomationParameterTarget
) => { minValue: number; maxValue: number } | null;
export type AutomationParameterUnavailableReasonResolver = (input: AutomationParameterTarget) => string | null;

let registeredResolver: AutomationParameterRangeResolver | null = null;
let registeredUnavailableReasonResolver: AutomationParameterUnavailableReasonResolver | null = null;

/** Stores the implementation; a later fill replaces an earlier one. */
export function setAutomationParameterRangeResolver(
    resolver: AutomationParameterRangeResolver,
    unavailableReasonResolver: AutomationParameterUnavailableReasonResolver
): void {
    registeredResolver = resolver;
    registeredUnavailableReasonResolver = unavailableReasonResolver;
}

/**
 * The registered resolver. Reading before registration throws; a resolver that
 * answers `null` for a parameter with no declared range stays a real answer.
 */
export const automationParameterRangePort = {
    read(): AutomationParameterRangeResolver {
        if (registeredResolver === null) {
            throw new Error(
                'automationParameterRangePort.read: the automation parameter range resolver is not registered; call setAutomationParameterRangeResolver() from #/app/bootstrap (bootstrap does this)'
            );
        }
        return registeredResolver;
    },
};

/** The explicit owner-authored reason for a target that cannot be automated. */
export const automationParameterUnavailableReasonPort = {
    read(): AutomationParameterUnavailableReasonResolver {
        if (registeredUnavailableReasonResolver === null) {
            throw new Error(
                'automationParameterUnavailableReasonPort.read: the automation unavailable-reason resolver is not registered; call setAutomationParameterRangeResolver() from #/app/bootstrap'
            );
        }
        return registeredUnavailableReasonResolver;
    },
};
