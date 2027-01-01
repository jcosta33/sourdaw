import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import {
    clearHandlerRegistry,
    registerHandlerMap,
    type UndoHistoryStoreState,
    undoHistoryStore,
} from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { resolveClipLoopOriginAdvance } from '#/utils/clipLoopOrigin';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { type TrackClipStateSnapshot } from '../../../events/arrangementTrackSnapshots';
import { type Clip, createTrack } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { trimClipStart } from '../../../useCases/clipEditing/trimClipStart';
import { handleLockClip } from '../handleLockClip';
import { handleMuteClip } from '../handleMuteClip';
import { handleRestoreClipLoop } from '../handleRestoreClipLoop';
import { handleRestoreTrackClipStates } from '../handleRestoreTrackClipStates';
import { handleSetClipColor } from '../handleSetClipColor';
import { handleSetClipFade } from '../handleSetClipFade';
import { handleSetClipFollowAction } from '../handleSetClipFollowAction';
import { handleSetClipLoop } from '../handleSetClipLoop';
import { handleSetClipLoopLength } from '../handleSetClipLoopLength';
import { handleTrimClipEnd } from '../handleTrimClipEnd';
import { isSetClipLoopSessionEntry } from '../isClipLoopSessionEntry';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const clip: Clip = {
    id: 'clip-1',
    trackId: 'track-1',
    name: 'Verse',
    startBeat: 0,
    endBeat: 8,
    type: 'audio',
    fadeInBeats: 0.25,
    fadeOutBeats: 0.5,
    gain: 1,
    color: '#112233',
    locked: false,
    muted: false,
    loopEnabled: false,
};

function seedClip(includeLoopEnabled = true): void {
    const seededClip = { ...clip };
    if (!includeLoopEnabled) {
        delete seededClip.loopEnabled;
    }
    const track = { ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }), clips: [seededClip] };
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
}

function seedLoopedClipEndingAt(endBeat: number): void {
    const loopedClip = { ...clip, loopEnabled: true, endBeat };
    const track = { ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }), clips: [loopedClip] };
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
}

