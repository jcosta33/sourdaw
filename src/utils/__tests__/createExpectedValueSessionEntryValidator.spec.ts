import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { audioWarpStore, DEFAULT_WARP_SETTINGS } from '#/modules/ElasticAudio/stores';
import { handleLockClip } from '#/modules/Arrangement/handlers/clip/handleLockClip';
import { handleMuteClip } from '#/modules/Arrangement/handlers/clip/handleMuteClip';
import { handleRenameClip } from '#/modules/Arrangement/handlers/clip/handleRenameClip';
import { handleSetClipColor } from '#/modules/Arrangement/handlers/clip/handleSetClipColor';
import { handleSetWarpAlgorithm } from '#/modules/AudioEngine/handlers/finalFeature/handleSetWarpAlgorithm';
import { handleSetWarpPitchShift } from '#/modules/AudioEngine/handlers/finalFeature/handleSetWarpPitchShift';

import { createExpectedValueHandler } from '../createExpectedValueHandler';
import { createExpectedValueSessionEntryValidator } from '../createExpectedValueSessionEntryValidator';
import {
    type AppAction,
    type HandlerDescribeResult,
    type HandlerSessionActionEntry,
    type HandlerValidationContext,
} from '../handlerContract';

const trackMocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn<
        () => {
            tracks: Array<{
                id: string;
                clips: Array<{ id: string; muted: boolean; locked: boolean; name: string; color: string }>;
            }>;
        } | null
    >(),
}));

vi.mock('#/modules/Arrangement/useCases/getTrackStoreState', () => ({
    getTrackStoreState: trackMocks.getTrackStoreState,
}));
vi.mock('#/modules/Arrangement/useCases/clipEditing/muteClip', () => ({ muteClip: vi.fn() }));
vi.mock('#/modules/Arrangement/useCases/clipEditing/lockClip', () => ({ lockClip: vi.fn() }));
vi.mock('#/modules/Arrangement/useCases/clipEditing/renameClip', () => ({ renameClip: vi.fn() }));
vi.mock('#/modules/Arrangement/useCases/clipEditing/setClipColor', () => ({ setClipColor: vi.fn() }));

const context: HandlerValidationContext = { actions: [], actionIndex: 0 };

type MuteAction = Extract<AppAction, { type: 'muteClip' }>;
type LockAction = Extract<AppAction, { type: 'lockClip' }>;
type RenameAction = Extract<AppAction, { type: 'renameClip' }>;
type ColorAction = Extract<AppAction, { type: 'setClipColor' }>;
type PitchAction = Extract<AppAction, { type: 'setWarpPitchShift' }>;
type AlgorithmAction = Extract<AppAction, { type: 'setWarpAlgorithm' }>;

function boxText(text: string | undefined): { readonly text: string } | undefined {
    if (text === undefined) {
        return undefined;
    }
    return { text };
}

function makeEntry(
    action: AppAction,
    inverseAction: AppAction | null,
    redoAction?: AppAction
): HandlerSessionActionEntry {
    return { action, inverseAction, redoAction };
}

function entryFromDescribe(action: AppAction, description: HandlerDescribeResult): HandlerSessionActionEntry {
    return {
        action,
        inverseAction: description.inverseAction ?? null,
        redoAction: description.redoAction,
    };
}

function seedTrackClips(): void {
    trackMocks.getTrackStoreState.mockReturnValue({
        tracks: [
            {
                id: 't1',
                clips: [
                    { id: 'c1', muted: false, locked: false, name: 'Old', color: '#ff0000' },
                    { id: 'c2', muted: true, locked: true, name: 'Other', color: '#00ff00' },
                ],
            },
        ],
    });
}

function seedWarpStore(pitchShiftSemitones: number, algorithm: string): void {
    audioWarpStore.set({
        clipSettings: new Map([['c1', { ...DEFAULT_WARP_SETTINGS, pitchShiftSemitones, algorithm }]]),
        defaultAlgorithm: 'repitch',
        globalPitchShift: 0,
    });
}

