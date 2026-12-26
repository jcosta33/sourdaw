import { executeUserAppAction } from '#/modules/Command/useCases';

import { markerStore } from '../../stores/markerStore';

export function rehearseSection(sectionId: string, loop: boolean): void {
    void executeUserAppAction({ type: 'rehearseSection', payload: { sectionId, loop } });
}

export function setSectionColor(sectionId: string, color: string): void {
    void executeUserAppAction({ type: 'setSectionColor', payload: { sectionId, color } });
}

export function reorderSection(sectionId: string, direction: 'left' | 'right'): void {
    void executeUserAppAction({ type: 'reorderSection', payload: { sectionId, direction } });
}

/** An empty name changes nothing. */
export function renameSection(sectionId: string, name: string): void {
    const trimmed = name.trim();
    if (trimmed) {
        void executeUserAppAction({ type: 'renameSection', payload: { sectionId, name: trimmed } });
    }
}

export function dragSectionTo(sectionId: string, startBeat: number): void {
    void executeUserAppAction({ type: 'moveSection', payload: { sectionId, startBeat } });
}

export function resizeSectionTo(sectionId: string, startBeat: number, endBeat: number): void {
    void executeUserAppAction({ type: 'resizeSection', payload: { sectionId, startBeat, endBeat } });
}

/** Where the section starts in the project now, which the last render may not show yet. */
export function readSectionStart(sectionId: string): number | null {
    return markerStore.value?.sections.find((section) => section.id === sectionId)?.startBeat ?? null;
}

/** Whether the project still has the section on those beats. */
export function isSectionAt(sectionId: string, startBeat: number, endBeat: number): boolean {
    const stored = markerStore.value?.sections.find((section) => section.id === sectionId);
    return stored !== undefined && stored.startBeat === startBeat && stored.endBeat === endBeat;
}

/** Resolves true once the section starts on the beat; a refused action leaves it false. */
export async function moveSectionTo(sectionId: string, startBeat: number): Promise<boolean> {
    await executeUserAppAction({ type: 'moveSection', payload: { sectionId, startBeat } });
    return readSectionStart(sectionId) === startBeat;
}

/** Resolves true once the section is gone; a refused action leaves it false. */
export async function removeSectionById(sectionId: string): Promise<boolean> {
    await executeUserAppAction({ type: 'removeSection', payload: { sectionId } });
    return readSectionStart(sectionId) === null;
}
