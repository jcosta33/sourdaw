/**
 * A container key for a value that has no class to stand for it. The token names the
 * registrar that fills it, so reading it unfilled can say where the fill belongs. The
 * value type exists at compile time only.
 */
export class DependencyToken<TValue> {
    declare private readonly value: TValue;

    constructor(
        readonly name: string,
        readonly registrar: string
    ) {}
}

export function createDependencyToken<TValue>(name: string, registrar: string): DependencyToken<TValue> {
    return new DependencyToken<TValue>(name, registrar);
}