describe('clip metadata handler replay', () => {
    beforeEach(seedClip);

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('captures guarded lock undo and redo actions', () => {
        const action = { type: 'lockClip', payload: { clipId: clip.id, locked: true } } as const;

        expect(handleLockClip.describe(action)).toEqual({
            label: 'Lock clip',
            inverseAction: {
                type: 'lockClip',
                payload: { clipId: clip.id, locked: false, expectedLocked: true },
            },
            redoAction: {
                type: 'lockClip',
                payload: { clipId: clip.id, locked: true, expectedLocked: false },
            },
        });
        expect(handleLockClip.isNoop?.(action)).toBe(false);
        expect(handleLockClip.execute(action)).toEqual({ status: 'written' });
        expect(handleLockClip.isNoop?.(action)).toBe(true);
    });

    it('captures guarded mute undo and redo actions', () => {
        const action = { type: 'muteClip', payload: { clipId: clip.id, muted: true } } as const;

        expect(handleMuteClip.describe(action)).toEqual({
            label: 'Mute clip',
            inverseAction: {
                type: 'muteClip',
                payload: { clipId: clip.id, muted: false, expectedMuted: true },
            },
            redoAction: {
                type: 'muteClip',
                payload: { clipId: clip.id, muted: true, expectedMuted: false },
            },
        });
        expect(handleMuteClip.isNoop?.(action)).toBe(false);
        expect(handleMuteClip.execute(action)).toEqual({ status: 'written' });
        expect(handleMuteClip.isNoop?.(action)).toBe(true);
    });

    it('refuses stale color undo after a newer color edit', () => {
        const action = { type: 'setClipColor', payload: { clipId: clip.id, color: '#445566' } } as const;
        const description = handleSetClipColor.describe(action);

        expect(description).toEqual({
            label: 'Set clip color',
            inverseAction: {
                type: 'setClipColor',
                payload: { clipId: clip.id, color: '#112233', expectedColor: '#445566' },
            },
            redoAction: {
                type: 'setClipColor',
                payload: { clipId: clip.id, color: '#445566', expectedColor: '#112233' },
            },
        });
        expect(handleSetClipColor.execute(action)).toEqual({ status: 'written' });
        expect(
            handleSetClipColor.execute({ type: 'setClipColor', payload: { clipId: clip.id, color: '#778899' } })
        ).toEqual({ status: 'written' });
        expect(description.inverseAction?.type).toBe('setClipColor');
        if (description.inverseAction?.type !== 'setClipColor') {
            throw new Error('Expected color inverse action');
        }
        expect(handleSetClipColor.execute(description.inverseAction)).toEqual({ status: 'conflict' });
    });

    it('captures normalized fade replay and refuses a stale inverse', () => {
        const action = {
            type: 'setClipFade',
            payload: { clipId: clip.id, fadeInBeats: 1, fadeOutBeats: 2 },
        } as const;
        const description = handleSetClipFade.describe(action);

        expect(description).toEqual({
            label: 'Set clip fade',
            inverseAction: {
                type: 'setClipFade',
                payload: {
                    clipId: clip.id,
                    fadeInBeats: 0.25,
                    fadeOutBeats: 0.5,
                    expectedFadeInBeats: 1,
                    expectedFadeOutBeats: 2,
                },
            },
            redoAction: {
                type: 'setClipFade',
                payload: {
                    clipId: clip.id,
                    fadeInBeats: 1,
                    fadeOutBeats: 2,
                    expectedFadeInBeats: 0.25,
                    expectedFadeOutBeats: 0.5,
                },
            },
        });
        expect(handleSetClipFade.execute(action)).toEqual({ status: 'written' });
        expect(
            handleSetClipFade.execute({
                type: 'setClipFade',
                payload: { clipId: clip.id, fadeInBeats: 3, fadeOutBeats: 4 },
            })
        ).toEqual({ status: 'written' });
        expect(description.inverseAction?.type).toBe('setClipFade');
        if (description.inverseAction?.type !== 'setClipFade') {
            throw new Error('Expected fade inverse action');
        }
        expect(handleSetClipFade.execute(description.inverseAction)).toEqual({ status: 'conflict' });
    });

    it('captures guarded followAction undo/redo from absent, deletes key on undo, and restores on redo', () => {
        const action = { type: 'setClipFollowAction', payload: { clipId: clip.id, followAction: 'stop' } } as const;
        const description = handleSetClipFollowAction.describe(action);

        expect(description).toEqual({
            label: 'Set clip follow action',
            inverseAction: {
                type: 'setClipFollowAction',
                payload: { clipId: clip.id, followAction: null, expectedFollowAction: 'stop' },
            },
            redoAction: {
                type: 'setClipFollowAction',
                payload: { clipId: clip.id, followAction: 'stop', expectedFollowAction: null },
            },
        });
        expect(handleSetClipFollowAction.isNoop?.(action)).toBe(false);
        expect(
            handleSetClipFollowAction.isNoop?.({
                type: 'setClipFollowAction',
                payload: { clipId: clip.id, followAction: null },
            })
        ).toBe(true);

        expect(handleSetClipFollowAction.execute(action)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]?.followAction).toBe('stop');
        expect(handleSetClipFollowAction.isNoop?.(action)).toBe(true);

        if (
            description.inverseAction?.type !== 'setClipFollowAction' ||
            description.redoAction?.type !== 'setClipFollowAction'
        ) {
            throw new Error('Expected setClipFollowAction inverse and redo');
        }
        expect(handleSetClipFollowAction.execute(description.inverseAction)).toEqual({ status: 'written' });
        const restored = trackStore.value?.tracks[0]?.clips[0];
        expect(restored?.followAction).toBeUndefined();
        expect(Object.hasOwn(restored ?? {}, 'followAction')).toBe(false);

        expect(handleSetClipFollowAction.execute(description.redoAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]?.followAction).toBe('stop');
    });

    it('captures guarded clear followAction undo/redo from stop to null and restores stop on undo', () => {
        expect(
            handleSetClipFollowAction.execute({
                type: 'setClipFollowAction',
                payload: { clipId: clip.id, followAction: 'stop' },
            })
        ).toEqual({ status: 'written' });

        const clearAction = {
            type: 'setClipFollowAction',
            payload: { clipId: clip.id, followAction: null },
        } as const;
        const description = handleSetClipFollowAction.describe(clearAction);

        expect(description).toEqual({
            label: 'Clear clip follow action',
            inverseAction: {
                type: 'setClipFollowAction',
                payload: { clipId: clip.id, followAction: 'stop', expectedFollowAction: null },
            },
            redoAction: {
                type: 'setClipFollowAction',
                payload: { clipId: clip.id, followAction: null, expectedFollowAction: 'stop' },
            },
        });

        expect(handleSetClipFollowAction.execute(clearAction)).toEqual({ status: 'written' });
        const cleared = trackStore.value?.tracks[0]?.clips[0];
        expect(Object.hasOwn(cleared ?? {}, 'followAction')).toBe(false);

        if (description.inverseAction?.type !== 'setClipFollowAction') {
            throw new Error('Expected setClipFollowAction inverse');
        }
        expect(handleSetClipFollowAction.execute(description.inverseAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]?.followAction).toBe('stop');
    });

    it('refuses stale followAction inverse and redo after peer edits', () => {
        const setStop = {
            type: 'setClipFollowAction',
            payload: { clipId: clip.id, followAction: 'stop' },
        } as const;
        const setDescription = handleSetClipFollowAction.describe(setStop);
        expect(handleSetClipFollowAction.execute(setStop)).toEqual({ status: 'written' });
        expect(
            handleSetClipFollowAction.execute({
                type: 'setClipFollowAction',
                payload: { clipId: clip.id, followAction: 'play_next' },
            })
        ).toEqual({ status: 'written' });
        if (
            setDescription.inverseAction?.type !== 'setClipFollowAction' ||
            setDescription.redoAction?.type !== 'setClipFollowAction'
        ) {
            throw new Error('Expected setClipFollowAction inverse and redo');
        }
        expect(handleSetClipFollowAction.execute(setDescription.inverseAction)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks[0]?.clips[0]?.followAction).toBe('play_next');

        // Peer sets absent -> 'play_first' while a redo expects absent (null).
        expect(
            handleSetClipFollowAction.execute({
                type: 'setClipFollowAction',
                payload: { clipId: clip.id, followAction: 'play_first' },
            })
        ).toEqual({ status: 'written' });
        expect(handleSetClipFollowAction.execute(setDescription.redoAction)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks[0]?.clips[0]?.followAction).toBe('play_first');
    });

    it('validates setClipFollowAction session entries and rejects forged or malformed entries', () => {
        const setAction = { type: 'setClipFollowAction', payload: { clipId: clip.id, followAction: 'stop' } } as const;
        const setDesc = handleSetClipFollowAction.describe(setAction);
        const missingAction = {
            type: 'setClipFollowAction',
            payload: { clipId: 'missing-clip', followAction: 'stop' },
        } as const;
        const missingDesc = handleSetClipFollowAction.describe(missingAction);

        expect(
            handleSetClipFollowAction.validateSessionEntry?.({
                action: setAction,
                inverseAction: setDesc.inverseAction ?? null,
                redoAction: setDesc.redoAction,
            })
        ).toBe(true);
        expect(missingDesc.inverseAction).toBeNull();
        expect(
            handleSetClipFollowAction.validateSessionEntry?.({
                action: missingAction,
                inverseAction: null,
                redoAction: missingDesc.redoAction,
            })
        ).toBe(true);

        const validRedo = setDesc.redoAction;
        if (!validRedo) {
            throw new Error('Expected setClipFollowAction redo');
        }
        // Persisted session entries are untrusted data: JSON.parse yields an untyped value, so no cast is needed.
        const invalidFollowActionEntry: HandlerSessionActionEntry = JSON.parse(`{
            "action": {
                "type": "setClipFollowAction",
                "payload": { "clipId": "${clip.id}", "followAction": "explode" }
            },
            "inverseAction": {
                "type": "setClipFollowAction",
                "payload": { "clipId": "${clip.id}", "followAction": null, "expectedFollowAction": "explode" }
            },
            "redoAction": {
                "type": "setClipFollowAction",
                "payload": { "clipId": "${clip.id}", "followAction": "explode", "expectedFollowAction": null }
            }
        }`);
        const invalidExpectedFollowActionEntry: HandlerSessionActionEntry = JSON.parse(`{
            "action": {
                "type": "setClipFollowAction",
                "payload": { "clipId": "${clip.id}", "followAction": "stop", "expectedFollowAction": "explode" }
            },
            "inverseAction": {
                "type": "setClipFollowAction",
                "payload": { "clipId": "${clip.id}", "followAction": null, "expectedFollowAction": "stop" }
            },
            "redoAction": {
                "type": "setClipFollowAction",
                "payload": { "clipId": "${clip.id}", "followAction": "stop", "expectedFollowAction": null }
            }
        }`);
        const invalidEntries: readonly HandlerSessionActionEntry[] = [
            // Missing guard on inverse
            {
                action: setAction,
                inverseAction: { type: 'setClipFollowAction', payload: { clipId: clip.id, followAction: null } },
                redoAction: validRedo,
            },
            // Wrong clipId
            {
                action: setAction,
                inverseAction: {
                    type: 'setClipFollowAction',
                    payload: { clipId: 'other-clip', followAction: null, expectedFollowAction: 'stop' },
                },
                redoAction: validRedo,
            },
            // Invalid followAction enum value
            invalidFollowActionEntry,
            // Invalid expectedFollowAction enum value
            invalidExpectedFollowActionEntry,
            // Wrong action type
            {
                action: setAction,
                inverseAction: {
                    type: 'setClipColor',
                    payload: { clipId: clip.id, color: '#000', expectedColor: '#111' },
                },
                redoAction: validRedo,
            },
            // Mismatched inverse/redo expectations
            {
                action: setAction,
                inverseAction: {
                    type: 'setClipFollowAction',
                    payload: { clipId: clip.id, followAction: 'play_next', expectedFollowAction: 'stop' },
                },
                redoAction: validRedo,
            },
        ];
        for (const candidate of invalidEntries) {
            expect(handleSetClipFollowAction.validateSessionEntry?.(candidate)).toBe(false);
        }
    });

    it('captures exact guarded loop undo and redo actions', () => {
        const action = { type: 'setClipLoop', payload: { clipId: clip.id, enabled: true } } as const;

        expect(handleSetClipLoop.describe(action)).toEqual({
            label: 'Enable clip loop',
            inverseAction: {
                type: 'restoreClipLoop',
                payload: {
                    clipId: clip.id,
                    expected: { present: true, enabled: true, loopOriginBeat: 0, loopLength: 8 },
                    // The enable's inverse records the pre-enable anchor state
                    // explicitly (#5198): this clip carried none, so the undo
                    // removes the key the enable minted. The loop length the
                    // enable writes reads the same way (#8996).
                    replacement: { present: true, enabled: false, loopOriginBeat: null, loopLength: null },
                },
            },
            redoAction: {
                type: 'restoreClipLoop',
                payload: {
                    clipId: clip.id,
                    expected: { present: true, enabled: false, loopOriginBeat: null, loopLength: null },
                    replacement: { present: true, enabled: true, loopOriginBeat: 0, loopLength: 8 },
                },
            },
        });
        expect(handleSetClipLoop.isNoop?.(action)).toBe(false);
        expect(handleSetClipLoop.execute(action)).toEqual({ status: 'written' });
        expect(handleSetClipLoop.isNoop?.(action)).toBe(true);
    });

    it.each([0, -2, Number.NaN, Number.POSITIVE_INFINITY])(
        'normalizes an unusable stored loop length (%s) when the loop turns on',
        (corrupt) => {
            const seededClip = { ...clip, loopEnabled: false, loopLength: corrupt };
            const track = { ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }), clips: [seededClip] };
            trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
            const action = { type: 'setClipLoop', payload: { clipId: clip.id, enabled: true } } as const;

            const description = handleSetClipLoop.describe(action);

            expect(description.inverseAction).toEqual({
                type: 'restoreClipLoop',
                payload: {
                    clipId: clip.id,
                    expected: { present: true, enabled: true, loopOriginBeat: 0, loopLength: 8 },
                    replacement: { present: true, enabled: false, loopOriginBeat: null, loopLength: null },
                },
            });
            expect(description.redoAction).toEqual({
                type: 'restoreClipLoop',
                payload: {
                    clipId: clip.id,
                    expected: { present: true, enabled: false, loopOriginBeat: null, loopLength: null },
                    replacement: { present: true, enabled: true, loopOriginBeat: 0, loopLength: 8 },
                },
            });
            const inverseAction = description.inverseAction;
            const redoAction = description.redoAction;
            if (inverseAction?.type !== 'restoreClipLoop' || redoAction?.type !== 'restoreClipLoop') {
                throw new Error('Expected recorded loop actions');
            }
            expect(
                isSetClipLoopSessionEntry({
                    action,
                    inverseAction,
                    redoAction,
                })
            ).toBe(true);

            expect(handleSetClipLoop.execute(action)).toEqual({ status: 'written' });
            expect(trackStore.value?.tracks[0]?.clips[0]?.loopLength).toBe(8);

            expect(handleRestoreClipLoop.execute(inverseAction)).toEqual({ status: 'written' });
            const restored = trackStore.value?.tracks[0]?.clips[0];
            expect(restored?.loopEnabled).toBe(false);
            expect(Object.hasOwn(restored ?? {}, 'loopLength')).toBe(false);

            expect(handleRestoreClipLoop.execute(redoAction)).toEqual({ status: 'written' });
            expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
                loopEnabled: true,
                loopOriginBeat: 0,
                loopLength: 8,
            });
        }
    );

    it('captures presence-aware guarded loop-length undo and redo actions', () => {
        const action = { type: 'setClipLoopLength', payload: { clipId: clip.id, loopLength: 4 } } as const;

        expect(handleSetClipLoopLength.describe(action)).toEqual({
            label: 'Set clip loop length to 4 beats; clip looping is disabled, so the stored length is dormant until enabled',
            inverseAction: {
                type: 'restoreClipLoopLength',
                payload: {
                    clipId: clip.id,
                    expected: { present: true, value: 4 },
                    replacement: { present: false, value: 0 },
                },
            },
            redoAction: {
                type: 'restoreClipLoopLength',
                payload: {
                    clipId: clip.id,
                    expected: { present: false, value: 0 },
                    replacement: { present: true, value: 4 },
                },
            },
        });
    });

    it('validates recorded end-trim loop changes and refuses a tampered redo', () => {
        const seededClip = { ...clip, loopEnabled: true };
        const track = { ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }), clips: [seededClip] };
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        const action = { type: 'trimClipEnd', payload: { clipId: clip.id, newEndBeat: 12 } } as const;

        const description = handleTrimClipEnd.describe(action);

        expect(description.inverseAction).toEqual({
            type: 'trimClipEnd',
            payload: {
                clipId: clip.id,
                newEndBeat: 8,
                expectedEndBeat: 12,
                loopChange: {
                    from: { loopLength: 8, loopOriginBeat: 0 },
                    to: { loopLength: null, loopOriginBeat: null },
                },
            },
        });
        expect(description.redoAction).toEqual({
            type: 'trimClipEnd',
            payload: {
                clipId: clip.id,
                newEndBeat: 12,
                expectedEndBeat: 8,
                loopChange: {
                    from: { loopLength: null, loopOriginBeat: null },
                    to: { loopLength: 8, loopOriginBeat: 0 },
                },
            },
        });
        if (description.inverseAction?.type !== 'trimClipEnd' || description.redoAction?.type !== 'trimClipEnd') {
            throw new Error('Expected recorded trim actions');
        }
        const inverse = description.inverseAction;
        const redo = description.redoAction;
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction: inverse,
                redoAction: redo,
            })
        ).toBe(true);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction: {
                    type: 'trimClipEnd',
                    payload: { clipId: clip.id, newEndBeat: 8, expectedEndBeat: 12 },
                },
                redoAction: {
                    type: 'trimClipEnd',
                    payload: { clipId: clip.id, newEndBeat: 12, expectedEndBeat: 8 },
                },
            })
        ).toBe(true);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction: {
                    ...inverse,
                    payload: {
                        ...inverse.payload,
                        loopChange: {
                            from: { loopLength: 8 },
                            to: { loopLength: 3 },
                        },
                    },
                },
                redoAction: redo,
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction: {
                    ...inverse,
                    payload: {
                        ...inverse.payload,
                        loopChange: {
                            from: { loopLength: 8 },
                            to: { loopLength: 8 },
                        },
                    },
                },
                redoAction: redo,
            })
        ).toBe(false);

        expect(handleTrimClipEnd.execute(action)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
            endBeat: 12,
            loopLength: 8,
            loopOriginBeat: 0,
        });
        expect(
            handleTrimClipEnd.execute(inverse, {
                actions: [inverse],
                actionIndex: 0,
                replaysRecordedHistory: true,
            })
        ).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ endBeat: 8, loopEnabled: true });
        expect(Object.hasOwn(trackStore.value?.tracks[0]?.clips[0] ?? {}, 'loopLength')).toBe(false);

        const tamperedInverse = {
            ...inverse,
            payload: {
                ...inverse.payload,
                loopChange: {
                    from: { loopLength: 3, loopOriginBeat: 0 },
                    to: { loopLength: null, loopOriginBeat: null },
                },
            },
        };
        const tamperedRedo = {
            ...redo,
            payload: {
                ...redo.payload,
                loopChange: {
                    from: { loopLength: null, loopOriginBeat: null },
                    to: { loopLength: 3, loopOriginBeat: 0 },
                },
            },
        };
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction: tamperedInverse,
                redoAction: tamperedRedo,
            })
        ).toBe(true);
        expect(handleTrimClipEnd.execute(tamperedRedo)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ endBeat: 8, loopEnabled: true });
        expect(Object.hasOwn(trackStore.value?.tracks[0]?.clips[0] ?? {}, 'loopLength')).toBe(false);
    });

    it('rejects ordinary trim legs whose guarded ends do not mirror', () => {
        const action = {
            type: 'trimClipEnd',
            payload: { clipId: clip.id, newEndBeat: 16, expectedEndBeat: 12 },
        } as const;
        const inverseAction = {
            type: 'trimClipEnd',
            payload: { clipId: clip.id, newEndBeat: 12, expectedEndBeat: 16 },
        } as const;
        const redoAction = {
            type: 'trimClipEnd',
            payload: { clipId: clip.id, newEndBeat: 16, expectedEndBeat: 12 },
        } as const;

        expect(handleTrimClipEnd.validateSessionEntry?.({ action, inverseAction, redoAction })).toBe(true);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction,
                redoAction: {
                    ...redoAction,
                    payload: { ...redoAction.payload, newEndBeat: 15 },
                },
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction: {
                    ...inverseAction,
                    payload: { ...inverseAction.payload, expectedEndBeat: 15 },
                },
                redoAction,
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction: {
                    type: 'trimClipEnd',
                    payload: { clipId: clip.id, newEndBeat: 12 },
                },
                redoAction,
            })
        ).toBe(false);
    });

    it('rejects mirrored trim loop changes whose inverse adds or redo removes fields', () => {
        const seededClip = { ...clip, loopEnabled: true, loopLength: 8, loopOriginBeat: 0 };
        const track = { ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }), clips: [seededClip] };
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        const action = { type: 'trimClipEnd', payload: { clipId: clip.id, newEndBeat: 12 } } as const;
        const inverseAddition = {
            type: 'trimClipEnd',
            payload: {
                clipId: clip.id,
                newEndBeat: 8,
                expectedEndBeat: 12,
                loopChange: {
                    from: { loopLength: null, loopOriginBeat: null },
                    to: { loopLength: 8, loopOriginBeat: 0 },
                },
            },
        } as const;
        const redoRemoval = {
            type: 'trimClipEnd',
            payload: {
                clipId: clip.id,
                newEndBeat: 12,
                expectedEndBeat: 8,
                loopChange: {
                    from: { loopLength: 8, loopOriginBeat: 0 },
                    to: { loopLength: null, loopOriginBeat: null },
                },
            },
        } as const;

        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction: inverseAddition,
                redoAction: redoRemoval,
            })
        ).toBe(false);
        const redoContext = {
            actions: [redoRemoval],
            actionIndex: 0,
            recordedRedo: { inverseAction: inverseAddition, isCurrent: () => true },
        };
        expect(handleTrimClipEnd.validate?.(redoRemoval, redoContext)).toBe(false);
        handleTrimClipEnd.describe(redoRemoval, redoContext);
        expect(handleTrimClipEnd.execute(redoRemoval)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
            endBeat: 8,
            loopLength: 8,
            loopOriginBeat: 0,
            loopEnabled: true,
        });
    });

    it('applies the reverse-role loop law only to revert entries with exact mirrors', () => {
        const noLoop = { loopLength: null, loopOriginBeat: null };
        const storedLoop = { loopLength: 8, loopOriginBeat: 0 };
        const addition = { from: noLoop, to: storedLoop };
        const removal = { from: storedLoop, to: noLoop };
        const removalAction = {
            type: 'trimClipEnd',
            payload: { clipId: clip.id, newEndBeat: 8, expectedEndBeat: 12, loopChange: removal },
        } as const;
        const additionAction = {
            type: 'trimClipEnd',
            payload: { clipId: clip.id, newEndBeat: 12, expectedEndBeat: 8, loopChange: addition },
        } as const;
        const legacyAction = {
            type: 'trimClipEnd',
            payload: { clipId: clip.id, newEndBeat: 8, expectedEndBeat: 12 },
        } as const;
        const legacyInverse = {
            type: 'trimClipEnd',
            payload: { clipId: clip.id, newEndBeat: 12, expectedEndBeat: 8 },
        } as const;

        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: removalAction,
                inverseAction: additionAction,
                redoAction: removalAction,
                forwardOrigin: 'revert',
            })
        ).toBe(true);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: additionAction,
                inverseAction: removalAction,
                redoAction: additionAction,
                forwardOrigin: 'revert',
            })
        ).toBe(true);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: legacyAction,
                inverseAction: legacyInverse,
                redoAction: legacyAction,
                forwardOrigin: 'revert',
            })
        ).toBe(true);

        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: removalAction,
                inverseAction: additionAction,
                redoAction: removalAction,
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: additionAction,
                inverseAction: removalAction,
                redoAction: additionAction,
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: removalAction,
                inverseAction: {
                    type: 'trimClipEnd',
                    payload: {
                        ...additionAction.payload,
                        loopChange: {
                            from: noLoop,
                            to: { loopLength: 4, loopOriginBeat: 0 },
                        },
                    },
                },
                redoAction: removalAction,
                forwardOrigin: 'revert',
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: additionAction,
                inverseAction: additionAction,
                redoAction: additionAction,
                forwardOrigin: 'revert',
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: removalAction,
                inverseAction: legacyInverse,
                redoAction: removalAction,
                forwardOrigin: 'revert',
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: removalAction,
                inverseAction: additionAction,
                redoAction: {
                    type: 'trimClipEnd',
                    payload: {
                        ...removalAction.payload,
                        loopChange: {
                            from: storedLoop,
                            to: { loopLength: 4, loopOriginBeat: 0 },
                        },
                    },
                },
                forwardOrigin: 'revert',
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: removalAction,
                inverseAction: additionAction,
                forwardOrigin: 'revert',
            })
        ).toBe(false);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: legacyAction,
                inverseAction: additionAction,
                redoAction: removalAction,
                forwardOrigin: 'revert',
            })
        ).toBe(false);
    });

    it('runs a recorded removal redo only for a mirrored revert entry', () => {
        const seededClip = { ...clip, loopEnabled: true, loopLength: 8, loopOriginBeat: 0, endBeat: 12 };
        const track = { ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }), clips: [seededClip] };
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        const removalAction = {
            type: 'trimClipEnd',
            payload: {
                clipId: clip.id,
                newEndBeat: 8,
                expectedEndBeat: 12,
                loopChange: {
                    from: { loopLength: 8, loopOriginBeat: 0 },
                    to: { loopLength: null, loopOriginBeat: null },
                },
            },
        } as const;
        const additionInverse = {
            type: 'trimClipEnd',
            payload: {
                clipId: clip.id,
                newEndBeat: 12,
                expectedEndBeat: 8,
                loopChange: {
                    from: { loopLength: null, loopOriginBeat: null },
                    to: { loopLength: 8, loopOriginBeat: 0 },
                },
            },
        } as const;
        const replay = {
            actions: [removalAction],
            actionIndex: 0,
            recordedRedo: {
                inverseAction: additionInverse,
                forwardOrigin: 'revert' as const,
                isCurrent: () => true,
            },
        };
        const mismatchedReplay = {
            ...replay,
            recordedRedo: {
                ...replay.recordedRedo,
                inverseAction: {
                    type: 'trimClipEnd' as const,
                    payload: {
                        ...additionInverse.payload,
                        loopChange: {
                            from: { loopLength: null, loopOriginBeat: null },
                            to: { loopLength: 4, loopOriginBeat: 0 },
                        },
                    },
                },
            },
        };

        expect(handleTrimClipEnd.validate?.(removalAction, replay)).toBe(true);
        expect(handleTrimClipEnd.validate?.(removalAction, mismatchedReplay)).toBe(false);
        expect(handleTrimClipEnd.execute(removalAction, mismatchedReplay)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
            endBeat: 12,
            loopEnabled: true,
            loopLength: 8,
            loopOriginBeat: 0,
        });

        expect(handleTrimClipEnd.execute(removalAction, replay)).toEqual({ status: 'written' });
        const trimmed = trackStore.value?.tracks[0]?.clips[0];
        expect(trimmed).toMatchObject({ endBeat: 8, loopEnabled: true });
        expect(Object.hasOwn(trimmed ?? {}, 'loopLength')).toBe(false);
        expect(Object.hasOwn(trimmed ?? {}, 'loopOriginBeat')).toBe(false);
    });

    it('refuses a fresh trim carrying a recorded loop change without writing', () => {
        seedLoopedClipEndingAt(12);
        const action = {
            type: 'trimClipEnd',
            payload: {
                clipId: clip.id,
                newEndBeat: 8,
                expectedEndBeat: 12,
                loopChange: {
                    from: { loopLength: 8, loopOriginBeat: 0 },
                    to: { loopLength: null, loopOriginBeat: null },
                },
            },
        } as const;
        const context = { actions: [action], actionIndex: 0 };

        expect(handleTrimClipEnd.validate?.(action, context)).toBe(false);
        expect(handleTrimClipEnd.execute(action, context)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ endBeat: 12, loopEnabled: true });
        expect(Object.hasOwn(trackStore.value?.tracks[0]?.clips[0] ?? {}, 'loopLength')).toBe(false);
    });

    it('accepts a described trim with no planned inverse and rejects a redo without one', () => {
        const action = { type: 'trimClipEnd', payload: { clipId: 'missing', newEndBeat: 16 } } as const;

        expect(handleTrimClipEnd.validateSessionEntry?.({ action, inverseAction: null })).toBe(true);
        expect(handleTrimClipEnd.validateSessionEntry?.({ action, inverseAction: null, redoAction: action })).toBe(
            false
        );
    });

    it('accepts inverse-only legacy trims but rejects a loop change without its redo', () => {
        seedLoopedClipEndingAt(12);
        const action = { type: 'trimClipEnd', payload: { clipId: clip.id, newEndBeat: 12 } } as const;
        const inverseAction = { type: 'trimClipEnd', payload: { clipId: clip.id, newEndBeat: 8 } } as const;

        expect(handleTrimClipEnd.validateSessionEntry?.({ action, inverseAction })).toBe(true);
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action,
                inverseAction: {
                    type: 'trimClipEnd',
                    payload: {
                        clipId: clip.id,
                        newEndBeat: 8,
                        loopChange: {
                            from: { loopLength: 8, loopOriginBeat: 0 },
                            to: { loopLength: null, loopOriginBeat: null },
                        },
                    },
                },
            })
        ).toBe(false);
    });

    it('replays inverse-only legacy trims without writing loop fields', () => {
        seedLoopedClipEndingAt(12);
        const action = { type: 'trimClipEnd', payload: { clipId: clip.id, newEndBeat: 12 } } as const;
        const inverseAction = { type: 'trimClipEnd', payload: { clipId: clip.id, newEndBeat: 8 } } as const;
        expect(
            handleTrimClipEnd.execute(inverseAction, {
                actions: [inverseAction],
                actionIndex: 0,
                replaysRecordedHistory: true,
            })
        ).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ endBeat: 8, loopEnabled: true });
        expect(Object.hasOwn(trackStore.value?.tracks[0]?.clips[0] ?? {}, 'loopLength')).toBe(false);
        expect(Object.hasOwn(trackStore.value?.tracks[0]?.clips[0] ?? {}, 'loopOriginBeat')).toBe(false);

        expect(
            handleTrimClipEnd.execute(action, {
                actions: [action],
                actionIndex: 0,
                recordedRedo: { inverseAction, isCurrent: () => true },
            })
        ).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ endBeat: 12, loopEnabled: true });
        expect(Object.hasOwn(trackStore.value?.tracks[0]?.clips[0] ?? {}, 'loopLength')).toBe(false);
        expect(Object.hasOwn(trackStore.value?.tracks[0]?.clips[0] ?? {}, 'loopOriginBeat')).toBe(false);
    });

    it('describes and executes a legacy loop-free replay without adding loop fields', () => {
        seedLoopedClipEndingAt(12);
        const inverseAction = { type: 'trimClipEnd', payload: { clipId: clip.id, newEndBeat: 8 } } as const;
        const replay = { actions: [inverseAction], actionIndex: 0, replaysRecordedHistory: true };

        const described = handleTrimClipEnd.describe(inverseAction, replay);
        expect(described).toMatchObject({
            inverseAction: {
                type: 'trimClipEnd',
                payload: { clipId: clip.id, newEndBeat: 12, expectedEndBeat: 8 },
            },
            redoAction: {
                type: 'trimClipEnd',
                payload: { clipId: clip.id, newEndBeat: 8, expectedEndBeat: 12 },
            },
        });
        expect(described.inverseAction).not.toHaveProperty('payload.loopChange');
        expect(handleTrimClipEnd.execute(inverseAction, replay)).toEqual({ status: 'written' });
        const trimmed = trackStore.value?.tracks[0]?.clips[0];
        expect(trimmed).toMatchObject({ endBeat: 8, loopEnabled: true });
        expect(Object.hasOwn(trimmed ?? {}, 'loopLength')).toBe(false);
        expect(Object.hasOwn(trimmed ?? {}, 'loopOriginBeat')).toBe(false);
    });

    it('describes a recorded loop removal as its exact mirror after a later loop-length change', () => {
        const seededClip = { ...clip, loopEnabled: true, loopLength: 2, loopOriginBeat: 0, endBeat: 12 };
        const track = { ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }), clips: [seededClip] };
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        const removal = {
            type: 'trimClipEnd',
            payload: {
                clipId: clip.id,
                newEndBeat: 8,
                expectedEndBeat: 12,
                loopChange: {
                    from: { loopLength: 4, loopOriginBeat: 0 },
                    to: { loopLength: null, loopOriginBeat: null },
                },
            },
        } as const;
        const replay = { actions: [removal], actionIndex: 0, replaysRecordedHistory: true };

        const described = handleTrimClipEnd.describe(removal, replay);
        expect(described.inverseAction).toMatchObject({
            type: 'trimClipEnd',
            payload: {
                loopChange: {
                    from: { loopLength: null, loopOriginBeat: null },
                    to: { loopLength: 4, loopOriginBeat: 0 },
                },
            },
        });
        expect(described.redoAction).toMatchObject({
            type: 'trimClipEnd',
            payload: {
                loopChange: {
                    from: { loopLength: 4, loopOriginBeat: 0 },
                    to: { loopLength: null, loopOriginBeat: null },
                },
            },
        });
        if (!described.inverseAction || !described.redoAction) {
            throw new Error('Expected the recorded trim mirror');
        }
        expect(
            handleTrimClipEnd.validateSessionEntry?.({
                action: removal,
                inverseAction: described.inverseAction,
                redoAction: described.redoAction,
                forwardOrigin: 'revert',
            })
        ).toBe(true);

        expect(handleTrimClipEnd.execute(removal, replay)).toEqual({ status: 'written' });
        const trimmed = trackStore.value?.tracks[0]?.clips[0];
        expect(trimmed).toMatchObject({ endBeat: 8, loopEnabled: true, loopLength: 2 });
        expect(Object.hasOwn(trimmed ?? {}, 'loopOriginBeat')).toBe(false);
    });

    it('restores an absent loopEnabled property exactly across undo and redo', () => {
        seedClip(false);
        const action = { type: 'setClipLoop', payload: { clipId: clip.id, enabled: true } } as const;
        const description = handleSetClipLoop.describe(action);

        expect(handleSetClipLoop.execute(action)).toEqual({ status: 'written' });
        expect(description.inverseAction?.type).toBe('restoreClipLoop');
        if (description.inverseAction?.type !== 'restoreClipLoop') {
            throw new Error('Expected exact loop inverse action');
        }
        expect(handleRestoreClipLoop.execute(description.inverseAction)).toEqual({ status: 'written' });
        const restoredClip = trackStore.value?.tracks[0]?.clips[0];
        expect(restoredClip).toBeDefined();
        expect(Object.hasOwn(restoredClip ?? {}, 'loopEnabled')).toBe(false);

        expect(description.redoAction?.type).toBe('restoreClipLoop');
        if (description.redoAction?.type !== 'restoreClipLoop') {
            throw new Error('Expected exact loop redo action');
        }
        expect(handleRestoreClipLoop.execute(description.redoAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]?.loopEnabled).toBe(true);
    });

    it('treats an own undefined loopEnabled property as durably absent', () => {
        const seededClip = { ...clip };
        Object.defineProperty(seededClip, 'loopEnabled', {
            configurable: true,
            enumerable: true,
            value: undefined,
            writable: true,
        });
        const track = { ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }), clips: [seededClip] };
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        const action = { type: 'setClipLoop', payload: { clipId: clip.id, enabled: true } } as const;
        const description = handleSetClipLoop.describe(action);

        expect(description.inverseAction).toEqual({
            type: 'restoreClipLoop',
            payload: {
                clipId: clip.id,
                expected: { present: true, enabled: true, loopOriginBeat: 0, loopLength: 8 },
                replacement: { present: false, enabled: false, loopOriginBeat: null, loopLength: null },
            },
        });
        expect(handleSetClipLoop.execute(action)).toEqual({ status: 'written' });
        if (description.inverseAction?.type !== 'restoreClipLoop') {
            throw new Error('Expected exact loop inverse action');
        }
        expect(handleRestoreClipLoop.execute(description.inverseAction)).toEqual({ status: 'written' });
        expect(Object.hasOwn(trackStore.value?.tracks[0]?.clips[0] ?? {}, 'loopEnabled')).toBe(false);
    });
});