function buildRenameHandler(validateSessionEntry?: (entry: HandlerSessionActionEntry) => boolean) {
    return createExpectedValueHandler<'renameClip', string>({
        label: () => 'Rename',
        requested: (action) => action.payload.name,
        expected: (action) => action.payload.expectedName,
        read: () => 'old',
        withExpected: (action, name, expectedName) => ({
            type: 'renameClip',
            payload: { clipId: action.payload.clipId, name, expectedName },
        }),
        write: () => ({ status: 'written' }),
        validateSessionEntry,
    });
}

describe('createExpectedValueHandler validateSessionEntry pass-through', () => {
    it('leaves validateSessionEntry undefined by default', () => {
        const handler = createExpectedValueHandler<'renameClip', string>({
            label: () => 'Rename',
            requested: (action) => action.payload.name,
            expected: (action) => action.payload.expectedName,
            read: () => 'old',
            withExpected: (action, name, expectedName) => ({
                type: 'renameClip',
                payload: { clipId: action.payload.clipId, name, expectedName },
            }),
            write: () => ({ status: 'written' }),
        });
        expect(handler.validateSessionEntry).toBeUndefined();
    });

    it('forwards a configured validateSessionEntry to the handler', () => {
        const custom = vi.fn<(entry: HandlerSessionActionEntry) => boolean>(() => true);
        const handler = buildRenameHandler(custom);
        const entry = makeEntry(
            { type: 'renameClip', payload: { clipId: 'c1', name: 'new' } },
            { type: 'renameClip', payload: { clipId: 'c1', name: 'old', expectedName: 'new' } },
            { type: 'renameClip', payload: { clipId: 'c1', name: 'new', expectedName: 'old' } }
        );
        expect(handler.validateSessionEntry).toBe(custom);
        expect(handler.validateSessionEntry?.(entry)).toBe(true);
        expect(custom).toHaveBeenCalledWith(entry);
    });
});

describe('createExpectedValueSessionEntryValidator helper', () => {
    it('validates guarded reversals, null inverses, and custom sameValue comparators', () => {
        const validate = createExpectedValueSessionEntryValidator<string, string>({
            readLeg: (action) => {
                if (action === null || action === undefined || action.type !== 'renameClip') {
                    return null;
                }
                return {
                    target: action.payload.clipId,
                    value: action.payload.name,
                    expected: action.payload.expectedName,
                };
            },
        });
        const action: AppAction = { type: 'renameClip', payload: { clipId: 'c1', name: 'new' } };
        const inverse: AppAction = { type: 'renameClip', payload: { clipId: 'c1', name: 'old', expectedName: 'new' } };
        const redo: AppAction = { type: 'renameClip', payload: { clipId: 'c1', name: 'new', expectedName: 'old' } };

        expect(validate(makeEntry(action, inverse, redo))).toBe(true);
        expect(validate(makeEntry(action, null, undefined))).toBe(true);
        expect(validate(makeEntry(action, null, redo))).toBe(false);
        expect(validate(makeEntry(action, inverse, undefined))).toBe(false);
        expect(
            validate(makeEntry(action, inverse, { type: 'lockClip', payload: { clipId: 'c1', locked: true } }))
        ).toBe(false);

        const objectValidate = createExpectedValueSessionEntryValidator<string, { readonly text: string }>({
            readLeg: (entryAction) => {
                if (entryAction === null || entryAction === undefined || entryAction.type !== 'renameClip') {
                    return null;
                }
                const { clipId, name, expectedName } = entryAction.payload;
                return { target: clipId, value: { text: name }, expected: boxText(expectedName) };
            },
            sameValue: (a, b) => a.text === b.text,
        });
        expect(objectValidate(makeEntry(action, inverse, redo))).toBe(true);
    });
});

