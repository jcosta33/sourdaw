/**
 * Plain notice naming qualities a whole-mix request asked for when the mixing recipe catalog has no
 * recipe for them, or `null` when every requested quality is covered or none was unmatched.
 */
export function describeUnmatchedMixQualities(qualities: readonly string[]): string | null {
    if (qualities.length === 0) {
        return null;
    }
    const quoted = qualities.map((quality) => `"${quality}"`);
    const [first] = quoted;
    if (quoted.length === 1 && first !== undefined) {
        return `No recipe for ${first}: nothing was planned for it.`;
    }
    const last = quoted.at(-1) ?? '';
    const listed = `${quoted.slice(0, -1).join(', ')} and ${last}`;
    return `No recipe for ${listed}: nothing was planned for them.`;
}
