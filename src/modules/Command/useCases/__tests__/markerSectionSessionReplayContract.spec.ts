import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { markerStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';

import { internalReplayOwnerValidationByActionType } from '../../models/InternalReplayOwnerValidation';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';

import type { HandlerSessionActionEntry } from '#/utils/handlerContract';

const INTRO = { id: 's1', name: 'Intro', color: '#111111', startBeat: 0, endBeat: 16 };
const VERSE = { id: 's2', name: 'Verse', color: '#222222', startBeat: 20, endBeat: 32 };
const MARKER = { id: 'm1', name: 'Drop', color: '#ff0000', beat: 4.5 };

function validateMalformedEntry(
    validate: ((entry: HandlerSessionActionEntry) => boolean) | undefined,
    entry: unknown
): boolean | undefined {
    return validate?.(entry as HandlerSessionActionEntry);
}

describe('marker and section session replay contracts and validation', () => {
    beforeEach(() => {
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        markerStore.set({ markers: [MARKER], sections: [INTRO, VERSE] });
    });

    afterEach(() => {
        clearHandlerRegistry();
        markerStore.set({ markers: [], sections: [] });
    });

    it('registers restoreSectionBeats as required internal replay and registers all 5 replay contracts', () => {
        expect(internalReplayOwnerValidationByActionType.restoreSectionBeats).toBe('required');

        const contracts = getInternalUndoSessionReplayContracts();
        const getContract = (actionType: string) => contracts.find((contract) => contract.actionType === actionType);

        expect(getContract('moveMarker')).toMatchObject({ role: 'forward', operationVersion: 1 });
        expect(getContract('moveSection')).toMatchObject({ role: 'forward', operationVersion: 1 });
        expect(getContract('resizeSection')).toMatchObject({ role: 'forward', operationVersion: 1 });
        expect(getContract('reorderSection')).toMatchObject({ role: 'forward', operationVersion: 1 });
        expect(getContract('restoreSectionBeats')).toMatchObject({ role: 'internal-replay', operationVersion: 1 });
        for (const actionType of [
            'moveMarker',
            'moveSection',
            'resizeSection',
            'reorderSection',
            'restoreSectionBeats',
        ] as const) {
            expect(typeof getContract(actionType)?.validateEntry).toBe('function');
        }
    });

    describe('restoreSectionBeats argument validation', () => {
        const validate = getArrangementHandlers().restoreSectionBeats.validateSessionActionArguments;

        it('accepts valid guarded single- and multi-section payloads', () => {
            expect(
                validate?.({
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 16,
                            index: 0,
                            expectedStartBeat: 4,
                            expectedEndBeat: 12,
                        },
                    ],
                })
            ).toBe(true);
            expect(
                validate?.({
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 16,
                            index: 0,
                            expectedStartBeat: 12,
                            expectedEndBeat: 28,
                        },
                        {
                            sectionId: 's2',
                            startBeat: 20,
                            endBeat: 32,
                            index: 1,
                            expectedStartBeat: 0,
                            expectedEndBeat: 12,
                        },
                    ],
                })
            ).toBe(true);
        });

        it.each([
            { name: 'null payload', payload: null },
            { name: 'extra top-level key', payload: { sections: [], extra: true } },
            { name: 'empty sections array', payload: { sections: [] } },
            { name: 'non-array sections', payload: { sections: {} } },
            {
                name: 'sparse sections array',
                payload: (() => {
                    const arr: unknown[] = [];
                    arr[1] = {
                        sectionId: 's1',
                        startBeat: 0,
                        endBeat: 16,
                        index: 0,
                        expectedStartBeat: 4,
                        expectedEndBeat: 12,
                    };
                    return { sections: arr };
                })(),
            },
            {
                name: 'extra item key',
                payload: {
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 16,
                            index: 0,
                            expectedStartBeat: 4,
                            expectedEndBeat: 12,
                            extra: 1,
                        },
                    ],
                },
            },
            {
                name: 'missing expectedStartBeat',
                payload: {
                    sections: [{ sectionId: 's1', startBeat: 0, endBeat: 16, index: 0, expectedEndBeat: 12 }],
                },
            },
            {
                name: 'missing expectedEndBeat',
                payload: {
                    sections: [{ sectionId: 's1', startBeat: 0, endBeat: 16, index: 0, expectedStartBeat: 4 }],
                },
            },
            {
                name: 'non-finite expectedStartBeat',
                payload: {
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 16,
                            index: 0,
                            expectedStartBeat: Number.NaN,
                            expectedEndBeat: 12,
                        },
                    ],
                },
            },
            {
                name: 'empty sectionId',
                payload: {
                    sections: [
                        {
                            sectionId: '',
                            startBeat: 0,
                            endBeat: 16,
                            index: 0,
                            expectedStartBeat: 4,
                            expectedEndBeat: 12,
                        },
                    ],
                },
            },
            {
                name: 'negative index',
                payload: {
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 16,
                            index: -1,
                            expectedStartBeat: 4,
                            expectedEndBeat: 12,
                        },
                    ],
                },
            },
            {
                name: 'fractional index',
                payload: {
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 16,
                            index: 0.5,
                            expectedStartBeat: 4,
                            expectedEndBeat: 12,
                        },
                    ],
                },
            },
            {
                name: 'duplicate sectionId',
                payload: {
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 16,
                            index: 0,
                            expectedStartBeat: 4,
                            expectedEndBeat: 12,
                        },
                        {
                            sectionId: 's1',
                            startBeat: 20,
                            endBeat: 32,
                            index: 1,
                            expectedStartBeat: 0,
                            expectedEndBeat: 12,
                        },
                    ],
                },
            },
            {
                name: 'duplicate index',
                payload: {
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 16,
                            index: 0,
                            expectedStartBeat: 4,
                            expectedEndBeat: 12,
                        },
                        {
                            sectionId: 's2',
                            startBeat: 20,
                            endBeat: 32,
                            index: 0,
                            expectedStartBeat: 0,
                            expectedEndBeat: 12,
                        },
                    ],
                },
            },
            {
                name: 'non-plain object item',
                payload: {
                    sections: [
                        Object.assign(Object.create({ inherited: true }), {
                            sectionId: 's1',
                            startBeat: 0,
                            endBeat: 16,
                            index: 0,
                            expectedStartBeat: 4,
                            expectedEndBeat: 12,
                        }),
                    ],
                },
            },
        ])('rejects invalid payload: $name', ({ payload }) => {
            expect(validate?.(payload)).toBe(false);
        });
    });

    describe('handler session entry validations', () => {
        it('validates moveMarker real describe outputs and rejects forged entries', () => {
            const { handleMoveMarker } = { handleMoveMarker: getArrangementHandlers().moveMarker };
            const forward = { type: 'moveMarker' as const, payload: { markerId: 'm1', beat: -5 } };
            const described = handleMoveMarker.describe(forward);
            const entry: HandlerSessionActionEntry = {
                action: forward,
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(handleMoveMarker.validateSessionEntry?.(entry)).toBe(true);

            const guardedForward = {
                type: 'moveMarker' as const,
                payload: { markerId: 'm1', beat: 9.25, expectedBeat: 4.5 },
            };
            const guardedDescribed = handleMoveMarker.describe(guardedForward);
            expect(
                handleMoveMarker.validateSessionEntry?.({
                    action: guardedForward,
                    inverseAction: guardedDescribed.inverseAction ?? null,
                    redoAction: guardedDescribed.redoAction,
                })
            ).toBe(true);

            expect(handleMoveMarker.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
            expect(
                handleMoveMarker.validateSessionEntry?.({
                    action: forward,
                    inverseAction: null,
                    redoAction: described.redoAction,
                })
            ).toBe(false);

            const malformed: readonly unknown[] = [
                { ...entry, action: { type: 'moveSection', payload: { sectionId: 'm1', startBeat: 1 } } },
                { ...entry, action: { type: 'moveMarker', payload: { markerId: 'm1', beat: 1, extra: true } } },
                { ...entry, action: { type: 'moveMarker', payload: { markerId: '', beat: 1 } } },
                { ...entry, action: { type: 'moveMarker', payload: { markerId: 'm1', beat: Number.NaN } } },
                { ...entry, action: { type: 'moveMarker', payload: { markerId: 'm1', beat: 1, expectedBeat: -1 } } },
                {
                    ...entry,
                    inverseAction: { type: 'moveMarker', payload: { markerId: 'm1', beat: 4.5 } },
                },
                {
                    ...entry,
                    redoAction: { type: 'moveMarker', payload: { markerId: 'm1', beat: 0 } },
                },
                {
                    ...entry,
                    inverseAction: { type: 'moveMarker', payload: { markerId: 'm2', beat: 4.5, expectedBeat: 0 } },
                },
                {
                    ...entry,
                    inverseAction: { type: 'moveMarker', payload: { markerId: 'm1', beat: -1, expectedBeat: 0 } },
                },
                {
                    ...entry,
                    inverseAction: { type: 'moveMarker', payload: { markerId: 'm1', beat: 4.5, expectedBeat: -0 } },
                },
                {
                    ...entry,
                    action: guardedForward,
                    inverseAction: { type: 'moveMarker', payload: { markerId: 'm1', beat: 2, expectedBeat: 9.25 } },
                    redoAction: { type: 'moveMarker', payload: { markerId: 'm1', beat: 9.25, expectedBeat: 2 } },
                },
            ];
            for (const candidate of malformed) {
                expect(validateMalformedEntry(handleMoveMarker.validateSessionEntry, candidate)).toBe(false);
            }
        });

        it('validates moveSection real describe outputs and rejects forged entries', () => {
            const handleMoveSection = getArrangementHandlers().moveSection;
            const forward = { type: 'moveSection' as const, payload: { sectionId: 's1', startBeat: -3 } };
            const described = handleMoveSection.describe(forward);
            const entry: HandlerSessionActionEntry = {
                action: forward,
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(handleMoveSection.validateSessionEntry?.(entry)).toBe(true);

            const guardedForward = {
                type: 'moveSection' as const,
                payload: { sectionId: 's1', startBeat: 12.5, expectedStartBeat: 0 },
            };
            const guardedDescribed = handleMoveSection.describe(guardedForward);
            expect(
                handleMoveSection.validateSessionEntry?.({
                    action: guardedForward,
                    inverseAction: guardedDescribed.inverseAction ?? null,
                    redoAction: guardedDescribed.redoAction,
                })
            ).toBe(true);

            expect(handleMoveSection.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
            expect(
                handleMoveSection.validateSessionEntry?.({
                    action: forward,
                    inverseAction: null,
                    redoAction: described.redoAction,
                })
            ).toBe(false);

            const malformed: readonly unknown[] = [
                { ...entry, action: { type: 'moveMarker', payload: { markerId: 's1', beat: 1 } } },
                {
                    ...entry,
                    action: { type: 'moveSection', payload: { sectionId: 's1', startBeat: 1, extra: true } },
                },
                { ...entry, action: { type: 'moveSection', payload: { sectionId: 's1', startBeat: Infinity } } },
                {
                    ...entry,
                    action: { type: 'moveSection', payload: { sectionId: 's1', startBeat: 1, expectedStartBeat: -2 } },
                },
                { ...entry, inverseAction: { type: 'moveSection', payload: { sectionId: 's1', startBeat: 0 } } },
                {
                    ...entry,
                    redoAction: {
                        type: 'moveSection',
                        payload: { sectionId: 's1', startBeat: 1, expectedStartBeat: 0 },
                    },
                },
                {
                    ...entry,
                    action: guardedForward,
                    inverseAction: {
                        type: 'moveSection',
                        payload: { sectionId: 's1', startBeat: 2, expectedStartBeat: 12.5 },
                    },
                    redoAction: {
                        type: 'moveSection',
                        payload: { sectionId: 's1', startBeat: 12.5, expectedStartBeat: 2 },
                    },
                },
            ];
            for (const candidate of malformed) {
                expect(validateMalformedEntry(handleMoveSection.validateSessionEntry, candidate)).toBe(false);
            }
        });

        it('validates resizeSection real describe outputs and rejects forged entries', () => {
            const handleResizeSection = getArrangementHandlers().resizeSection;
            const forward = {
                type: 'resizeSection' as const,
                payload: { sectionId: 's1', startBeat: -2, endBeat: 1 },
            };
            const described = handleResizeSection.describe(forward);
            const entry: HandlerSessionActionEntry = {
                action: forward,
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(handleResizeSection.validateSessionEntry?.(entry)).toBe(true);

            const guardedForward = {
                type: 'resizeSection' as const,
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12, expectedStartBeat: 0, expectedEndBeat: 16 },
            };
            const guardedDescribed = handleResizeSection.describe(guardedForward);
            expect(
                handleResizeSection.validateSessionEntry?.({
                    action: guardedForward,
                    inverseAction: guardedDescribed.inverseAction ?? null,
                    redoAction: guardedDescribed.redoAction,
                })
            ).toBe(true);

            expect(handleResizeSection.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
            expect(
                handleResizeSection.validateSessionEntry?.({
                    action: forward,
                    inverseAction: null,
                    redoAction: described.redoAction,
                })
            ).toBe(false);

            const malformed: readonly unknown[] = [
                {
                    ...entry,
                    inverseAction: {
                        type: 'restoreSectionBeats',
                        payload: { sections: [{ sectionId: 's1', startBeat: 0, endBeat: 16, index: 0 }] },
                    },
                },
                {
                    ...entry,
                    inverseAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's2',
                                    startBeat: 0,
                                    endBeat: 16,
                                    index: 0,
                                    expectedStartBeat: 0,
                                    expectedEndBeat: 4,
                                },
                            ],
                        },
                    },
                },
                {
                    ...entry,
                    inverseAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 0,
                                    endBeat: 16,
                                    index: 1,
                                    expectedStartBeat: 0,
                                    expectedEndBeat: 4,
                                },
                            ],
                        },
                    },
                },
                {
                    ...entry,
                    inverseAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 0,
                                    endBeat: 16,
                                    index: 0,
                                    expectedStartBeat: -2,
                                    expectedEndBeat: 1,
                                },
                            ],
                        },
                    },
                },
                {
                    ...entry,
                    redoAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 0,
                                    endBeat: 4,
                                    index: 0,
                                    expectedStartBeat: 0,
                                    expectedEndBeat: 15,
                                },
                            ],
                        },
                    },
                },
                {
                    ...entry,
                    action: {
                        ...guardedForward,
                        payload: { ...guardedForward.payload, expectedStartBeat: 1 },
                    },
                    inverseAction: guardedDescribed.inverseAction,
                    redoAction: guardedDescribed.redoAction,
                },
                {
                    ...entry,
                    action: {
                        ...guardedForward,
                        payload: { ...guardedForward.payload, expectedEndBeat: 15 },
                    },
                    inverseAction: guardedDescribed.inverseAction,
                    redoAction: guardedDescribed.redoAction,
                },
            ];
            for (const candidate of malformed) {
                expect(validateMalformedEntry(handleResizeSection.validateSessionEntry, candidate)).toBe(false);
            }
        });

        it('validates short-section resizeSection entries against prior duration and rejects 4-beat expansion', () => {
            const handleResizeSection = getArrangementHandlers().resizeSection;
            markerStore.set({
                markers: [],
                sections: [{ id: 's1', name: 'Sting', startBeat: 0, endBeat: 2, color: '#111' }],
            });

            const clampForward = {
                type: 'resizeSection' as const,
                payload: { sectionId: 's1', startBeat: -2, endBeat: 2 },
            };
            const clampDescribed = handleResizeSection.describe(clampForward);
            expect(
                handleResizeSection.validateSessionEntry?.({
                    action: clampForward,
                    inverseAction: clampDescribed.inverseAction ?? null,
                    redoAction: clampDescribed.redoAction,
                })
            ).toBe(true);

            const growForward = {
                type: 'resizeSection' as const,
                payload: { sectionId: 's1', startBeat: 0, endBeat: 3 },
            };
            const growDescribed = handleResizeSection.describe(growForward);
            expect(
                handleResizeSection.validateSessionEntry?.({
                    action: growForward,
                    inverseAction: growDescribed.inverseAction ?? null,
                    redoAction: growDescribed.redoAction,
                })
            ).toBe(true);

            const bogusFourBeatEntry = {
                action: clampForward,
                inverseAction: {
                    type: 'restoreSectionBeats' as const,
                    payload: {
                        sections: [
                            {
                                sectionId: 's1',
                                startBeat: 0,
                                endBeat: 2,
                                index: 0,
                                expectedStartBeat: 0,
                                expectedEndBeat: 4,
                            },
                        ],
                    },
                },
                redoAction: {
                    type: 'restoreSectionBeats' as const,
                    payload: {
                        sections: [
                            {
                                sectionId: 's1',
                                startBeat: 0,
                                endBeat: 4,
                                index: 0,
                                expectedStartBeat: 0,
                                expectedEndBeat: 2,
                            },
                        ],
                    },
                },
            };
            expect(validateMalformedEntry(handleResizeSection.validateSessionEntry, bogusFourBeatEntry)).toBe(false);
        });

        it('validates reorderSection real describe outputs (left & right) and rejects forged entries', () => {
            const handleReorderSection = getArrangementHandlers().reorderSection;
            const rightForward = {
                type: 'reorderSection' as const,
                payload: { sectionId: 's1', direction: 'right' as const, expectedNeighborId: 's2' },
            };
            const rightDescribed = handleReorderSection.describe(rightForward);
            const rightEntry: HandlerSessionActionEntry = {
                action: rightForward,
                inverseAction: rightDescribed.inverseAction ?? null,
                redoAction: rightDescribed.redoAction,
            };
            expect(handleReorderSection.validateSessionEntry?.(rightEntry)).toBe(true);

            const leftForward = {
                type: 'reorderSection' as const,
                payload: { sectionId: 's2', direction: 'left' as const },
            };
            const leftDescribed = handleReorderSection.describe(leftForward);
            expect(
                handleReorderSection.validateSessionEntry?.({
                    action: leftForward,
                    inverseAction: leftDescribed.inverseAction ?? null,
                    redoAction: leftDescribed.redoAction,
                })
            ).toBe(true);

            expect(handleReorderSection.validateSessionEntry?.({ action: leftForward, inverseAction: null })).toBe(
                true
            );
            expect(
                handleReorderSection.validateSessionEntry?.({
                    action: leftForward,
                    inverseAction: null,
                    redoAction: leftDescribed.redoAction,
                })
            ).toBe(false);

            const malformed: readonly unknown[] = [
                {
                    ...rightEntry,
                    action: { type: 'reorderSection', payload: { sectionId: 's1', direction: 'up' } },
                },
                {
                    ...rightEntry,
                    action: {
                        type: 'reorderSection',
                        payload: { sectionId: 's1', direction: 'right', expectedNeighborId: 's3' },
                    },
                },
                {
                    ...rightEntry,
                    inverseAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 0,
                                    endBeat: 16,
                                    index: 0,
                                    expectedStartBeat: 12,
                                    expectedEndBeat: 28,
                                },
                            ],
                        },
                    },
                },
                {
                    ...rightEntry,
                    redoAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 12,
                                    endBeat: 28,
                                    index: 0,
                                    expectedStartBeat: 0,
                                    expectedEndBeat: 16,
                                },
                                {
                                    sectionId: 's2',
                                    startBeat: 0,
                                    endBeat: 12,
                                    index: 1,
                                    expectedStartBeat: 20,
                                    expectedEndBeat: 32,
                                },
                            ],
                        },
                    },
                },
                {
                    ...rightEntry,
                    inverseAction: {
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
                                    startBeat: 20,
                                    endBeat: 32,
                                    index: 1,
                                    expectedStartBeat: 0,
                                    expectedEndBeat: 12,
                                },
                            ],
                        },
                    },
                },
                {
                    action: { type: 'reorderSection', payload: { sectionId: 's1', direction: 'left' } },
                    inverseAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 0,
                                    endBeat: 16,
                                    index: 0,
                                    expectedStartBeat: 20,
                                    expectedEndBeat: 36,
                                },
                                {
                                    sectionId: 's2',
                                    startBeat: 20,
                                    endBeat: 32,
                                    index: 1,
                                    expectedStartBeat: 36,
                                    expectedEndBeat: 48,
                                },
                            ],
                        },
                    },
                    redoAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 20,
                                    endBeat: 36,
                                    index: 1,
                                    expectedStartBeat: 0,
                                    expectedEndBeat: 16,
                                },
                                {
                                    sectionId: 's2',
                                    startBeat: 36,
                                    endBeat: 48,
                                    index: 0,
                                    expectedStartBeat: 20,
                                    expectedEndBeat: 32,
                                },
                            ],
                        },
                    },
                },
            ];
            for (const candidate of malformed) {
                expect(validateMalformedEntry(handleReorderSection.validateSessionEntry, candidate)).toBe(false);
            }
        });

        it('validates restoreSectionBeats real describe outputs and rejects forged entries', () => {
            const handleRestoreSectionBeats = getArrangementHandlers().restoreSectionBeats;
            const forward = {
                type: 'restoreSectionBeats' as const,
                payload: {
                    sections: [
                        {
                            sectionId: 's1',
                            startBeat: 12,
                            endBeat: 28,
                            index: 1,
                            expectedStartBeat: 0,
                            expectedEndBeat: 16,
                        },
                        {
                            sectionId: 's2',
                            startBeat: 0,
                            endBeat: 12,
                            index: 0,
                            expectedStartBeat: 20,
                            expectedEndBeat: 32,
                        },
                    ],
                },
            };
            const described = handleRestoreSectionBeats.describe(forward);
            const entry: HandlerSessionActionEntry = {
                action: forward,
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(handleRestoreSectionBeats.validateSessionEntry?.(entry)).toBe(true);
            expect(handleRestoreSectionBeats.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(
                true
            );
            expect(
                handleRestoreSectionBeats.validateSessionEntry?.({
                    action: forward,
                    inverseAction: null,
                    redoAction: described.redoAction,
                })
            ).toBe(false);

            const malformed: readonly unknown[] = [
                {
                    ...entry,
                    action: {
                        type: 'restoreSectionBeats',
                        payload: { sections: [{ sectionId: 's1', startBeat: 12, endBeat: 28, index: 1 }] },
                    },
                },
                {
                    ...entry,
                    inverseAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 0,
                                    endBeat: 16,
                                    index: 0,
                                    expectedStartBeat: 12,
                                    expectedEndBeat: 28,
                                },
                            ],
                        },
                    },
                },
                {
                    ...entry,
                    inverseAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 0,
                                    endBeat: 15,
                                    index: 0,
                                    expectedStartBeat: 12,
                                    expectedEndBeat: 28,
                                },
                                {
                                    sectionId: 's2',
                                    startBeat: 20,
                                    endBeat: 32,
                                    index: 1,
                                    expectedStartBeat: 0,
                                    expectedEndBeat: 12,
                                },
                            ],
                        },
                    },
                },
                {
                    ...entry,
                    redoAction: {
                        type: 'restoreSectionBeats',
                        payload: {
                            sections: [
                                {
                                    sectionId: 's1',
                                    startBeat: 12,
                                    endBeat: 28,
                                    index: 0,
                                    expectedStartBeat: 0,
                                    expectedEndBeat: 16,
                                },
                                {
                                    sectionId: 's2',
                                    startBeat: 0,
                                    endBeat: 12,
                                    index: 1,
                                    expectedStartBeat: 20,
                                    expectedEndBeat: 32,
                                },
                            ],
                        },
                    },
                },
            ];
            for (const candidate of malformed) {
                expect(validateMalformedEntry(handleRestoreSectionBeats.validateSessionEntry, candidate)).toBe(false);
            }
        });
    });
});
