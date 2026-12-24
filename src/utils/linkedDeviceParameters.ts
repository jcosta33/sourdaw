/**
 * Parameters that set other parameters along with them: the engine derives the
 * others when it receives the one, so a project that saves only the one saves a
 * different sound from the one that was heard.
 */

type LinkedLaw = (value: number) => Readonly<Record<string, number>>;

/**
 * Gluten's Amount, as `GlutenEngine::set_param("amount")` computes it
 * (`crates/daw-dsp/src/gluten/engine.rs`). The ratio is not limited here: the
 * engine and the panel each limit it for the Diode.
 */
const glutenAmount: LinkedLaw = (value) => {
    const amount = Math.min(100, Math.max(0, value)) / 100;
    return { threshold: -5 - 35 * amount, ratio: 2 + 6 * amount };
};

const LINKED_LAWS: ReadonlyMap<string, ReadonlyMap<string, LinkedLaw>> = new Map([
    ['gluten', new Map([['amount', glutenAmount]])],
]);

/**
 * What an engine holds for `paramId` when a project saves no value for it: the
 * one a saved parameter sets along, or nothing when no saved parameter sets it.
 */
export function derivedDeviceParameterValue(
    deviceType: string,
    paramId: string,
    savedValues: Readonly<Record<string, number>>
): number | undefined {
    for (const [sourceId, law] of LINKED_LAWS.get(deviceType) ?? []) {
        const source = savedValues[sourceId];
        const derived = source === undefined ? undefined : law(source)[paramId];
        if (derived !== undefined) {
            return derived;
        }
    }
    return undefined;
}

/** The values `paramId` sets along with itself at `value`, in the order an engine takes them after it. */
export function linkedDeviceParameterValues(
    deviceType: string,
    paramId: string,
    value: number
): Readonly<Record<string, number>> {
    return LINKED_LAWS.get(deviceType)?.get(paramId)?.(value) ?? {};
}
