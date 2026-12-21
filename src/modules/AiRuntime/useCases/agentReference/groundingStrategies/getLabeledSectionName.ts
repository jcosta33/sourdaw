/** The text after a leading "named" or "called" label in a section name slot, or null without one. */
export function getLabeledSectionName(slot: string): string | null {
    return /^(?:named|called)\s+(.+)$/iu.exec(slot)?.[1] ?? null;
}