describe('clip createExpectedValueHandler validateSessionEntry', () => {
    beforeEach(() => {
        seedTrackClips();
    });

    it('accepts describe round-trips for muteClip across branches and batch projection', () => {
        const unguarded: MuteAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true } };
        const guarded: MuteAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true, expectedMuted: false } };
        const missing: MuteAction = { type: 'muteClip', payload: { clipId: 'missing', muted: true } };
        const sameValue: MuteAction = { type: 'muteClip', payload: { clipId: 'c1', muted: false } };
        const batchContext: HandlerValidationContext = { actions: [unguarded], actionIndex: 1 };

        const entries = [
            entryFromDescribe(unguarded, handleMuteClip.describe(unguarded, context)),
            entryFromDescribe(guarded, handleMuteClip.describe(guarded, context)),
            entryFromDescribe(sameValue, handleMuteClip.describe(sameValue, context)),
            entryFromDescribe(missing, handleMuteClip.describe(missing, context)),
            entryFromDescribe(guarded, handleMuteClip.describe(guarded, batchContext)),
        ];
        expect(entries.map((entry) => handleMuteClip.validateSessionEntry?.(entry))).toEqual([
            true,
            true,
            true,
            true,
            true,
        ]);
    });

    it('rejects forged muteClip entries', () => {
        const action: AppAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true } };
        const inverse: AppAction = { type: 'muteClip', payload: { clipId: 'c1', muted: false, expectedMuted: true } };
        const redo: AppAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true, expectedMuted: false } };
        const forgeries: HandlerSessionActionEntry[] = [
            makeEntry(action, { type: 'muteClip', payload: { clipId: 'c1', muted: false } }, redo),
            makeEntry(action, inverse, { type: 'muteClip', payload: { clipId: 'c1', muted: true } }),
            makeEntry(
                action,
                { type: 'muteClip', payload: { clipId: 'c1', muted: false, expectedMuted: false } },
                redo
            ),
            makeEntry(action, inverse, {
                type: 'muteClip',
                payload: { clipId: 'c1', muted: false, expectedMuted: false },
            }),
            makeEntry(action, { type: 'muteClip', payload: { clipId: 'c2', muted: false, expectedMuted: true } }, redo),
            makeEntry(action, inverse, {
                type: 'muteClip',
                payload: { clipId: 'c2', muted: true, expectedMuted: false },
            }),
            makeEntry(
                action,
                { type: 'lockClip', payload: { clipId: 'c1', locked: false, expectedLocked: true } },
                redo
            ),
            makeEntry(action, inverse, { type: 'setClipColor', payload: { clipId: 'c1', color: 'red' } }),
            makeEntry(action, null, redo),
            makeEntry(action, inverse, undefined),
            makeEntry({ type: 'lockClip', payload: { clipId: 'c1', locked: true } }, inverse, redo),
        ];
        expect(forgeries.map((entry) => handleMuteClip.validateSessionEntry?.(entry))).toEqual(
            forgeries.map(() => false)
        );
    });

    it('accepts and rejects lockClip, renameClip, and setClipColor entries with their own fields', () => {
        const lockAction: LockAction = { type: 'lockClip', payload: { clipId: 'c1', locked: true } };
        const lockDescribed = entryFromDescribe(lockAction, handleLockClip.describe(lockAction, context));
        const renameAction: RenameAction = { type: 'renameClip', payload: { clipId: 'c1', name: 'New' } };
        const renameDescribed = entryFromDescribe(renameAction, handleRenameClip.describe(renameAction, context));
        const colorAction: ColorAction = { type: 'setClipColor', payload: { clipId: 'c1', color: '#123456' } };
        const colorDescribed = entryFromDescribe(colorAction, handleSetClipColor.describe(colorAction, context));

        expect(handleLockClip.validateSessionEntry?.(lockDescribed)).toBe(true);
        expect(handleRenameClip.validateSessionEntry?.(renameDescribed)).toBe(true);
        expect(handleSetClipColor.validateSessionEntry?.(colorDescribed)).toBe(true);

        expect(
            handleLockClip.validateSessionEntry?.(
                makeEntry(
                    lockAction,
                    { type: 'lockClip', payload: { clipId: 'c1', locked: false } },
                    { type: 'lockClip', payload: { clipId: 'c1', locked: true, expectedLocked: false } }
                )
            )
        ).toBe(false);
        expect(
            handleRenameClip.validateSessionEntry?.(
                makeEntry(
                    renameAction,
                    { type: 'renameClip', payload: { clipId: 'c1', name: 'Old', expectedName: 'Wrong' } },
                    { type: 'renameClip', payload: { clipId: 'c1', name: 'New', expectedName: 'Old' } }
                )
            )
        ).toBe(false);
        expect(
            handleSetClipColor.validateSessionEntry?.(
                makeEntry(
                    colorAction,
                    { type: 'setClipColor', payload: { clipId: 'c1', color: '#ff0000', expectedColor: '#123456' } },
                    { type: 'setClipColor', payload: { clipId: 'c2', color: '#123456', expectedColor: '#ff0000' } }
                )
            )
        ).toBe(false);
    });

    it('covers absent-clip null-inverse and unguarded-leg checks on the remaining clip handlers', () => {
        const missingLock: LockAction = { type: 'lockClip', payload: { clipId: 'missing', locked: true } };
        const lockAbsent = entryFromDescribe(missingLock, handleLockClip.describe(missingLock, context));
        const missingColor: ColorAction = { type: 'setClipColor', payload: { clipId: 'missing', color: 'blue' } };
        const colorAbsent = entryFromDescribe(missingColor, handleSetClipColor.describe(missingColor, context));

        expect(lockAbsent.inverseAction).toBeNull();
        expect(colorAbsent.inverseAction).toBeNull();
        expect(handleLockClip.validateSessionEntry?.(lockAbsent)).toBe(true);
        expect(handleSetClipColor.validateSessionEntry?.(colorAbsent)).toBe(true);

        const renameAction: RenameAction = { type: 'renameClip', payload: { clipId: 'c1', name: 'New' } };
        const renameUnguardedLeg = makeEntry(
            renameAction,
            { type: 'renameClip', payload: { clipId: 'c1', name: 'Old', expectedName: 'New' } },
            { type: 'renameClip', payload: { clipId: 'c1', name: 'New' } }
        );
        const colorAction: ColorAction = { type: 'setClipColor', payload: { clipId: 'c1', color: 'blue' } };
        const colorUnguardedLeg = makeEntry(
            colorAction,
            { type: 'setClipColor', payload: { clipId: 'c1', color: 'red' } },
            { type: 'setClipColor', payload: { clipId: 'c1', color: 'blue', expectedColor: 'red' } }
        );
        expect(handleRenameClip.validateSessionEntry?.(renameUnguardedLeg)).toBe(false);
        expect(handleSetClipColor.validateSessionEntry?.(colorUnguardedLeg)).toBe(false);
    });

    it('isolates the six validators from each other', () => {
        seedWarpStore(2, 'repitch');
        const muteAction: MuteAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true } };
        const muteEntry = entryFromDescribe(muteAction, handleMuteClip.describe(muteAction, context));
        const warpPitchAction: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 5 } };
        const warpPitchEntry = entryFromDescribe(warpPitchAction, handleSetWarpPitchShift.describe(warpPitchAction));
        const validators = [
            handleMuteClip.validateSessionEntry,
            handleLockClip.validateSessionEntry,
            handleRenameClip.validateSessionEntry,
            handleSetClipColor.validateSessionEntry,
            handleSetWarpPitchShift.validateSessionEntry,
            handleSetWarpAlgorithm.validateSessionEntry,
        ];
        expect(validators.map((validate) => validate?.(muteEntry))).toEqual([true, false, false, false, false, false]);
        expect(validators.map((validate) => validate?.(warpPitchEntry))).toEqual([
            false,
            false,
            false,
            false,
            true,
            false,
        ]);
    });
});

