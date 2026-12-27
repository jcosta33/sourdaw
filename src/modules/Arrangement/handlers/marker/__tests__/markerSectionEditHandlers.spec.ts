import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../useCases/marker/markerOperations/renameMarker', () => ({
    renameMarker: vi.fn(),
}));

vi.mock('../../../useCases/marker/markerOperations/moveMarker', () => ({
    moveMarker: vi.fn(),
}));

vi.mock('../../../useCases/marker/sectionOperations/moveSection', () => ({
    moveSection: vi.fn(),
}));

vi.mock('../../../useCases/marker/sectionOperations/resizeSection', () => ({
    resizeSection: vi.fn(),
}));

vi.mock('../../../useCases/marker/sectionOperations/setSectionColor', () => ({
    setSectionColor: vi.fn(),
}));

vi.mock('../../../useCases/marker/sectionOperations/reorderSection', () => ({
    reorderSection: vi.fn(),
}));

vi.mock('../../../useCases/marker/sectionOperations/restoreSectionBeats', () => ({
    restoreSectionBeats: vi.fn(),
}));

vi.mock('../../../useCases/timelineQueries', () => ({
    getMarkerState: vi.fn(),
}));

import { moveMarker } from '../../../useCases/marker/markerOperations/moveMarker';
import { renameMarker } from '../../../useCases/marker/markerOperations/renameMarker';
import { moveSection } from '../../../useCases/marker/sectionOperations/moveSection';
import { reorderSection } from '../../../useCases/marker/sectionOperations/reorderSection';
import { resizeSection } from '../../../useCases/marker/sectionOperations/resizeSection';
import { restoreSectionBeats } from '../../../useCases/marker/sectionOperations/restoreSectionBeats';
import { setSectionColor } from '../../../useCases/marker/sectionOperations/setSectionColor';
import { getMarkerState } from '../../../useCases/timelineQueries';
import { handleMoveMarker } from '../handleMoveMarker';
import { handleMoveSection } from '../handleMoveSection';
import { handleRenameMarker } from '../handleRenameMarker';
import { handleReorderSection } from '../handleReorderSection';
import { handleResizeSection } from '../handleResizeSection';
import { handleRestoreSectionBeats } from '../handleRestoreSectionBeats';
import { handleSetSectionColor } from '../handleSetSectionColor';

const mockedGetMarkerState = vi.mocked(getMarkerState);

beforeEach(() => {
    vi.clearAllMocks();
});

describe('handleRenameMarker', () => {
    it('executes the rename', async () => {
        await handleRenameMarker.execute({ type: 'renameMarker', payload: { markerId: 'm1', name: 'Bridge' } });
        expect(renameMarker).toHaveBeenCalledWith('m1', 'Bridge');
    });

    it('inverts onto the captured prior name', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [{ id: 'm1', beat: 8, name: 'Chorus', color: '#f00' }],
            sections: [],
        });
        const { inverseAction, redoAction } = handleRenameMarker.describe({
            type: 'renameMarker',
            payload: { markerId: 'm1', name: 'Bridge' },
        });
        expect(inverseAction).toEqual({
            type: 'renameMarker',
            payload: { markerId: 'm1', name: 'Chorus', expectedName: 'Bridge' },
        });
        expect(redoAction).toEqual({
            type: 'renameMarker',
            payload: { markerId: 'm1', name: 'Bridge', expectedName: 'Chorus' },
        });
    });

    it('carries no inverse when the marker is gone', () => {
        mockedGetMarkerState.mockReturnValue({ markers: [], sections: [] });
        const { inverseAction } = handleRenameMarker.describe({
            type: 'renameMarker',
            payload: { markerId: 'm1', name: 'Bridge' },
        });
        expect(inverseAction).toBeNull();
    });
});

