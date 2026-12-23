import { expect } from 'vitest';

import { markerStore, scratchPadStore } from '#/modules/Arrangement/stores';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

const MARKER_A = { id: 'marker-conflict-a', beat: 8, name: 'Verse', color: 'oklch(0.40 0.08 70)' };
const SECTION_A = {
    id: 'section-conflict-a',
    startBeat: 0,
    endBeat: 16,
    name: 'Intro',
    color: 'oklch(0.38 0.08 260)',
};
const SECTION_B = {
    id: 'section-conflict-b',
    startBeat: 16,
    endBeat: 32,
    name: 'Verse',
    color: 'oklch(0.38 0.08 150)',
};
const SECTION_C = {
    id: 'section-conflict-c',
    startBeat: 32,
    endBeat: 48,
    name: 'Chorus',
    color: 'oklch(0.38 0.08 30)',
};

const PAD_A = { id: 'pad-conflict-a', startBeat: 0, endBeat: 8, name: 'Pad A', color: '#111111', order: 0 };
const PAD_B = { id: 'pad-conflict-b', startBeat: 8, endBeat: 16, name: 'Pad B', color: '#222222', order: 1 };

function createMarkerScratchPadFixture(
    title: string,
    actionType: Slice1DivergedFixture['actionType'],
    seed: {
        readonly markers?: readonly (typeof MARKER_A)[];
        readonly sections?: readonly (typeof SECTION_A)[];
        readonly padSections?: readonly (typeof PAD_A)[];
    },
    action: NonNullable<Slice1DivergedFixture['divergedAction']>
): Slice1DivergedFixture {
    let savedMarkers: typeof markerStore.value = null;
    let savedPad: typeof scratchPadStore.value = null;
    let seededMarkers: typeof markerStore.value = null;
    let seededPad: typeof scratchPadStore.value = null;
    return {
        title,
        actionType,
        createDivergedAction: () => {
            savedMarkers = markerStore.value ? structuredClone(markerStore.value) : null;
            savedPad = scratchPadStore.value ? structuredClone(scratchPadStore.value) : null;
            const markers = seed.markers ?? [MARKER_A];
            const sections = seed.sections ?? [SECTION_A, SECTION_B];
            const padSections = seed.padSections ?? [PAD_A, PAD_B];
            markerStore.set({
                markers: structuredClone([...markers]),
                sections: structuredClone([...sections]),
            });
            scratchPadStore.set({
                sections: structuredClone([...padSections]),
            });
            seededMarkers = structuredClone(markerStore.value);
            seededPad = structuredClone(scratchPadStore.value);
            return action;
        },
        verifyRefusalNonEffects: () => {
            expect(markerStore.value).toEqual(seededMarkers);
            expect(scratchPadStore.value).toEqual(seededPad);
        },
        cleanup: () => {
            if (savedMarkers) {
                markerStore.set(savedMarkers);
            } else {
                markerStore.clear();
            }
            if (savedPad) {
                scratchPadStore.set(savedPad);
            } else {
                scratchPadStore.clear();
            }
            savedMarkers = null;
            savedPad = null;
            seededMarkers = null;
            seededPad = null;
        },
    };
}