describe('clip loop disable undo keeps the pre-disable anchor (#5198)', () => {
    beforeEach(seedClip);

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    function runEnableTrimDisable() {
        // Enable at 0 (anchor 0), trim the start to 4 (advance 4, region
        // offset 4 - advance 4 = 0), then disable — the document now holds
        // {loopEnabled: false, anchor 0, startBeat 4}.
        expect(handleSetClipLoop.execute({ type: 'setClipLoop', payload: { clipId: clip.id, enabled: true } })).toEqual(
            { status: 'written' }
        );
        expect(trimClipStart(clip.id, 4)).toBe(true);
        const disableAction = { type: 'setClipLoop', payload: { clipId: clip.id, enabled: false } } as const;
        const description = handleSetClipLoop.describe(disableAction);
        expect(handleSetClipLoop.execute(disableAction)).toEqual({ status: 'written' });
        return description;
    }

    it('restores the pre-disable anchor, advance, and loop window on undo', () => {
        const description = runEnableTrimDisable();
        if (description.inverseAction?.type !== 'restoreClipLoop') {
            throw new Error('Expected exact loop inverse action');
        }
        // The inverse records the anchor the clip carried before the disable,
        // and no length: a disable changes none.
        expect(description.inverseAction.payload.replacement).toEqual({
            present: true,
            enabled: true,
            loopOriginBeat: 0,
        });

        expect(handleRestoreClipLoop.execute(description.inverseAction)).toEqual({ status: 'written' });
        const restored = trackStore.value?.tracks[0]?.clips[0];
        expect(restored).toMatchObject({ loopEnabled: true, loopOriginBeat: 0, startBeat: 4 });
        const advance = resolveClipLoopOriginAdvance({
            startBeat: restored!.startBeat,
            loopOriginBeat: restored!.loopOriginBeat,
            loopEnabled: restored!.loopEnabled === true,
        });
        expect(advance).toBe(4);
        expect((restored!.audioOffsetBeats ?? 0) - advance).toBe(0);
    });
});