describe('warp createExpectedValueHandler validateSessionEntry', () => {
    afterEach(() => {
        audioWarpStore.set(null);
    });

    it('accepts describe round-trips for setWarpPitchShift including clamped, -0, and batch values', () => {
        const plain: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: -5 } };
        const guarded: PitchAction = {
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 5, expectedSemitones: 3 },
        };
        const high: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 30 } };
        const low: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: -30 } };
        const negZero: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: -0 } };
        const batchContext: HandlerValidationContext = { actions: [high], actionIndex: 1 };

        seedWarpStore(30, 'repitch');
        const outOfRangeStore = entryFromDescribe(plain, handleSetWarpPitchShift.describe(plain));
        seedWarpStore(3, 'repitch');
        const entries = [
            outOfRangeStore,
            entryFromDescribe(plain, handleSetWarpPitchShift.describe(plain)),
            entryFromDescribe(guarded, handleSetWarpPitchShift.describe(guarded)),
            entryFromDescribe(high, handleSetWarpPitchShift.describe(high)),
            entryFromDescribe(low, handleSetWarpPitchShift.describe(low)),
            entryFromDescribe(negZero, handleSetWarpPitchShift.describe(negZero)),
            entryFromDescribe(guarded, handleSetWarpPitchShift.describe(guarded, batchContext)),
        ];
        expect(entries.map((entry) => handleSetWarpPitchShift.validateSessionEntry?.(entry))).toEqual(
            entries.map(() => true)
        );

        audioWarpStore.set(null);
        const absent = entryFromDescribe(plain, handleSetWarpPitchShift.describe(plain));
        expect(absent.inverseAction).toBeNull();
        expect(handleSetWarpPitchShift.validateSessionEntry?.(absent)).toBe(true);
    });

    it('rejects forged setWarpPitchShift entries including raw unclamped guards', () => {
        const highAction: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 30 } };
        const validInverse: AppAction = {
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 3, expectedSemitones: 24 },
        };
        const validRedo: AppAction = {
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 24, expectedSemitones: 3 },
        };
        const forgeries: HandlerSessionActionEntry[] = [
            makeEntry(
                highAction,
                { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 3, expectedSemitones: 30 } },
                validRedo
            ),
            makeEntry(highAction, validInverse, {
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: 30, expectedSemitones: 3 },
            }),
            makeEntry(highAction, validInverse, {
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: 24, expectedSemitones: 4 },
            }),
            makeEntry(highAction, { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 3 } }, validRedo),
            makeEntry(highAction, validInverse, {
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: 24 },
            }),
            makeEntry(
                highAction,
                { type: 'setWarpPitchShift', payload: { clipId: 'other', semitones: 3, expectedSemitones: 24 } },
                validRedo
            ),
            makeEntry(highAction, validInverse, undefined),
            makeEntry(highAction, null, validRedo),
            makeEntry(
                highAction,
                {
                    type: 'setWarpAlgorithm',
                    payload: { clipId: 'c1', algorithm: 'wsola', expectedAlgorithm: 'repitch' },
                },
                validRedo
            ),
            makeEntry(
                { type: 'setWarpAlgorithm', payload: { clipId: 'c1', algorithm: 'wsola' } },
                validInverse,
                validRedo
            ),
        ];
        expect(forgeries.map((entry) => handleSetWarpPitchShift.validateSessionEntry?.(entry))).toEqual(
            forgeries.map(() => false)
        );
    });

    it('accepts describe round-trips for setWarpAlgorithm and rejects forgeries', () => {
        seedWarpStore(0, 'repitch');
        const action: AlgorithmAction = { type: 'setWarpAlgorithm', payload: { clipId: 'c1', algorithm: 'wsola' } };
        const described = entryFromDescribe(action, handleSetWarpAlgorithm.describe(action));
        expect(handleSetWarpAlgorithm.validateSessionEntry?.(described)).toBe(true);

        audioWarpStore.set(null);
        const absent = entryFromDescribe(action, handleSetWarpAlgorithm.describe(action));
        expect(handleSetWarpAlgorithm.validateSessionEntry?.(absent)).toBe(true);

        const inverse: AppAction = {
            type: 'setWarpAlgorithm',
            payload: { clipId: 'c1', algorithm: 'repitch', expectedAlgorithm: 'wsola' },
        };
        const redo: AppAction = {
            type: 'setWarpAlgorithm',
            payload: { clipId: 'c1', algorithm: 'wsola', expectedAlgorithm: 'repitch' },
        };
        const forgeries = [
            makeEntry(action, { type: 'setWarpAlgorithm', payload: { clipId: 'c1', algorithm: 'repitch' } }, redo),
            makeEntry(action, inverse, { type: 'setWarpAlgorithm', payload: { clipId: 'c1', algorithm: 'wsola' } }),
            makeEntry(
                action,
                {
                    type: 'setWarpAlgorithm',
                    payload: { clipId: 'c2', algorithm: 'repitch', expectedAlgorithm: 'wsola' },
                },
                redo
            ),
            makeEntry(action, inverse, {
                type: 'setWarpAlgorithm',
                payload: { clipId: 'c1', algorithm: 'other', expectedAlgorithm: 'repitch' },
            }),
            makeEntry(action, null, redo),
            makeEntry(action, inverse),
        ];
        expect(forgeries.map((entry) => handleSetWarpAlgorithm.validateSessionEntry?.(entry))).toEqual([
            false,
            false,
            false,
            false,
            false,
            false,
        ]);
    });
});
