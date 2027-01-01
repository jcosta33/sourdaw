import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type AppAction, type HandlerDescribeResult, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { SECTION_COLORS } from '../../../models/ColorPalette';
import { markerStore } from '../../../stores/markerStore';
import { handleAddMarker } from '../handleAddMarker';
import { handleAddSection } from '../handleAddSection';
import { handleRemoveMarker } from '../handleRemoveMarker';
import { handleRemoveSection } from '../handleRemoveSection';
import { handleRenameMarker } from '../handleRenameMarker';
import { handleRenameSection } from '../handleRenameSection';
import { handleSetMarkerColor } from '../handleSetMarkerColor';
import { handleSetSectionColor } from '../handleSetSectionColor';

type Validator = ((entry: HandlerSessionActionEntry) => boolean) | undefined;
type AddMarkerAction = Extract<AppAction, { type: 'addMarker' }>;
type RemoveMarkerAction = Extract<AppAction, { type: 'removeMarker' }>;
type RenameMarkerAction = Extract<AppAction, { type: 'renameMarker' }>;
type SetMarkerColorAction = Extract<AppAction, { type: 'setMarkerColor' }>;
type AddSectionAction = Extract<AppAction, { type: 'addSection' }>;
type RemoveSectionAction = Extract<AppAction, { type: 'removeSection' }>;
type RenameSectionAction = Extract<AppAction, { type: 'renameSection' }>;
type SetSectionColorAction = Extract<AppAction, { type: 'setSectionColor' }>;

function fromDescribe(action: AppAction, described: HandlerDescribeResult): HandlerSessionActionEntry {
    return {
        action,
        inverseAction: described.inverseAction ?? null,
        redoAction: described.redoAction,
    };
}

function expectAllRejected(validate: Validator, candidates: readonly HandlerSessionActionEntry[]): void {
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
        expect(validate?.(candidate)).toBe(false);
    }
}

function seedMarkerState(): void {
    markerStore.set({
        markers: [
            { id: 'm1', beat: 4, name: 'Intro', color: '#111111' },
            { id: 'm2', beat: 12, name: 'Chorus', color: '#222222' },
        ],
        sections: [
            { id: 's1', startBeat: 0, endBeat: 16, name: 'Verse', color: '#333333' },
            { id: 's2', startBeat: 16, endBeat: 32, name: 'Hook', color: '#444444' },
        ],
    });
}