describe('handleMoveMarker', () => {
    it('declares canReportConflict', () => {
        expect(handleMoveMarker.canReportConflict).toBe(true);
    });

    it('executes the move', async () => {
        await handleMoveMarker.execute({ type: 'moveMarker', payload: { markerId: 'm1', beat: 15 } });
        expect(moveMarker).toHaveBeenCalledWith('m1', 15);
    });

    it('refuses with conflict when expectedBeat diverges from the live marker', async () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [{ id: 'm1', beat: 12, name: 'Intro', color: '#f00' }],
            sections: [],
        });
        const result = await handleMoveMarker.execute({
            type: 'moveMarker',
            payload: { markerId: 'm1', beat: 10, expectedBeat: 15 },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(moveMarker).not.toHaveBeenCalled();
    });

    it('inverts onto the captured prior beat with expectedBeat guards for undo and redo', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [{ id: 'm1', beat: 10, name: 'Intro', color: '#f00' }],
            sections: [],
        });
        const { inverseAction, redoAction } = handleMoveMarker.describe({
            type: 'moveMarker',
            payload: { markerId: 'm1', beat: 15 },
        });
        expect(inverseAction).toEqual({
            type: 'moveMarker',
            payload: { markerId: 'm1', beat: 10, expectedBeat: 15 },
        });
        expect(redoAction).toEqual({
            type: 'moveMarker',
            payload: { markerId: 'm1', beat: 15, expectedBeat: 10 },
        });
    });
});

describe('handleMoveSection', () => {
    it('declares canReportConflict', () => {
        expect(handleMoveSection.canReportConflict).toBe(true);
    });

    it('executes the move', async () => {
        await handleMoveSection.execute({ type: 'moveSection', payload: { sectionId: 's1', startBeat: 4 } });
        expect(moveSection).toHaveBeenCalledWith('s1', 4);
    });

    it('refuses with conflict when expectedStartBeat diverges from the live section', async () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [{ id: 's1', startBeat: 12, endBeat: 28, name: 'Verse', color: '#111' }],
        });
        const result = await handleMoveSection.execute({
            type: 'moveSection',
            payload: { sectionId: 's1', startBeat: 0, expectedStartBeat: 4 },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(moveSection).not.toHaveBeenCalled();
    });

    it('inverts onto the captured prior start with expectedStartBeat guards (duration is kept)', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [{ id: 's1', startBeat: 0, endBeat: 16, name: 'Verse', color: '#111' }],
        });
        const { inverseAction, redoAction } = handleMoveSection.describe({
            type: 'moveSection',
            payload: { sectionId: 's1', startBeat: 4 },
        });
        expect(inverseAction).toEqual({
            type: 'moveSection',
            payload: { sectionId: 's1', startBeat: 0, expectedStartBeat: 4 },
        });
        expect(redoAction).toEqual({
            type: 'moveSection',
            payload: { sectionId: 's1', startBeat: 4, expectedStartBeat: 0 },
        });
    });
});

describe('handleResizeSection', () => {
    it('executes the resize', async () => {
        await handleResizeSection.execute({
            type: 'resizeSection',
            payload: { sectionId: 's1', startBeat: 2, endBeat: 20 },
        });
        expect(resizeSection).toHaveBeenCalledWith('s1', 2, 20);
    });

    it('inverts onto an exact restore of the prior range with expected beat guards for undo and redo', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [
                { id: 's0', startBeat: 0, endBeat: 8, name: 'Intro', color: '#000' },
                { id: 's1', startBeat: 8.5, endBeat: 16.25, name: 'Verse', color: '#111' },
            ],
        });
        const { inverseAction, redoAction } = handleResizeSection.describe({
            type: 'resizeSection',
            payload: { sectionId: 's1', startBeat: 10, endBeat: 20 },
        });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 8.5,
                        endBeat: 16.25,
                        index: 1,
                        expectedStartBeat: 10,
                        expectedEndBeat: 20,
                    },
                ],
            },
        });
        expect(redoAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 10,
                        endBeat: 20,
                        index: 1,
                        expectedStartBeat: 8.5,
                        expectedEndBeat: 16.25,
                    },
                ],
            },
        });
    });

    it('uses the short section current duration when computing expected bounds for undo guards', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [{ id: 's1', startBeat: 0, endBeat: 2, name: 'Sting', color: '#111' }],
        });
        const { inverseAction, redoAction } = handleResizeSection.describe({
            type: 'resizeSection',
            payload: { sectionId: 's1', startBeat: -2, endBeat: 2 },
        });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 2,
                        index: 0,
                        expectedStartBeat: 0,
                        expectedEndBeat: 2,
                    },
                ],
            },
        });
        expect(redoAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 2,
                        index: 0,
                        expectedStartBeat: 0,
                        expectedEndBeat: 2,
                    },
                ],
            },
        });
    });

    it('uses the planned short section duration across consecutive resizeSection actions', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [{ id: 's1', startBeat: 0, endBeat: 2, name: 'Sting', color: '#111' }],
        });
        const resize1 = {
            type: 'resizeSection' as const,
            payload: { sectionId: 's1', startBeat: 0, endBeat: 3 },
        };
        const resize2 = {
            type: 'resizeSection' as const,
            payload: { sectionId: 's1', startBeat: -1, endBeat: 3 },
        };

        const { inverseAction, redoAction } = handleResizeSection.describe(resize2, {
            actions: [resize1, resize2],
            actionIndex: 1,
        });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 3,
                        index: 0,
                        expectedStartBeat: 0,
                        expectedEndBeat: 3,
                    },
                ],
            },
        });
        expect(redoAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 3,
                        index: 0,
                        expectedStartBeat: 0,
                        expectedEndBeat: 3,
                    },
                ],
            },
        });
    });
});