describe('clip loop enable undo removes the minted anchor (#5198)', () => {
    beforeEach(() => seedClip(false));

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    /** A whole-track restore entry captured while the clip was anchorless and never looped. */
    function capturedAnchorlessEntry(): TrackClipStateSnapshot {
        const track = trackStore.value?.tracks[0];
        const seededClip = track?.clips[0];
        if (!track || !seededClip) {
            throw new Error('Expected the seeded anchorless clip');
        }
        return {
            trackId: track.id,
            clips: [structuredClone(seededClip)],
            trackFields: {
                kind: track.kind,
                devices: structuredClone(track.devices),
                frozen: track.frozen,
                freezeState: structuredClone(track.freezeState),
                activeAlternativeId: track.activeAlternativeId,
                alternatives: structuredClone(track.alternatives),
            },
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            clipSatellites: [],
            clipAutomationLanes: [],
        };
    }

    it('restores the exact pre-enable anchor state and lets an older restore entry execute', () => {
        // An older whole-track restore captured this never-looped clip
        // anchorless, before the enable existed.
        const olderEntry = capturedAnchorlessEntry();

        const action = { type: 'setClipLoop', payload: { clipId: clip.id, enabled: true } } as const;
        const description = handleSetClipLoop.describe(action);
        expect(handleSetClipLoop.execute(action)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]?.loopOriginBeat).toBe(0);

        if (description.inverseAction?.type !== 'restoreClipLoop') {
            throw new Error('Expected exact loop inverse action');
        }
        // The inverse records the pre-enable anchor state: the clip carried none.
        expect(description.inverseAction.payload.replacement).toEqual({
            present: false,
            enabled: false,
            loopOriginBeat: null,
            loopLength: null,
        });

        expect(handleRestoreClipLoop.execute(description.inverseAction)).toEqual({ status: 'written' });
        const undone = trackStore.value?.tracks[0]?.clips[0];
        expect(Object.hasOwn(undone ?? {}, 'loopEnabled')).toBe(false);
        // The key the enable minted is gone with it.
        expect(Object.hasOwn(undone ?? {}, 'loopOriginBeat')).toBe(false);

        // The older entry's anchorless snapshot matches live state again, so
        // it executes instead of returning conflict and leaving a conflicted
        // entry that bricks the user's next undo.
        expect(
            handleRestoreTrackClipStates.execute({
                type: 'restoreTrackClipStates',
                payload: { expected: [olderEntry], replacement: [structuredClone(olderEntry)] },
            })
        ).toEqual({ status: 'written' });
    });
});

