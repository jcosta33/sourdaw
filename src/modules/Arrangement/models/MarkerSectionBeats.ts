import { type ArrangementSection } from './Marker';

export type SectionBeats = { sectionId: string; startBeat: number; endBeat: number; index: number };

export type SectionReorderResolution = {
    index: number;
    targetIndex: number;
    current: ArrangementSection;
    neighbor: ArrangementSection;
};

type SectionSpan = { startBeat: number; endBeat: number };

const MIN_SECTION_DURATION = 4;

export function resolveSectionReorderPair(
    sections: readonly ArrangementSection[],
    sectionId: string,
    direction: 'left' | 'right'
): SectionReorderResolution | null {
    const ordered = sections
        .map((section, index) => ({ section, index }))
        .sort((a, b) => a.section.startBeat - b.section.startBeat || a.index - b.index);

    const orderedIndex = ordered.findIndex((entry) => entry.section.id === sectionId);
    if (orderedIndex < 0) {
        return null;
    }

    const orderedTargetIndex = direction === 'left' ? orderedIndex - 1 : orderedIndex + 1;
    const currentEntry = ordered[orderedIndex];
    const neighborEntry = ordered[orderedTargetIndex];
    if (!currentEntry || !neighborEntry) {
        return null;
    }

    return {
        index: currentEntry.index,
        targetIndex: neighborEntry.index,
        current: currentEntry.section,
        neighbor: neighborEntry.section,
    };
}

export function clampMarkerBeat(beat: number): number {
    return Math.max(0, beat);
}

export function clampSectionStartBeat(startBeat: number): number {
    return Math.max(0, startBeat);
}

export function getMinResizedSectionDuration(currentDuration: number): number {
    return Math.min(MIN_SECTION_DURATION, Math.max(0, currentDuration));
}

export function computeResizedSectionSpan(
    startBeat: number,
    endBeat: number,
    currentDuration: number = MIN_SECTION_DURATION
): SectionSpan {
    const clampedStart = Math.max(0, startBeat);
    const minDuration = getMinResizedSectionDuration(currentDuration);
    return { startBeat: clampedStart, endBeat: Math.max(clampedStart + minDuration, endBeat) };
}

export function computeReorderedSectionPair(
    current: SectionSpan,
    neighbor: SectionSpan,
    direction: 'left' | 'right'
): { current: SectionSpan; neighbor: SectionSpan } {
    const currentDuration = current.endBeat - current.startBeat;
    const neighborDuration = neighbor.endBeat - neighbor.startBeat;

    if (direction === 'left') {
        const newCurrentStart = neighbor.startBeat;
        const newNeighborStart = newCurrentStart + currentDuration;
        return {
            current: { startBeat: newCurrentStart, endBeat: newCurrentStart + currentDuration },
            neighbor: { startBeat: newNeighborStart, endBeat: newNeighborStart + neighborDuration },
        };
    }

    const newNeighborStart = current.startBeat;
    const newCurrentStart = newNeighborStart + neighborDuration;
    return {
        current: { startBeat: newCurrentStart, endBeat: newCurrentStart + currentDuration },
        neighbor: { startBeat: newNeighborStart, endBeat: newNeighborStart + neighborDuration },
    };
}

/**
 * Restores each named section to its exact recorded beat span and, when the
 * document still allows it, its recorded list position. Applies no clamp or
 * minimum length.
 */
export function applyRestoredSectionBeats(
    sections: readonly ArrangementSection[],
    restorations: ReadonlyArray<SectionBeats>
): ArrangementSection[] | null {
    const namedSectionIds = new Set(restorations.map((restoration) => restoration.sectionId));
    const restorationBySectionId = new Map(
        restorations.map((restoration) => [restoration.sectionId, restoration] as const)
    );
    const liveIndexBySectionId = new Map(sections.map((section, index) => [section.id, index] as const));

    // One inverse records distinct slots; a duplicate (never produced today)
    // pins the later claimant to its live slot so the slot stays single-claimed.
    const pinnedToLiveSlot = new Set<string>();
    const seenRecordedSlots = new Set<number>();
    for (const restoration of restorations) {
        if (seenRecordedSlots.has(restoration.index)) {
            pinnedToLiveSlot.add(restoration.sectionId);
        }
        seenRecordedSlots.add(restoration.index);
    }

    // Whether a section leaves its live position for its recorded one: the
    // recorded slot must be held by a named restoration that vacates it in
    // turn, so admission follows the occupants until the swap closes. An
    // unnamed occupant, a missing or out-of-range slot, or an occupant that
    // stays refuses the whole chain back to the section that started it.
    function vacatesLiveSlot(sectionId: string, chain: ReadonlySet<string>): boolean {
        if (chain.has(sectionId)) {
            return true;
        }
        const restoration = restorationBySectionId.get(sectionId);
        if (restoration === undefined || pinnedToLiveSlot.has(sectionId)) {
            return false;
        }
        const occupant = sections[restoration.index];
        if (occupant === undefined || occupant.id === sectionId || !namedSectionIds.has(occupant.id)) {
            return false;
        }
        return vacatesLiveSlot(occupant.id, new Set(chain).add(sectionId));
    }

    const restoredBySlot = new Map<number, ArrangementSection>();
    for (const restoration of restorations) {
        const liveIndex = liveIndexBySectionId.get(restoration.sectionId);
        if (liveIndex === undefined) {
            continue;
        }
        const slot = vacatesLiveSlot(restoration.sectionId, new Set()) ? restoration.index : liveIndex;
        const live = sections[liveIndex];
        if (!live) {
            continue;
        }
        restoredBySlot.set(slot, { ...live, startBeat: restoration.startBeat, endBeat: restoration.endBeat });
    }
    if (restoredBySlot.size === 0) {
        return null;
    }
    return sections.map((section, index) => restoredBySlot.get(index) ?? section);
}
