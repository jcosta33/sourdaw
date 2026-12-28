import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    type AppAction,
    type HandlerDescribeResult,
    type HandlerSessionActionEntry,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { handleLockClip } from '../handleLockClip';
import { handleMuteClip } from '../handleMuteClip';
import { handleRenameClip } from '../handleRenameClip';
import { handleSetClipColor } from '../handleSetClipColor';

type MuteAction = Extract<AppAction, { type: 'muteClip' }>;
type LockAction = Extract<AppAction, { type: 'lockClip' }>;
type RenameAction = Extract<AppAction, { type: 'renameClip' }>;
type ColorAction = Extract<AppAction, { type: 'setClipColor' }>;
type Validator = ((entry: HandlerSessionActionEntry) => boolean) | undefined;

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

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: trackMocks.getTrackStoreState,
}));
vi.mock('../../../useCases/clipEditing/muteClip', () => ({ muteClip: vi.fn() }));
vi.mock('../../../useCases/clipEditing/lockClip', () => ({ lockClip: vi.fn() }));
vi.mock('../../../useCases/clipEditing/renameClip', () => ({ renameClip: vi.fn() }));
vi.mock('../../../useCases/clipEditing/setClipColor', () => ({ setClipColor: vi.fn() }));

const context: HandlerValidationContext = { actions: [], actionIndex: 0 };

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

function expectAllRejected(validate: Validator, candidates: readonly HandlerSessionActionEntry[]): void {
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
        expect(validate?.(candidate)).toBe(false);
    }
}

describe('clip createExpectedValueHandler validateSessionEntry (#9526)', () => {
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
        expect(handleMuteClip.validateSessionEntry).toBeDefined();
        expectAllRejected(handleMuteClip.validateSessionEntry, forgeries);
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

    it('isolates the four clip validators from each other', () => {
        const muteAction: MuteAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true } };
        const lockAction: LockAction = { type: 'lockClip', payload: { clipId: 'c1', locked: true } };
        const renameAction: RenameAction = { type: 'renameClip', payload: { clipId: 'c1', name: 'New' } };
        const colorAction: ColorAction = { type: 'setClipColor', payload: { clipId: 'c1', color: '#123456' } };
        const samples = [
            entryFromDescribe(muteAction, handleMuteClip.describe(muteAction, context)),
            entryFromDescribe(lockAction, handleLockClip.describe(lockAction, context)),
            entryFromDescribe(renameAction, handleRenameClip.describe(renameAction, context)),
            entryFromDescribe(colorAction, handleSetClipColor.describe(colorAction, context)),
        ];
        const validators = [
            handleMuteClip.validateSessionEntry,
            handleLockClip.validateSessionEntry,
            handleRenameClip.validateSessionEntry,
            handleSetClipColor.validateSessionEntry,
        ];
        const matrix = validators.map((validate) => samples.map((sample) => validate?.(sample)));
        expect(matrix).toEqual([
            [true, false, false, false],
            [false, true, false, false],
            [false, false, true, false],
            [false, false, false, true],
        ]);
    });
});
