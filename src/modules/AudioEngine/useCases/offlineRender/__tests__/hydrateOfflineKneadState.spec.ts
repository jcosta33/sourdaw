import { afterEach, describe, expect, it, vi } from 'vitest';

import { type ClipKneadState } from '#/modules/Arrangement/stores';

import { hydrateOfflineKneadState } from '../hydrateOfflineKneadState';

class FakeAudioWorkletNode {
    readonly port = { postMessage: vi.fn() };
}

function makeEntry(deviceType = 'knead') {
    const node = new FakeAudioWorkletNode();
    return {
        entry: { deviceType, node: { inputNode: node as unknown as AudioNode } },
        postMessage: node.port.postMessage,
    };
}

function makeState(overrides: Partial<ClipKneadState> = {}): ClipKneadState {
    return {
        blobs: [
            {
                id: 'blob-1',
                startTime: 0.5,
                endTime: 1.5,
                pitchCenterCents: 6200,
                originalPitchCenterCents: 6000,
                pitchCurveCents: [6000, 6200],
                voicedConfidence: 0.95,
            },
        ],
        retuneSpeedMs: 35,
        humanizePercent: 15,
        formantPreserve: false,
        ...overrides,
    };
}

const projectBeatToSeconds = (beat: number): number => {
    const secondsByBeat: Record<number, number> = { 4: 2.5, 8: 4.5, 10: 5.5 };
    const seconds = secondsByBeat[beat];
    if (seconds === undefined) {
        throw new Error(`Unexpected beat ${beat}`);
    }
    return seconds;
};

const resolveTempoAtBeat = vi.fn((beat: number) => (beat >= 8 ? 100 : 120));

describe('hydrateOfflineKneadState', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('maps clip Knead state to source and song-time anchors before posting the offline clock', () => {
        vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
        const { entry, postMessage } = makeEntry();
        const firstState = makeState();
        const secondState = makeState({ retuneSpeedMs: 80, formantPreserve: true });

        hydrateOfflineKneadState({
            clips: [
                {
                    id: 'clip-a',
                    startBeat: 4,
                    endBeat: 8,
                    audioOffsetSeconds: 0.25,
                    kneadState: firstState,
                },
                {
                    id: 'clip-b',
                    startBeat: 8,
                    endBeat: 10,
                    audioOffsetBeats: 0.5,
                    kneadState: secondState,
                },
                { id: 'clip-without-knead', startBeat: 10, endBeat: 12 },
            ],
            deviceEntries: [entry],
            projectBeatToSeconds,
            resolveTempoAtBeat,
            regionStartSeconds: 0,
            warmupDelaySeconds: 0.25,
        });

        expect(resolveTempoAtBeat).toHaveBeenCalledWith(4);
        expect(resolveTempoAtBeat).toHaveBeenCalledWith(8);
        expect(postMessage.mock.calls).toEqual([
            [
                {
                    type: 'update-state',
                    clips: {
                        'clip-a': {
                            ...firstState,
                            startBeat: 4,
                            endBeat: 8,
                            startSeconds: 2.25,
                            startSongSeconds: 2.5,
                            endSongSeconds: 4.5,
                        },
                        'clip-b': {
                            ...secondState,
                            startBeat: 8,
                            endBeat: 10,
                            // 0.5 legacy beats at the clip-start tempo of 100 BPM is 0.3 s.
                            startSeconds: 4.2,
                            startSongSeconds: 4.5,
                            endSongSeconds: 5.5,
                        },
                    },
                },
            ],
            [{ type: 'offline-clock', offsetSeconds: -0.25 }],
        ]);
    });

    it('posts to every Knead strip on the track and leaves non-Knead devices untouched', () => {
        vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
        const first = makeEntry('knead');
        const second = makeEntry('KNEAD');
        const other = makeEntry('knead-lite');

        hydrateOfflineKneadState({
            clips: [],
            deviceEntries: [first.entry, other.entry, second.entry],
            projectBeatToSeconds,
            resolveTempoAtBeat,
            regionStartSeconds: 1,
            warmupDelaySeconds: 0.25,
        });

        for (const { postMessage } of [first, second]) {
            expect(postMessage.mock.calls).toEqual([
                [{ type: 'update-state', clips: {} }],
                [{ type: 'offline-clock', offsetSeconds: 0.75 }],
            ]);
        }
        expect(other.postMessage).not.toHaveBeenCalled();
    });

    it('does nothing for a track without a Knead strip', () => {
        vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
        const other = makeEntry('gluten');

        hydrateOfflineKneadState({
            clips: [],
            deviceEntries: [other.entry],
            projectBeatToSeconds,
            resolveTempoAtBeat,
            regionStartSeconds: 0,
        });

        expect(other.postMessage).not.toHaveBeenCalled();
    });

    it('defaults a missing warm-up to zero on the offline clock', () => {
        vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
        const { entry, postMessage } = makeEntry();

        hydrateOfflineKneadState({
            clips: [],
            deviceEntries: [entry],
            projectBeatToSeconds,
            resolveTempoAtBeat,
            regionStartSeconds: 1.5,
        });

        expect(postMessage.mock.calls).toEqual([
            [{ type: 'update-state', clips: {} }],
            [{ type: 'offline-clock', offsetSeconds: 1.5 }],
        ]);
    });
});