describe('legacy loop entries replay anchorless through the undo seam (#5198)', () => {
    /** The persisted action-entry shape, derived from Command's exported store contract. */
    type PersistedActionUndoEntry = Extract<UndoHistoryStoreState['past'][number], { kind: 'action' }>;

    function registerReplayHandlers(): void {
        clearHandlerRegistry();
        registerHandlerMap({
            setClipColor: handleSetClipColor,
            setClipLoop: handleSetClipLoop,
            restoreClipLoop: handleRestoreClipLoop,
            restoreTrackClipStates: handleRestoreTrackClipStates,
        });
    }

    /** The legacy disable-undo entry: recorded before the restore carried anchors. */
    function legacyDisableUndoEntry(): PersistedActionUndoEntry {
        return {
            kind: 'action',
            id: 'legacy-loop-undo',
            label: 'Disable clip loop',
            timestamp: 0,
            source: 'manual',
            action: { type: 'setClipLoop', payload: { clipId: clip.id, enabled: false } },
            // Keyless — decoding a pre-#5198 entry produces no anchor field.
            inverseAction: {
                type: 'restoreClipLoop',
                payload: {
                    clipId: clip.id,
                    expected: { present: true, enabled: false },
                    replacement: { present: true, enabled: true },
                },
            },
        };
    }

    /** The whole-track restore captured while the clip was looped and anchorless — the pre-disable state. */
    function legacyWholeTrackEntry(): TrackClipStateSnapshot {
        const track = trackStore.value?.tracks[0];
        const seededClip = track?.clips[0];
        if (!track || !seededClip) {
            throw new Error('Expected the seeded clip');
        }
        return {
            trackId: track.id,
            clips: [{ ...structuredClone(seededClip), loopEnabled: true }],
            trackFields: {
                kind: track.kind,
                devices: structuredClone(track.devices),
                frozen: track.frozen,
                freezeState: structuredClone(track.freezeState),
                activeAlternativeId: track.activeAlternativeId,
                alternatives: structuredClone(track.alternatives),
            },
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            clipSatellites: [],
            clipAutomationLanes: [],
        };
    }

    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('legacy loop anchor undo replay');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerReplayHandlers();
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        // The document after a legacy disable: looping off, and — the field
        // not existing yet — no anchor. The recorded inverse replays the
        // enable.
        seedClip();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('replays a keyless legacy loop inverse anchorless and lets a deeper legacy restore execute', async () => {
        // An older whole-track restore captured the clip looped and
        // anchorless — its pre-disable state.
        const olderEntry = legacyWholeTrackEntry();

        undoHistoryStore.set({ past: [legacyDisableUndoEntry()], future: [] });
        await undo();

        const restored = trackStore.value?.tracks[0]?.clips[0];
        expect(restored?.loopEnabled).toBe(true);
        // The replay restamped nothing: the pre-action clip carried no
        // anchor, and minting one at the enable would write a key into a
        // legacy document and make the older restore below conflict.
        expect(Object.hasOwn(restored ?? {}, 'loopOriginBeat')).toBe(false);
        expect(
            resolveClipLoopOriginAdvance({
                startBeat: restored!.startBeat,
                loopOriginBeat: restored!.loopOriginBeat,
                loopEnabled: restored!.loopEnabled === true,
            })
        ).toBe(0);

        // The older entry's anchorless snapshot matches live state again, so
        // it executes instead of returning conflict and bricking the undo
        // stack behind it.
        expect(
            handleRestoreTrackClipStates.execute({
                type: 'restoreTrackClipStates',
                payload: { expected: [olderEntry], replacement: [structuredClone(olderEntry)] },
            })
        ).toEqual({ status: 'written' });
    });

    it('reports undo conflict instead of silently consuming when a collaborator disabled loop', async () => {
        await executeAppAction({ type: 'setClipLoop', payload: { clipId: clip.id, enabled: true } });
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        // Collaborator disables loop while leaving loopOriginBeat updated
        expect(
            handleSetClipLoop.execute({ type: 'setClipLoop', payload: { clipId: clip.id, enabled: false } })
        ).toEqual({ status: 'written' });

        const result = await undo();

        expect(result.headConsumed).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });

    it('steps over a conflicted restoreClipLoop anchor head without overwriting the peer anchor', async () => {
        await executeAppAction({ type: 'setClipColor', payload: { clipId: clip.id, color: '#445566' } });
        await executeAppAction({ type: 'setClipLoop', payload: { clipId: clip.id, enabled: true } });
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
            loopEnabled: true,
            loopOriginBeat: 0,
            color: '#445566',
        });

        // A collaborator moves the anchor after the enable recorded its expected snapshot.
        expect(
            handleRestoreClipLoop.execute({
                type: 'restoreClipLoop',
                payload: {
                    clipId: clip.id,
                    expected: { present: true, enabled: true, loopOriginBeat: 0 },
                    replacement: { present: true, enabled: true, loopOriginBeat: 8 },
                },
            })
        ).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]?.loopOriginBeat).toBe(8);

        const result = await undo();

        expect(result.headConsumed).toBe(false);
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
            loopEnabled: true,
            loopOriginBeat: 8,
            color: clip.color,
        });
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.past[0]).toMatchObject({
            kind: 'action',
            action: { type: 'setClipLoop', payload: { clipId: clip.id, enabled: true } },
            inverseAction: {
                type: 'restoreClipLoop',
                payload: {
                    expected: { present: true, enabled: true, loopOriginBeat: 0 },
                },
            },
        });
        expect(
            undoHistoryStore.value?.future.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['setClipColor']);
    });
});