describe('handleRestoreSectionBeats', () => {
    const liveSections = [
        { id: 's1', startBeat: 0, endBeat: 8, name: 'Intro', color: '#111' },
        { id: 's2', startBeat: 8.5, endBeat: 16.25, name: 'Verse', color: '#222' },
    ];
    const describeRestore = (sectionIds: readonly string[]) =>
        handleRestoreSectionBeats.describe({
            type: 'restoreSectionBeats',
            payload: {
                sections: sectionIds.map((sectionId, index) => ({ sectionId, startBeat: 40, endBeat: 48, index })),
            },
        });

    it('declares canReportConflict', () => {
        expect(handleRestoreSectionBeats.canReportConflict).toBe(true);
    });

    it('only allows reapply after divergence when every section carries both expected bounds', () => {
        expect(
            handleRestoreSectionBeats.canReapplyAfterDivergence?.({
                type: 'restoreSectionBeats',
                payload: { sections: [] },
            })
        ).toBe(false);
        expect(
            handleRestoreSectionBeats.canReapplyAfterDivergence?.({
                type: 'restoreSectionBeats',
                payload: {
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 8,
                            index: 0,
                            expectedStartBeat: 0,
                            expectedEndBeat: 8,
                        },
                        { sectionId: 's2', startBeat: 8, endBeat: 16, index: 1 },
                    ],
                },
            })
        ).toBe(false);
        expect(
            handleRestoreSectionBeats.canReapplyAfterDivergence?.({
                type: 'restoreSectionBeats',
                payload: {
                    sections: [{ sectionId: 's1', startBeat: 0, endBeat: 8, index: 0, expectedStartBeat: 0 }],
                },
            })
        ).toBe(false);
        expect(
            handleRestoreSectionBeats.canReapplyAfterDivergence?.({
                type: 'restoreSectionBeats',
                payload: {
                    sections: [{ sectionId: 's1', startBeat: 0, endBeat: 8, index: 0, expectedEndBeat: 8 }],
                },
            })
        ).toBe(false);
        expect(
            handleRestoreSectionBeats.canReapplyAfterDivergence?.({
                type: 'restoreSectionBeats',
                payload: {
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 8,
                            index: 0,
                            expectedStartBeat: 0,
                            expectedEndBeat: 8,
                        },
                    ],
                },
            })
        ).toBe(true);
    });

    it('refuses with conflict when any expected section span diverges', async () => {
        mockedGetMarkerState.mockReturnValue({ markers: [], sections: liveSections });

        const result = await handleRestoreSectionBeats.execute({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 8,
                        index: 0,
                        expectedStartBeat: 0,
                        expectedEndBeat: 8,
                    },
                    {
                        sectionId: 's2',
                        startBeat: 16,
                        endBeat: 24,
                        index: 1,
                        expectedStartBeat: 8.5,
                        expectedEndBeat: 20,
                    },
                ],
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(restoreSectionBeats).not.toHaveBeenCalled();
    });

    it('inverts onto the current spans and list positions with expected guards, in payload order', () => {
        mockedGetMarkerState.mockReturnValue({ markers: [], sections: liveSections });

        const { inverseAction, redoAction } = describeRestore(['s2', 's1']);
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's2',
                        startBeat: 8.5,
                        endBeat: 16.25,
                        index: 1,
                        expectedStartBeat: 40,
                        expectedEndBeat: 48,
                    },
                    {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 8,
                        index: 0,
                        expectedStartBeat: 40,
                        expectedEndBeat: 48,
                    },
                ],
            },
        });
        expect(redoAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's2',
                        startBeat: 40,
                        endBeat: 48,
                        index: 0,
                        expectedStartBeat: 8.5,
                        expectedEndBeat: 16.25,
                    },
                    {
                        sectionId: 's1',
                        startBeat: 40,
                        endBeat: 48,
                        index: 1,
                        expectedStartBeat: 0,
                        expectedEndBeat: 8,
                    },
                ],
            },
        });
    });

    it('leaves a section that no longer exists out of the inverse', () => {
        mockedGetMarkerState.mockReturnValue({ markers: [], sections: liveSections });

        expect(describeRestore(['gone', 's2']).inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's2',
                        startBeat: 8.5,
                        endBeat: 16.25,
                        index: 1,
                        expectedStartBeat: 40,
                        expectedEndBeat: 48,
                    },
                ],
            },
        });
    });

    it('carries no inverse when none of the sections exist', () => {
        mockedGetMarkerState.mockReturnValue({ markers: [], sections: liveSections });

        expect(describeRestore(['gone']).inverseAction).toBeNull();
    });
});

