import { type ArrangementSection } from './markerStore';

/**
 * The section sounding at a beat. A section holds its start beat and not its end beat, and of
 * overlapping sections the one that started latest wins.
 */
export function findSectionAtBeat(sections: readonly ArrangementSection[], beat: number): ArrangementSection | null {
    let found: ArrangementSection | null = null;
    for (const section of sections) {
        const holdsBeat = beat >= section.startBeat && beat < section.endBeat;
        if (holdsBeat && (found === null || section.startBeat > found.startBeat)) {
            found = section;
        }
    }
    return found;
}
