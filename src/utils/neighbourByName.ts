/**
 * The entry one step along `entries` from the one called `name`, wrapping; a name that is not listed enters at
 * the near end.
 */
export function neighbourByName<TEntry extends { name: string }>(
    entries: readonly TEntry[],
    name: string,
    step: 1 | -1
): TEntry | undefined {
    const index = entries.findIndex((entry) => entry.name === name);
    if (index === -1) {
        return entries.at(step === 1 ? 0 : -1);
    }
    return entries[(index + step + entries.length) % entries.length];
}