describe('handleSetSectionColor', () => {
    it('executes the recolour', async () => {
        await handleSetSectionColor.execute({ type: 'setSectionColor', payload: { sectionId: 's1', color: '#222' } });
        expect(setSectionColor).toHaveBeenCalledWith('s1', '#222');
    });

    it('inverts onto the captured prior color', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [{ id: 's1', startBeat: 0, endBeat: 16, name: 'Verse', color: '#111' }],
        });
        const { inverseAction, redoAction } = handleSetSectionColor.describe({
            type: 'setSectionColor',
            payload: { sectionId: 's1', color: '#222' },
        });
        expect(inverseAction).toEqual({
            type: 'setSectionColor',
            payload: { sectionId: 's1', color: '#111', expectedColor: '#222' },
        });
        expect(redoAction).toEqual({
            type: 'setSectionColor',
            payload: { sectionId: 's1', color: '#222', expectedColor: '#111' },
        });
    });
});

describe('handleReorderSection', () => {
    const contiguousSections = [
        { id: 's1', startBeat: 0, endBeat: 16, name: 'Intro', color: '#111' },
        { id: 's2', startBeat: 16, endBeat: 32, name: 'Verse', color: '#222' },
    ];

    it('executes the reorder', async () => {
        await handleReorderSection.execute({
            type: 'reorderSection',
            payload: { sectionId: 's1', direction: 'right' },
        });
        expect(reorderSection).toHaveBeenCalledWith('s1', 'right');
    });

    it('inverts a contiguous swap onto both sections’ exact pre-reorder beats', () => {
        mockedGetMarkerState.mockReturnValue({ markers: [], sections: contiguousSections });
        const { inverseAction, redoAction } = handleReorderSection.describe({
            type: 'reorderSection',
            payload: { sectionId: 's1', direction: 'right' },
        });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 16,
                        index: 0,
                        expectedStartBeat: 16,
                        expectedEndBeat: 32,
                    },
                    {
                        sectionId: 's2',
                        startBeat: 16,
                        endBeat: 32,
                        index: 1,
                        expectedStartBeat: 0,
                        expectedEndBeat: 16,
                    },
                ],
            },
        });
        expect(redoAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 16,
                        endBeat: 32,
                        index: 1,
                        expectedStartBeat: 0,
                        expectedEndBeat: 16,
                    },
                    {
                        sectionId: 's2',
                        startBeat: 0,
                        endBeat: 16,
                        index: 0,
                        expectedStartBeat: 16,
                        expectedEndBeat: 32,
                    },
                ],
            },
        });
    });

    it('inverts a gap reorder onto both sections’ exact pre-reorder beats — the gap survives undo', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [
                { id: 's1', startBeat: 0, endBeat: 16, name: 'Intro', color: '#111' },
                { id: 's2', startBeat: 24, endBeat: 40, name: 'Verse', color: '#222' },
            ],
        });
        const { inverseAction } = handleReorderSection.describe({
            type: 'reorderSection',
            payload: { sectionId: 's1', direction: 'right' },
        });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 16,
                        index: 0,
                        expectedStartBeat: 16,
                        expectedEndBeat: 32,
                    },
                    {
                        sectionId: 's2',
                        startBeat: 24,
                        endBeat: 40,
                        index: 1,
                        expectedStartBeat: 0,
                        expectedEndBeat: 16,
                    },
                ],
            },
        });
    });

    it('inverts a float-inexact adjacent pair onto exact fractional beats', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [
                { id: 's1', startBeat: 0.1, endBeat: 16.3, name: 'Intro', color: '#111' },
                { id: 's2', startBeat: 16.3, endBeat: 32.5, name: 'Verse', color: '#222' },
            ],
        });
        const { inverseAction } = handleReorderSection.describe({
            type: 'reorderSection',
            payload: { sectionId: 's1', direction: 'right' },
        });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's1',
                        startBeat: 0.1,
                        endBeat: 16.3,
                        index: 0,
                        expectedStartBeat: 0.1 + (32.5 - 16.3),
                        expectedEndBeat: 0.1 + (32.5 - 16.3) + (16.3 - 0.1),
                    },
                    {
                        sectionId: 's2',
                        startBeat: 16.3,
                        endBeat: 32.5,
                        index: 1,
                        expectedStartBeat: 0.1,
                        expectedEndBeat: 0.1 + (32.5 - 16.3),
                    },
                ],
            },
        });
    });

    it('inverts a left reorder onto each section’s pre-reorder slot, neighbor first in the list', () => {
        mockedGetMarkerState.mockReturnValue({ markers: [], sections: contiguousSections });
        const { inverseAction } = handleReorderSection.describe({
            type: 'reorderSection',
            payload: { sectionId: 's2', direction: 'left' },
        });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 's2',
                        startBeat: 16,
                        endBeat: 32,
                        index: 1,
                        expectedStartBeat: 0,
                        expectedEndBeat: 16,
                    },
                    {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 16,
                        index: 0,
                        expectedStartBeat: 16,
                        expectedEndBeat: 32,
                    },
                ],
            },
        });
    });

    it('carries no inverse when either section is gone', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [{ id: 's1', startBeat: 0, endBeat: 16, name: 'Intro', color: '#111' }],
        });
        const { inverseAction } = handleReorderSection.describe({
            type: 'reorderSection',
            payload: { sectionId: 's1', direction: 'right' },
        });
        expect(inverseAction).toBeNull();
    });

    it('validates boundaries and expectedNeighborId in song order for an out-of-order 2-section list', async () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [
                { id: 'verse', startBeat: 16, endBeat: 32, name: 'Verse', color: '#222' },
                { id: 'intro', startBeat: 0, endBeat: 16, name: 'Intro', color: '#111' },
            ],
        });

        const introLeft = {
            type: 'reorderSection' as const,
            payload: { sectionId: 'intro', direction: 'left' as const },
        };
        const verseRight = {
            type: 'reorderSection' as const,
            payload: { sectionId: 'verse', direction: 'right' as const },
        };
        const introRightVerse = {
            type: 'reorderSection' as const,
            payload: { sectionId: 'intro', direction: 'right' as const, expectedNeighborId: 'verse' },
        };
        const verseLeftIntro = {
            type: 'reorderSection' as const,
            payload: { sectionId: 'verse', direction: 'left' as const, expectedNeighborId: 'intro' },
        };

        expect(handleReorderSection.validate?.(introLeft, { actions: [introLeft], actionIndex: 0 })).toBe(false);
        expect(handleReorderSection.validate?.(verseRight, { actions: [verseRight], actionIndex: 0 })).toBe(false);
        expect(handleReorderSection.validate?.(introRightVerse, { actions: [introRightVerse], actionIndex: 0 })).toBe(
            true
        );
        expect(handleReorderSection.validate?.(verseLeftIntro, { actions: [verseLeftIntro], actionIndex: 0 })).toBe(
            true
        );

        const conflict = await handleReorderSection.execute({
            type: 'reorderSection',
            payload: { sectionId: 'intro', direction: 'right', expectedNeighborId: 'wrong' },
        });
        expect(conflict).toEqual({ status: 'conflict' });
        expect(reorderSection).not.toHaveBeenCalled();

        await handleReorderSection.execute({
            type: 'reorderSection',
            payload: { sectionId: 'intro', direction: 'right', expectedNeighborId: 'verse' },
        });
        expect(reorderSection).toHaveBeenCalledWith('intro', 'right');
    });

    it('checks song-order neighbor in validate/execute and preserves real stored slots in describe for a 3-section out-of-order list', async () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [
                { id: 'a', startBeat: 0, endBeat: 16, name: 'A', color: '#111' },
                { id: 'c', startBeat: 32, endBeat: 48, name: 'C', color: '#333' },
                { id: 'b', startBeat: 16, endBeat: 32, name: 'B', color: '#222' },
            ],
        });

        // List-order neighbor C must be rejected; song-order neighbor B must be accepted.
        const aRightC = {
            type: 'reorderSection' as const,
            payload: { sectionId: 'a', direction: 'right' as const, expectedNeighborId: 'c' },
        };
        const aRightB = {
            type: 'reorderSection' as const,
            payload: { sectionId: 'a', direction: 'right' as const, expectedNeighborId: 'b' },
        };
        expect(handleReorderSection.validate?.(aRightC, { actions: [aRightC], actionIndex: 0 })).toBe(false);
        expect(handleReorderSection.validate?.(aRightB, { actions: [aRightB], actionIndex: 0 })).toBe(true);

        const conflict = await handleReorderSection.execute({
            type: 'reorderSection',
            payload: { sectionId: 'a', direction: 'right', expectedNeighborId: 'c' },
        });
        expect(conflict).toEqual({ status: 'conflict' });
        expect(reorderSection).not.toHaveBeenCalled();

        const { inverseAction, redoAction } = handleReorderSection.describe({
            type: 'reorderSection',
            payload: { sectionId: 'a', direction: 'right' },
        });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 'a',
                        startBeat: 0,
                        endBeat: 16,
                        index: 0,
                        expectedStartBeat: 16,
                        expectedEndBeat: 32,
                    },
                    {
                        sectionId: 'b',
                        startBeat: 16,
                        endBeat: 32,
                        index: 2,
                        expectedStartBeat: 0,
                        expectedEndBeat: 16,
                    },
                ],
            },
        });
        expect(redoAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 'a',
                        startBeat: 16,
                        endBeat: 32,
                        index: 2,
                        expectedStartBeat: 0,
                        expectedEndBeat: 16,
                    },
                    {
                        sectionId: 'b',
                        startBeat: 0,
                        endBeat: 16,
                        index: 0,
                        expectedStartBeat: 16,
                        expectedEndBeat: 32,
                    },
                ],
            },
        });
    });

    it('preserves gaps in describe inverse and redo when sections are out of creation order', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [
                { id: 'verse', startBeat: 24, endBeat: 40, name: 'Verse', color: '#222' },
                { id: 'intro', startBeat: 0, endBeat: 16, name: 'Intro', color: '#111' },
            ],
        });

        const { inverseAction, redoAction } = handleReorderSection.describe({
            type: 'reorderSection',
            payload: { sectionId: 'intro', direction: 'right' },
        });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 'intro',
                        startBeat: 0,
                        endBeat: 16,
                        index: 1,
                        expectedStartBeat: 16,
                        expectedEndBeat: 32,
                    },
                    {
                        sectionId: 'verse',
                        startBeat: 24,
                        endBeat: 40,
                        index: 0,
                        expectedStartBeat: 0,
                        expectedEndBeat: 16,
                    },
                ],
            },
        });
        expect(redoAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 'intro',
                        startBeat: 16,
                        endBeat: 32,
                        index: 0,
                        expectedStartBeat: 0,
                        expectedEndBeat: 16,
                    },
                    {
                        sectionId: 'verse',
                        startBeat: 0,
                        endBeat: 16,
                        index: 1,
                        expectedStartBeat: 24,
                        expectedEndBeat: 40,
                    },
                ],
            },
        });
    });

    it('plans consecutive out-of-order reorderSection actions using song order', () => {
        mockedGetMarkerState.mockReturnValue({
            markers: [],
            sections: [
                { id: 'a', startBeat: 0, endBeat: 16, name: 'A', color: '#111' },
                { id: 'c', startBeat: 32, endBeat: 48, name: 'C', color: '#333' },
                { id: 'b', startBeat: 16, endBeat: 32, name: 'B', color: '#222' },
            ],
        });

        const actions = [
            { type: 'reorderSection' as const, payload: { sectionId: 'a', direction: 'right' as const } },
            {
                type: 'reorderSection' as const,
                payload: { sectionId: 'a', direction: 'right' as const, expectedNeighborId: 'c' },
            },
        ];

        // After swapping A(0..16, slot 0) with B(16..32, slot 2), A is at 16..32 (slot 2)
        // and its song-order right neighbor is C(32..48, slot 1).
        expect(handleReorderSection.validate?.(actions[1]!, { actions, actionIndex: 1 })).toBe(true);
        const { inverseAction } = handleReorderSection.describe(actions[1]!, { actions, actionIndex: 1 });
        expect(inverseAction).toEqual({
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 'a',
                        startBeat: 16,
                        endBeat: 32,
                        index: 2,
                        expectedStartBeat: 32,
                        expectedEndBeat: 48,
                    },
                    {
                        sectionId: 'c',
                        startBeat: 32,
                        endBeat: 48,
                        index: 1,
                        expectedStartBeat: 16,
                        expectedEndBeat: 32,
                    },
                ],
            },
        });
    });
});
