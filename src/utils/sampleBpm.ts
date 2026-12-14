declare const bpmBrand: unique symbol;

/** A sample's source tempo in quarter notes per minute. */
export type Bpm = number & { readonly [bpmBrand]: true };

const MIN_BPM = 20;
const MAX_BPM = 400;

export function toBpm(value: unknown): Bpm | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_BPM || value > MAX_BPM) {
        return undefined;
    }
    return value as Bpm;
}
