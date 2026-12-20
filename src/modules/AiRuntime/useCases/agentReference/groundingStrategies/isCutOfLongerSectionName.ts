import { getLabeledSectionName } from './getLabeledSectionName';
import { normalizePromptText } from './normalizePromptText';

/**
 * Whether a section's full name begins with the label read to the clause end and goes on past it ("Build"
 * beside "Build and Solo"). A name cut at "and", "then" or a period is refused when a longer section name
 * begins with it, since the clause splitter may have cut that longer name short.
 */
export function isCutOfLongerSectionName(slotText: string, sections: readonly { name: string }[]): boolean {
    const label = normalizePromptText(getLabeledSectionName(slotText) ?? slotText);
    return sections.some((section) => normalizePromptText(section.name).startsWith(`${label} `));
}