export const MARKER_SCRATCH_PAD_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createMarkerScratchPadFixture(
        'addMarker refuses when expectedAbsent marker id already exists',
        'addMarker',
        {},
        {
            type: 'addMarker',
            payload: {
                beat: 8,
                name: 'Verse',
                markerId: MARKER_A.id,
                color: MARKER_A.color,
                expectedAbsent: true,
            },
        }
    ),
    createMarkerScratchPadFixture(
        'addSection refuses when expectedAbsent section id already exists',
        'addSection',
        {},
        {
            type: 'addSection',
            payload: {
                startBeat: 0,
                endBeat: 16,
                name: 'Intro',
                sectionId: SECTION_A.id,
                color: SECTION_A.color,
                expectedAbsent: true,
            },
        }
    ),
    createMarkerScratchPadFixture(
        'removeMarker refuses when expected marker state diverges',
        'removeMarker',
        {},
        {
            type: 'removeMarker',
            payload: {
                markerId: MARKER_A.id,
                expectedBeat: 12,
                expectedName: MARKER_A.name,
                expectedColor: MARKER_A.color,
            },
        }
    ),
    createMarkerScratchPadFixture(
        'removeSection refuses when expected section state diverges',
        'removeSection',
        {},
        {
            type: 'removeSection',
            payload: {
                sectionId: SECTION_A.id,
                expectedStartBeat: SECTION_A.startBeat,
                expectedEndBeat: 24,
                expectedName: SECTION_A.name,
                expectedColor: SECTION_A.color,
            },
        }
    ),
    createMarkerScratchPadFixture(
        'renameMarker refuses when expectedName diverges',
        'renameMarker',
        {},
        {
            type: 'renameMarker',
            payload: { markerId: MARKER_A.id, name: 'Bridge', expectedName: 'Pre-Chorus' },
        }
    ),
    createMarkerScratchPadFixture(
        'renameSection refuses when expectedName diverges',
        'renameSection',
        {},
        {
            type: 'renameSection',
            payload: { sectionId: SECTION_A.id, name: 'Bridge', expectedName: 'Pre-Chorus' },
        }
    ),
    createMarkerScratchPadFixture(
        'reorderSection refuses when expectedNeighborId diverges',
        'reorderSection',
        { sections: [SECTION_A, SECTION_C, SECTION_B] },
        {
            type: 'reorderSection',
            payload: { sectionId: SECTION_A.id, direction: 'right', expectedNeighborId: SECTION_B.id },
        }
    ),
    createMarkerScratchPadFixture(
        'resizeSection refuses when expected bounds diverge',
        'resizeSection',
        {},
        {
            type: 'resizeSection',
            payload: {
                sectionId: SECTION_A.id,
                startBeat: 4,
                endBeat: 12,
                expectedStartBeat: 0,
                expectedEndBeat: 24,
            },
        }
    ),
    createMarkerScratchPadFixture(
        'setMarkerColor refuses when expectedColor diverges',
        'setMarkerColor',
        {},
        {
            type: 'setMarkerColor',
            payload: { markerId: MARKER_A.id, color: '#ffffff', expectedColor: '#000000' },
        }
    ),
    createMarkerScratchPadFixture(
        'setSectionColor refuses when expectedColor diverges',
        'setSectionColor',
        {},
        {
            type: 'setSectionColor',
            payload: { sectionId: SECTION_A.id, color: '#ffffff', expectedColor: '#000000' },
        }
    ),
    createMarkerScratchPadFixture(
        'clearScratchPad refuses when expectedSections diverges',
        'clearScratchPad',
        {},
        {
            type: 'clearScratchPad',
            payload: { expectedSections: [PAD_A] },
        }
    ),
    createMarkerScratchPadFixture(
        'commitScratchPad refuses when expectedSections diverges',
        'commitScratchPad',
        {},
        {
            type: 'commitScratchPad',
            payload: { expectedSections: [PAD_A], expectedMarkerSections: [SECTION_A, SECTION_B] },
        }
    ),
    createMarkerScratchPadFixture(
        'commitScratchPad refuses when expectedMarkerSections diverges',
        'commitScratchPad',
        {},
        {
            type: 'commitScratchPad',
            payload: { expectedSections: [PAD_A, PAD_B], expectedMarkerSections: [SECTION_A] },
        }
    ),
    createMarkerScratchPadFixture(
        'removeScratchPadSection refuses when expectedSections diverges',
        'removeScratchPadSection',
        {},
        {
            type: 'removeScratchPadSection',
            payload: { sectionId: PAD_A.id, expectedSections: [PAD_A] },
        }
    ),
    createMarkerScratchPadFixture(
        'renameScratchPadSection refuses when expectedSections diverges',
        'renameScratchPadSection',
        {},
        {
            type: 'renameScratchPadSection',
            payload: { sectionId: PAD_A.id, name: 'Hook', expectedSections: [PAD_A] },
        }
    ),
    createMarkerScratchPadFixture(
        'reorderScratchPadSection refuses when expectedSections diverges',
        'reorderScratchPadSection',
        {},
        {
            type: 'reorderScratchPadSection',
            payload: { sectionId: PAD_A.id, direction: 'right', expectedSections: [PAD_A] },
        }
    ),
    createMarkerScratchPadFixture(
        'setScratchPadSectionColor refuses when expectedSections diverges',
        'setScratchPadSectionColor',
        {},
        {
            type: 'setScratchPadSectionColor',
            payload: { sectionId: PAD_A.id, color: '#ffffff', expectedSections: [PAD_A] },
        }
    ),
];
