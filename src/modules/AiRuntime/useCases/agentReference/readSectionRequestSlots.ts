import { getSectionRangeFromPrompt } from './getSectionRangeFromPrompt';
import { readSectionNameSlots, type SectionCommandReading, type SectionNameSlots } from './readSectionNameSlots';

/** The name and new-name text of a section request that states one beat range, or null without one. */
export function readSectionRequestSlots(promptText: string, reading: SectionCommandReading): SectionNameSlots | null {
    const range = getSectionRangeFromPrompt(promptText);
    return range ? readSectionNameSlots(promptText, range, reading) : null;
}