describe('marker and section forward session-entry validators (#9526)', () => {
    beforeEach(() => {
        seedMarkerState();
    });

    afterEach(() => {
        markerStore.set({ markers: [], sections: [] });
    });

    it('exposes validateSessionEntry on all eight handlers and rejects foreign forward types', () => {
        const forward: AddMarkerAction = {
            type: 'addMarker',
            payload: { beat: 4, name: 'Drop', markerId: 'mx', color: '#123456' },
        };
        const sample = fromDescribe(forward, handleAddMarker.describe(forward));
        const otherValidators: readonly Validator[] = [
            handleRemoveMarker.validateSessionEntry,
            handleRenameMarker.validateSessionEntry,
            handleSetMarkerColor.validateSessionEntry,
            handleAddSection.validateSessionEntry,
            handleRemoveSection.validateSessionEntry,
            handleRenameSection.validateSessionEntry,
            handleSetSectionColor.validateSessionEntry,
        ];
        expect(handleAddMarker.validateSessionEntry).toBeDefined();
        expect(handleAddMarker.validateSessionEntry?.(sample)).toBe(true);
        expect(
            handleAddMarker.validateSessionEntry?.({
                ...sample,
                action: { type: 'moveMarker', payload: { markerId: 'mx', beat: 4 } },
            })
        ).toBe(false);
        for (const validate of otherValidators) {
            expect(validate).toBeDefined();
            expect(validate?.(sample)).toBe(false);
        }
    });

    describe('addMarker', () => {
        it('accepts genuine describe round trips including omitted markerId and color', () => {
            const explicit: AddMarkerAction = {
                type: 'addMarker',
                payload: {
                    beat: 8,
                    name: 'Bridge',
                    markerId: 'm-new',
                    color: '#abcdef',
                    index: 1,
                    beforeId: 'm2',
                    afterId: 'm1',
                },
            };
            const minted: AddMarkerAction = { type: 'addMarker', payload: { beat: 6, name: 'Minted' } };
            const explicitEntry = fromDescribe(explicit, handleAddMarker.describe(explicit));
            const mintedEntry = fromDescribe(minted, handleAddMarker.describe(minted));
            expect(handleAddMarker.validateSessionEntry?.(explicitEntry)).toBe(true);
            expect(handleAddMarker.validateSessionEntry?.(mintedEntry)).toBe(true);
            expect(minted.payload.markerId).toBeDefined();
            expect(handleAddMarker.validateSessionEntry?.(structuredClone(mintedEntry))).toBe(true);
        });

        it('accepts the genuine expectedAbsent inverseAction null branch and rejects forged mixtures', () => {
            const forward: AddMarkerAction = {
                type: 'addMarker',
                payload: { beat: 4, name: 'Guarded', expectedAbsent: true },
            };
            const described = handleAddMarker.describe(forward);
            expect(described.inverseAction).toBeNull();
            const genuine = fromDescribe(forward, described);
            expect(handleAddMarker.validateSessionEntry?.(genuine)).toBe(true);

            const emptyIdForward: AddMarkerAction = {
                type: 'addMarker',
                payload: { beat: 4, name: 'Guarded', markerId: '', expectedAbsent: true },
            };
            const emptyIdEntry = fromDescribe(emptyIdForward, handleAddMarker.describe(emptyIdForward));
            expect(handleAddMarker.validateSessionEntry?.(emptyIdEntry)).toBe(true);

            const normalForward: AddMarkerAction = { type: 'addMarker', payload: { beat: 4, name: 'Plain' } };
            const normal = fromDescribe(normalForward, handleAddMarker.describe(normalForward));
            const nullRedo: AddMarkerAction = {
                type: 'addMarker',
                payload: { beat: 4, name: 'Guarded', markerId: 'x', expectedAbsent: true },
            };
            expectAllRejected(handleAddMarker.validateSessionEntry, [
                { ...genuine, redoAction: nullRedo },
                { ...normal, inverseAction: null },
            ]);
        });

        it('rejects forged ids, guard values, leg types, extra keys and malformed payloads', () => {
            const forward: AddMarkerAction = {
                type: 'addMarker',
                payload: { beat: 8, name: 'Bridge', color: '#abcdef', markerId: 'm-new' },
            };
            const base = fromDescribe(forward, handleAddMarker.describe(forward));
            const inverseExtra = {
                markerId: 'm-new',
                expectedBeat: 8,
                expectedName: 'Bridge',
                expectedColor: '#abcdef',
                extra: 1,
            };
            const missingColorInv = { markerId: 'm-new', expectedBeat: 8, expectedName: 'Bridge' };
            const noAbsentRedo: AddMarkerAction = {
                type: 'addMarker',
                payload: { beat: 8, name: 'Bridge', color: '#abcdef', markerId: 'm-new' },
            };
            const wrongBeatRedo: AddMarkerAction = {
                type: 'addMarker',
                payload: { beat: 9, name: 'Bridge', color: '#abcdef', markerId: 'm-new', expectedAbsent: true },
            };
            const nanForward: AddMarkerAction = {
                type: 'addMarker',
                payload: { beat: Number.NaN, name: 'Bridge', markerId: 'm-new' },
            };
            expect(handleAddMarker.validateSessionEntry).toBeDefined();
            expectAllRejected(handleAddMarker.validateSessionEntry, [
                { ...base, action: { type: 'moveMarker', payload: { markerId: 'm-new', beat: 8 } } },
                { ...base, inverseAction: { type: 'addMarker', payload: forward.payload } },
                { ...base, redoAction: undefined },
                { ...base, inverseAction: { type: 'removeMarker', payload: { ...inverseExtra, markerId: 'm-other' } } },
                { ...base, inverseAction: { type: 'removeMarker', payload: { ...inverseExtra, expectedBeat: 99 } } },
                { ...base, inverseAction: { type: 'removeMarker', payload: missingColorInv } },
                { ...base, inverseAction: { type: 'removeMarker', payload: inverseExtra } },
                { ...base, redoAction: noAbsentRedo },
                { ...base, redoAction: wrongBeatRedo },
                { ...base, action: nanForward },
            ]);
        });
    });

    describe('removeMarker', () => {
        it('accepts genuine describe round trips with and without forward guards and neighbours', () => {
            const plain: RemoveMarkerAction = { type: 'removeMarker', payload: { markerId: 'm1' } };
            const guarded: RemoveMarkerAction = {
                type: 'removeMarker',
                payload: { markerId: 'm2', expectedBeat: 12, expectedName: 'Chorus', expectedColor: '#222222' },
            };
            const partialGuard: RemoveMarkerAction = {
                type: 'removeMarker',
                payload: { markerId: 'm2', expectedColor: '#222222' },
            };
            expect(
                handleRemoveMarker.validateSessionEntry?.(fromDescribe(plain, handleRemoveMarker.describe(plain)))
            ).toBe(true);
            expect(
                handleRemoveMarker.validateSessionEntry?.(fromDescribe(guarded, handleRemoveMarker.describe(guarded)))
            ).toBe(true);
            expect(
                handleRemoveMarker.validateSessionEntry?.(
                    fromDescribe(partialGuard, handleRemoveMarker.describe(partialGuard))
                )
            ).toBe(true);
            const missing: RemoveMarkerAction = { type: 'removeMarker', payload: { markerId: 'missing' } };
            const missingEntry = fromDescribe(missing, handleRemoveMarker.describe(missing));
            expect(missingEntry.inverseAction).toBeNull();
            expect(handleRemoveMarker.validateSessionEntry?.(missingEntry)).toBe(true);
        });

        it('rejects forged guards, ids, restoration slots and leg types', () => {
            const forward: RemoveMarkerAction = { type: 'removeMarker', payload: { markerId: 'm1' } };
            const base = fromDescribe(forward, handleRemoveMarker.describe(forward));
            const baseInvPayload: AddMarkerAction['payload'] = {
                beat: 4,
                name: 'Intro',
                markerId: 'm1',
                color: '#111111',
                index: 0,
                expectedAbsent: true,
            };
            const noExpectedAbsent: AddMarkerAction['payload'] = {
                beat: 4,
                name: 'Intro',
                markerId: 'm1',
                color: '#111111',
                index: 0,
            };
            const noIndex: AddMarkerAction['payload'] = {
                beat: 4,
                name: 'Intro',
                markerId: 'm1',
                color: '#111111',
                expectedAbsent: true,
            };
            expect(handleRemoveMarker.validateSessionEntry).toBeDefined();
            expectAllRejected(handleRemoveMarker.validateSessionEntry, [
                { ...base, inverseAction: null },
                { ...base, inverseAction: { type: 'addMarker', payload: noExpectedAbsent } },
                { ...base, inverseAction: { type: 'addMarker', payload: noIndex } },
                { ...base, inverseAction: { type: 'addMarker', payload: { ...baseInvPayload, beat: 5 } } },
                {
                    ...base,
                    redoAction: {
                        type: 'removeMarker',
                        payload: { markerId: 'm1', expectedBeat: 4, expectedName: 'Intro' },
                    },
                },
                {
                    ...base,
                    redoAction: {
                        type: 'removeMarker',
                        payload: { markerId: 'm1', expectedBeat: 99, expectedName: 'Intro', expectedColor: '#111111' },
                    },
                },
                {
                    ...base,
                    redoAction: {
                        type: 'removeMarker',
                        payload: {
                            markerId: 'm-other',
                            expectedBeat: 4,
                            expectedName: 'Intro',
                            expectedColor: '#111111',
                        },
                    },
                },
                { ...base, redoAction: { type: 'renameMarker', payload: { markerId: 'm1', name: 'Intro' } } },
                { ...base, action: { type: 'removeMarker', payload: { markerId: 'm1', expectedBeat: 999 } } },
            ]);
        });
    });

    describe('renameMarker', () => {
        it('accepts genuine describe round trips and null branch, rejects forgeries', () => {
            const plain: RenameMarkerAction = { type: 'renameMarker', payload: { markerId: 'm1', name: 'New name' } };
            const guarded: RenameMarkerAction = {
                type: 'renameMarker',
                payload: { markerId: 'm1', name: 'New name', expectedName: 'Intro' },
            };
            const missing: RenameMarkerAction = { type: 'renameMarker', payload: { markerId: 'missing', name: 'X' } };
            expect(
                handleRenameMarker.validateSessionEntry?.(fromDescribe(plain, handleRenameMarker.describe(plain)))
            ).toBe(true);
            expect(
                handleRenameMarker.validateSessionEntry?.(fromDescribe(guarded, handleRenameMarker.describe(guarded)))
            ).toBe(true);
            expect(
                handleRenameMarker.validateSessionEntry?.(fromDescribe(missing, handleRenameMarker.describe(missing)))
            ).toBe(true);

            const base = fromDescribe(guarded, handleRenameMarker.describe(guarded));
            expectAllRejected(handleRenameMarker.validateSessionEntry, [
                { ...base, inverseAction: null, redoAction: base.redoAction },
                {
                    ...base,
                    inverseAction: {
                        type: 'renameMarker',
                        payload: { markerId: 'm2', name: 'Intro', expectedName: 'New name' },
                    },
                },
                {
                    ...base,
                    inverseAction: {
                        type: 'renameMarker',
                        payload: { markerId: 'm1', name: 'Intro', expectedName: 'Wrong' },
                    },
                },
                { ...base, inverseAction: { type: 'renameMarker', payload: { markerId: 'm1', name: 'Intro' } } },
                {
                    ...base,
                    redoAction: {
                        type: 'renameMarker',
                        payload: { markerId: 'm1', name: 'New name', expectedName: 'Wrong' },
                    },
                },
                { ...base, redoAction: { type: 'setMarkerColor', payload: { markerId: 'm1', color: 'x' } } },
            ]);
        });
    });

    describe('setMarkerColor', () => {
        it('accepts genuine describe round trips and null branch, rejects forgeries', () => {
            const plain: SetMarkerColorAction = {
                type: 'setMarkerColor',
                payload: { markerId: 'm1', color: '#999999' },
            };
            const guarded: SetMarkerColorAction = {
                type: 'setMarkerColor',
                payload: { markerId: 'm1', color: '#999999', expectedColor: '#111111' },
            };
            const missing: SetMarkerColorAction = {
                type: 'setMarkerColor',
                payload: { markerId: 'missing', color: '#999999' },
            };
            expect(
                handleSetMarkerColor.validateSessionEntry?.(fromDescribe(plain, handleSetMarkerColor.describe(plain)))
            ).toBe(true);
            expect(
                handleSetMarkerColor.validateSessionEntry?.(
                    fromDescribe(guarded, handleSetMarkerColor.describe(guarded))
                )
            ).toBe(true);
            const missingEntry = fromDescribe(missing, handleSetMarkerColor.describe(missing));
            expect(missingEntry.inverseAction).toBeNull();
            expect(handleSetMarkerColor.validateSessionEntry?.(missingEntry)).toBe(true);

            const base = fromDescribe(guarded, handleSetMarkerColor.describe(guarded));
            expectAllRejected(handleSetMarkerColor.validateSessionEntry, [
                { ...base, redoAction: undefined },
                {
                    ...base,
                    inverseAction: {
                        type: 'setMarkerColor',
                        payload: { markerId: 'm1', color: '#111111', expectedColor: '#000000' },
                    },
                },
                { ...base, inverseAction: { type: 'setMarkerColor', payload: { markerId: 'm1', color: '#111111' } } },
                {
                    ...base,
                    redoAction: {
                        type: 'setMarkerColor',
                        payload: { markerId: 'm2', color: '#999999', expectedColor: '#111111' },
                    },
                },
            ]);
        });
    });

    describe('addSection', () => {
        it('accepts genuine describe round trips with omitted sectionId and slot anchors', () => {
            const omitted: AddSectionAction = {
                type: 'addSection',
                payload: { startBeat: 32, endBeat: 48, name: 'Outro' },
            };
            const explicit: AddSectionAction = {
                type: 'addSection',
                payload: {
                    startBeat: 32,
                    endBeat: 48,
                    name: 'Outro',
                    sectionId: 'sec-new',
                    color: '#555555',
                    index: 2,
                    afterId: 's2',
                },
            };
            const omittedEntry = fromDescribe(omitted, handleAddSection.describe(omitted));
            expect(handleAddSection.validateSessionEntry?.(omittedEntry)).toBe(true);
            expect(
                handleAddSection.validateSessionEntry?.(fromDescribe(explicit, handleAddSection.describe(explicit)))
            ).toBe(true);

            const nullForward: AddSectionAction = {
                type: 'addSection',
                payload: { startBeat: 32, endBeat: 48, name: 'Outro', expectedAbsent: true },
            };
            const nullEntry = fromDescribe(nullForward, handleAddSection.describe(nullForward));
            expect(nullEntry.inverseAction).toBeNull();
            expect(handleAddSection.validateSessionEntry?.(nullEntry)).toBe(true);
            expect(omittedEntry.inverseAction).toMatchObject({
                type: 'removeSection',
                payload: { expectedColor: SECTION_COLORS[0] },
            });
        });

        it('rejects forged addSection inverses and redos', () => {
            const forward: AddSectionAction = {
                type: 'addSection',
                payload: { startBeat: 32, endBeat: 48, name: 'Outro', sectionId: 'sec-new' },
            };
            const base = fromDescribe(forward, handleAddSection.describe(forward));
            const inv = {
                sectionId: 'sec-new',
                expectedStartBeat: 32,
                expectedEndBeat: 48,
                expectedName: 'Outro',
                expectedColor: SECTION_COLORS[0],
            };
            const missingColorInv = {
                sectionId: 'sec-new',
                expectedStartBeat: 32,
                expectedEndBeat: 48,
                expectedName: 'Outro',
            };
            const noAbsentRedo: AddSectionAction = {
                type: 'addSection',
                payload: { startBeat: 32, endBeat: 48, name: 'Outro', sectionId: 'sec-new', color: SECTION_COLORS[0] },
            };
            expect(handleAddSection.validateSessionEntry).toBeDefined();
            expectAllRejected(handleAddSection.validateSessionEntry, [
                { ...base, inverseAction: { type: 'removeSection', payload: { ...inv, expectedEndBeat: 49 } } },
                { ...base, inverseAction: { type: 'removeSection', payload: { ...inv, expectedColor: '#999999' } } },
                { ...base, inverseAction: { type: 'removeSection', payload: missingColorInv } },
                { ...base, inverseAction: { type: 'removeSection', payload: { ...inv, sectionId: 'other' } } },
                { ...base, redoAction: noAbsentRedo },
                { ...base, inverseAction: null, redoAction: base.redoAction },
            ]);
        });
    });

    describe('removeSection', () => {
        it('accepts genuine describe round trips and null branch, rejects forgeries', () => {
            const plain: RemoveSectionAction = { type: 'removeSection', payload: { sectionId: 's1' } };
            const guarded: RemoveSectionAction = {
                type: 'removeSection',
                payload: {
                    sectionId: 's2',
                    expectedStartBeat: 16,
                    expectedEndBeat: 32,
                    expectedName: 'Hook',
                    expectedColor: '#444444',
                },
            };
            const missing: RemoveSectionAction = { type: 'removeSection', payload: { sectionId: 'missing' } };
            expect(
                handleRemoveSection.validateSessionEntry?.(fromDescribe(plain, handleRemoveSection.describe(plain)))
            ).toBe(true);
            expect(
                handleRemoveSection.validateSessionEntry?.(fromDescribe(guarded, handleRemoveSection.describe(guarded)))
            ).toBe(true);
            expect(
                handleRemoveSection.validateSessionEntry?.(fromDescribe(missing, handleRemoveSection.describe(missing)))
            ).toBe(true);

            const base = fromDescribe(plain, handleRemoveSection.describe(plain));
            const inv: AddSectionAction['payload'] = {
                startBeat: 0,
                endBeat: 16,
                name: 'Verse',
                sectionId: 's1',
                color: '#333333',
                index: 0,
                expectedAbsent: true,
            };
            const missingColorRedo: RemoveSectionAction = {
                type: 'removeSection',
                payload: { sectionId: 's1', expectedStartBeat: 0, expectedEndBeat: 16, expectedName: 'Verse' },
            };
            const wrongStartRedo: RemoveSectionAction = {
                type: 'removeSection',
                payload: {
                    sectionId: 's1',
                    expectedStartBeat: 1,
                    expectedEndBeat: 16,
                    expectedName: 'Verse',
                    expectedColor: '#333333',
                },
            };
            expectAllRejected(handleRemoveSection.validateSessionEntry, [
                { ...base, inverseAction: { type: 'addSection', payload: { ...inv, endBeat: 18 } } },
                { ...base, redoAction: missingColorRedo },
                { ...base, redoAction: wrongStartRedo },
                { ...base, redoAction: { type: 'renameSection', payload: { sectionId: 's1', name: 'Verse' } } },
                { ...base, action: { type: 'removeSection', payload: { sectionId: 's1', expectedEndBeat: 99 } } },
            ]);
        });
    });

    describe('renameSection and setSectionColor', () => {
        it('validates renameSection genuine round trips and forgeries', () => {
            const guarded: RenameSectionAction = {
                type: 'renameSection',
                payload: { sectionId: 's1', name: 'New verse', expectedName: 'Verse' },
            };
            const missing: RenameSectionAction = {
                type: 'renameSection',
                payload: { sectionId: 'missing', name: 'X' },
            };
            expect(
                handleRenameSection.validateSessionEntry?.(fromDescribe(guarded, handleRenameSection.describe(guarded)))
            ).toBe(true);
            expect(
                handleRenameSection.validateSessionEntry?.(fromDescribe(missing, handleRenameSection.describe(missing)))
            ).toBe(true);

            const base = fromDescribe(guarded, handleRenameSection.describe(guarded));
            expectAllRejected(handleRenameSection.validateSessionEntry, [
                {
                    ...base,
                    inverseAction: {
                        type: 'renameSection',
                        payload: { sectionId: 's2', name: 'Verse', expectedName: 'New verse' },
                    },
                },
                { ...base, inverseAction: { type: 'renameSection', payload: { sectionId: 's1', name: 'Verse' } } },
                {
                    ...base,
                    redoAction: {
                        type: 'renameSection',
                        payload: { sectionId: 's1', name: 'Other', expectedName: 'Verse' },
                    },
                },
            ]);
        });

        it('validates setSectionColor genuine round trips and forgeries', () => {
            const plain: SetSectionColorAction = {
                type: 'setSectionColor',
                payload: { sectionId: 's2', color: '#888888' },
            };
            const guarded: SetSectionColorAction = {
                type: 'setSectionColor',
                payload: { sectionId: 's2', color: '#888888', expectedColor: '#444444' },
            };
            const missing: SetSectionColorAction = {
                type: 'setSectionColor',
                payload: { sectionId: 'missing', color: '#888888' },
            };
            expect(
                handleSetSectionColor.validateSessionEntry?.(fromDescribe(plain, handleSetSectionColor.describe(plain)))
            ).toBe(true);
            expect(
                handleSetSectionColor.validateSessionEntry?.(
                    fromDescribe(guarded, handleSetSectionColor.describe(guarded))
                )
            ).toBe(true);
            expect(
                handleSetSectionColor.validateSessionEntry?.(
                    fromDescribe(missing, handleSetSectionColor.describe(missing))
                )
            ).toBe(true);

            const base = fromDescribe(guarded, handleSetSectionColor.describe(guarded));
            expectAllRejected(handleSetSectionColor.validateSessionEntry, [
                {
                    ...base,
                    inverseAction: {
                        type: 'setSectionColor',
                        payload: { sectionId: 's2', color: '#444444', expectedColor: '#111111' },
                    },
                },
                { ...base, redoAction: { type: 'setSectionColor', payload: { sectionId: 's2', color: '#888888' } } },
                { ...base, action: { type: 'setMarkerColor', payload: { markerId: 'm1', color: '#888888' } } },
            ]);
        });
    });
});
