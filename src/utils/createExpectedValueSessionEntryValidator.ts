import { type AppAction, type HandlerSessionActionEntry } from './handlerContract';

export type ExpectedValueSessionEntryLeg<Target, Value> = {
    readonly target: Target;
    readonly value: Value;
    readonly expected: Value | undefined;
};

type ExpectedValueSessionEntryValidatorConfig<Target, Value> = {
    /** Returns the normalized target, written/restored value, and guard of one leg, or null for foreign legs. */
    readonly readLeg: (action: AppAction | null | undefined) => ExpectedValueSessionEntryLeg<Target, Value> | null;
    /** Maps the forward value to what `describe` wrote on redo and guarded on inverse. Defaults to identity. */
    readonly normalizeWritten?: (value: Value) => Value;
    /** Compares two state values. Defaults to `Object.is`. */
    readonly sameValue?: (a: Value, b: Value) => boolean;
};

/**
 * Validates an entry recorded by `createExpectedValueHandler`. A null inverse is genuine only without
 * a redo. Otherwise the inverse and redo must share the forward target, carry guards, and invert the
 * forward's written value (restoring the value the inverse restores). Forward guard presence is left
 * alone because `describe` emits guarded legs for guarded and unguarded forwards alike.
 */
export function createExpectedValueSessionEntryValidator<Target, Value>(
    config: ExpectedValueSessionEntryValidatorConfig<Target, Value>
): (entry: HandlerSessionActionEntry) => boolean {
    const normalizeWritten = config.normalizeWritten ?? ((value: Value): Value => value);
    const sameValue = config.sameValue ?? ((left: Value, right: Value): boolean => Object.is(left, right));

    function hasMatchingLegs(
        forward: ExpectedValueSessionEntryLeg<Target, Value>,
        inverse: ExpectedValueSessionEntryLeg<Target, Value>,
        redo: ExpectedValueSessionEntryLeg<Target, Value>
    ): boolean {
        if (inverse.expected === undefined || redo.expected === undefined) {
            return false;
        }
        if (!Object.is(inverse.target, forward.target) || !Object.is(redo.target, forward.target)) {
            return false;
        }
        const written = normalizeWritten(forward.value);
        return (
            sameValue(inverse.expected, written) &&
            sameValue(redo.value, written) &&
            sameValue(inverse.value, redo.expected)
        );
    }

    return (entry: HandlerSessionActionEntry): boolean => {
        const forward = config.readLeg(entry.action);
        if (forward === null) {
            return false;
        }
        if (entry.inverseAction === null) {
            return entry.redoAction === undefined;
        }
        const inverse = config.readLeg(entry.inverseAction);
        const redo = config.readLeg(entry.redoAction);
        if (inverse === null || redo === null) {
            return false;
        }
        return hasMatchingLegs(forward, inverse, redo);
    };
}