describe('clip loop disable undo keeps a never-anchored clip anchorless (#5198)', () => {
    /** A legacy looped clip: looping on, but saved before the anchor existed. */
    function seedLegacyLoopedClip(): void {
        // The base fixture carries no loopOriginBeat key, so the seed is
        // anchorless by construction — a pre-#4988 looped clip.
        const seededClip: Clip = { ...clip, loopEnabled: true };
        const track = { ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }), clips: [seededClip] };
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    }

    /** A whole-track restore entry captured while the clip was looped and anchorless. */
    function capturedAnchorlessLoopedEntry(): TrackClipStateSnapshot {
        const track = trackStore.value?.tracks[0];
        const seededClip = track?.clips[0];
        if (!track || !seededClip) {
            throw new Error('Expected the seeded anchorless looped clip');
        }
        return {
            trackId: track.id,
            clips: [structuredClone(seededClip)],
            trackFields: {
                kind: track.kind,
                devices: structuredClone(track.devices),
                frozen: track.frozen,
                freezeState: structuredClone(track.freezeState),
                activeAlternativeId: track.activeAlternativeId,
                alternatives: structuredClone(track.alternatives),
            },
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            clipSatellites: [],
            clipAutomationLanes: [],
        };
    }

    beforeEach(seedLegacyLoopedClip);

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('restores the exact pre-disable anchor state and lets an older restore entry execute', () => {
        // An older whole-track restore captured this looped clip anchorless,
        // before the anchor field existed.
        const olderEntry = capturedAnchorlessLoopedEntry();

        const action = { type: 'setClipLoop', payload: { clipId: clip.id, enabled: false } } as const;
        const description = handleSetClipLoop.describe(action);
        expect(handleSetClipLoop.execute(action)).toEqual({ status: 'written' });
        // The clip was never anchored, so the disable mints nothing either.
        expect(Object.hasOwn(trackStore.value?.tracks[0]?.clips[0] ?? {}, 'loopOriginBeat')).toBe(false);

        if (description.inverseAction?.type !== 'restoreClipLoop') {
            throw new Error('Expected exact loop inverse action');
        }
        // The inverse records the pre-disable anchor state explicitly: the
        // clip carried none. An anchorless entry here would decode as legacy
        // and the undo would replay the enable's restamp, minting an anchor
        // this clip never carried.
        expect(description.inverseAction.payload.replacement).toEqual({
            present: true,
            enabled: true,
            loopOriginBeat: null,
        });

        expect(handleRestoreClipLoop.execute(description.inverseAction)).toEqual({ status: 'written' });
        const undone = trackStore.value?.tracks[0]?.clips[0];
        expect(undone?.loopEnabled).toBe(true);
        // The undo minted no anchor.
        expect(Object.hasOwn(undone ?? {}, 'loopOriginBeat')).toBe(false);

        // The older entry's anchorless snapshot matches live state again, so
        // it executes instead of returning conflict and leaving a conflicted
        // entry that bricks the user's next undo.
        expect(
            handleRestoreTrackClipStates.execute({
                type: 'restoreTrackClipStates',
                payload: { expected: [olderEntry], replacement: [structuredClone(olderEntry)] },
            })
        ).toEqual({ status: 'written' });
    });
});
