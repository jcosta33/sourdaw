import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    getMacroHandlers,
    redo,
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
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { isCrossfadeClipsSessionEntry } from '../isCrossfadeClipsSessionEntry';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function seedAudioClip(overrides: Parameters<typeof ClipDummy.create>[0] = {}) {
    const clip = ClipDummy.create({
        id: 'clip-1',
        trackId: 'track-1',
        type: 'audio',
        audioBufferId: 'buf-1',
        audioOffsetBeats: 0,
        audioOffsetSeconds: 0,
        startBeat: 0,
        endBeat: 10,
        fadeInBeats: 0,
        fadeOutBeats: 4,
        ...overrides,
    });
    const track = TrackDummy.create({
        id: 'track-1',
        name: 'Audio',
        kind: 'audio',
        clips: [clip],
    });
    trackStore.set({ tracks: [track], selectedTrackId: 'track-1', ghostClips: [] });
    flushAutomergeStorageWrites();
}

describe('partial clip fade undo/redo through executeAppAction', () => {
    let unsubscribe = () => {};

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('partial fade undo redo integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        const bus = createEventBus<NotificationEvents>();
        unsubscribe = bus.on('ui.notify', () => undefined);
        setNotificationEventBus(bus);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        tempoMapStore.set({ changes: [] });
        transportStore.set({ ...defaultTransportState, tempo: 120, isPlaying: false, isRecording: false });
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getMacroHandlers());
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribe();
        Container.clear();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        tempoMapStore.set({ changes: [] });
        transportStore.set(defaultTransportState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('undoes setClipFade restoring partial fade endpoints and then undoes the preceding splitClip cleanly', async () => {
        seedAudioClip();
        const original = structuredClone(trackStore.value!.tracks[0]!.clips[0]!);

        await executeAppAction({
            type: 'splitClip',
            payload: { clipId: 'clip-1', beat: 8 },
        });
        const afterSplit = structuredClone(trackStore.value!.tracks[0]!.clips);
        expect(afterSplit).toHaveLength(2);
        const right = afterSplit.find((clip) => clip.id !== 'clip-1')!;
        expect(right.fadeOutStartGain).toBeCloseTo(0.5, 10);

        await executeAppAction({
            type: 'setClipFade',
            payload: { clipId: right.id, fadeInBeats: 0, fadeOutBeats: 1 },
        });
        const rightAfterFade = trackStore.value!.tracks[0]!.clips.find((clip) => clip.id === right.id)!;
        expect(rightAfterFade.fadeOutBeats).toBe(1);
        expect(Object.hasOwn(rightAfterFade, 'fadeOutStartGain')).toBe(false);

        await undo();
        const rightAfterUndoFade = trackStore.value!.tracks[0]!.clips.find((clip) => clip.id === right.id)!;
        expect(rightAfterUndoFade.fadeOutBeats).toBeCloseTo(2, 10);
        expect(rightAfterUndoFade.fadeOutStartGain).toBeCloseTo(0.5, 10);

        await undo();
        expect(trackStore.value!.tracks[0]!.clips).toEqual([original]);

        await redo();
        const afterRedoSplit = trackStore.value!.tracks[0]!.clips.find((clip) => clip.id === right.id)!;
        expect(afterRedoSplit.fadeOutStartGain).toBeCloseTo(0.5, 10);

        await redo();
        const afterRedoFade = trackStore.value!.tracks[0]!.clips.find((clip) => clip.id === right.id)!;
        expect(afterRedoFade.fadeOutBeats).toBe(1);
        expect(Object.hasOwn(afterRedoFade, 'fadeOutStartGain')).toBe(false);
    });

    it('undoes crossfadeClips restoring partial fade endpoints and then undoes the preceding splitClip cleanly', async () => {
        seedAudioClip();
        const original = structuredClone(trackStore.value!.tracks[0]!.clips[0]!);

        await executeAppAction({
            type: 'splitClip',
            payload: { clipId: 'clip-1', beat: 8 },
        });
        const afterSplit = structuredClone(trackStore.value!.tracks[0]!.clips);
        const left = afterSplit.find((clip) => clip.id === 'clip-1')!;
        const right = afterSplit.find((clip) => clip.id !== 'clip-1')!;
        expect(left.fadeOutEndGain).toBeCloseTo(0.5, 10);

        await executeAppAction({
            type: 'crossfadeClips',
            payload: { clipAId: left.id, clipBId: right.id, durationBeats: 0.5 },
        });
        const leftAfterCrossfade = trackStore.value!.tracks[0]!.clips.find((clip) => clip.id === left.id)!;
        expect(Object.hasOwn(leftAfterCrossfade, 'fadeOutEndGain')).toBe(false);

        await undo();
        const leftAfterUndoCrossfade = trackStore.value!.tracks[0]!.clips.find((clip) => clip.id === left.id)!;
        expect(leftAfterUndoCrossfade.fadeOutBeats).toBeCloseTo(2, 10);
        expect(leftAfterUndoCrossfade.fadeOutEndGain).toBeCloseTo(0.5, 10);

        await undo();
        expect(trackStore.value!.tracks[0]!.clips).toEqual([original]);

        await redo();
        await redo();
        const leftAfterRedoCrossfade = trackStore.value!.tracks[0]!.clips.find((clip) => clip.id === left.id)!;
        expect(Object.hasOwn(leftAfterRedoCrossfade, 'fadeOutEndGain')).toBe(false);
    });

    it('validates partial fade captures in isCrossfadeClipsSessionEntry', () => {
        const previous = {
            clipAEndBeat: 4,
            clipAFadeOutBeats: 2,
            clipBStartBeat: 4,
            clipBFadeInBeats: 2,
            clipBAudioOffsetBeats: 2,
            clipAPartialFadeOut: { fadeOutEndGain: 0.5 },
            clipBPartialFadeIn: { fadeInStartGain: 0.5 },
        };
        const next = {
            clipAEndBeat: 4.25,
            clipAFadeOutBeats: 0.5,
            clipBStartBeat: 3.75,
            clipBFadeInBeats: 0.5,
            clipBAudioOffsetBeats: 1.75,
            clipAPartialFadeOut: {},
            clipBPartialFadeIn: {},
        };
        const validEntry = {
            action: { type: 'crossfadeClips' as const, payload: { clipAId: 'a', clipBId: 'b', durationBeats: 0.5 } },
            inverseAction: {
                type: 'restoreCrossfadeClips' as const,
                payload: { clipAId: 'a', clipBId: 'b', expected: next, replacement: previous },
            },
            redoAction: {
                type: 'restoreCrossfadeClips' as const,
                payload: { clipAId: 'a', clipBId: 'b', expected: previous, replacement: next },
            },
        };
        expect(isCrossfadeClipsSessionEntry(validEntry)).toBe(true);

        const outOfRange = {
            ...validEntry,
            inverseAction: {
                type: 'restoreCrossfadeClips' as const,
                payload: {
                    clipAId: 'a',
                    clipBId: 'b',
                    expected: next,
                    replacement: { ...previous, clipAPartialFadeOut: { fadeOutEndGain: 1.5 } },
                },
            },
            redoAction: {
                type: 'restoreCrossfadeClips' as const,
                payload: {
                    clipAId: 'a',
                    clipBId: 'b',
                    expected: { ...previous, clipAPartialFadeOut: { fadeOutEndGain: 1.5 } },
                    replacement: next,
                },
            },
        };
        expect(isCrossfadeClipsSessionEntry(outOfRange)).toBe(false);

        const nonEmptyNext = {
            ...validEntry,
            inverseAction: {
                type: 'restoreCrossfadeClips' as const,
                payload: {
                    clipAId: 'a',
                    clipBId: 'b',
                    expected: { ...next, clipAPartialFadeOut: { fadeOutEndGain: 0.5 } },
                    replacement: previous,
                },
            },
            redoAction: {
                type: 'restoreCrossfadeClips' as const,
                payload: {
                    clipAId: 'a',
                    clipBId: 'b',
                    expected: previous,
                    replacement: { ...next, clipAPartialFadeOut: { fadeOutEndGain: 0.5 } },
                },
            },
        };
        expect(isCrossfadeClipsSessionEntry(nonEmptyNext)).toBe(false);
    });
});
