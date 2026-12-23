import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { trackStore, type Track } from '#/modules/Arrangement/stores';

import { recordedControllerTakeState } from '../../../repositories/webMidi/recordedControllerTakeState';
import { bufferRecordedMidiCC } from '../bufferRecordedMidiCC';
import { takePendingOverdubPass } from '../takePendingOverdubPass';

function midiTrackWithClips(clips: Track['clips']): Track {
    return {
        id: 'track-midi',
        name: 'MIDI',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: true,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips,
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function resetTakeState(): void {
    recordedControllerTakeState.buffers.clear();
    recordedControllerTakeState.openedClipIds.clear();
    recordedControllerTakeState.committedClipIds.clear();
    recordedControllerTakeState.carriedOverClips.clear();
    recordedControllerTakeState.heldPedalSeeds.clear();
    recordedControllerTakeState.bendRangeSeeds.clear();
    recordedControllerTakeState.heldWheelSeeds.clear();
}

describe('takePendingOverdubPass', () => {
    beforeEach(() => {
        resetTakeState();
        trackStore.set({
            tracks: [
                midiTrackWithClips([
                    {
                        id: 'opened-clip',
                        trackId: 'track-midi',
                        name: 'Opened',
                        startBeat: 0,
                        endBeat: 4,
                        type: 'midi',
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '',
                        locked: false,
                        muted: false,
                    },
                    {
                        id: 'existing-clip',
                        trackId: 'track-midi',
                        name: 'Existing',
                        startBeat: 8,
                        endBeat: 12,
                        type: 'midi',
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '',
                        locked: false,
                        muted: false,
                    },
                ]),
            ],
            selectedTrackId: 'track-midi',
            ghostClips: [],
        });
    });

    afterEach(() => {
        resetTakeState();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('returns null and leaves excluded clip buffers intact even when openedClipIds does not list them', () => {
        bufferRecordedMidiCC({
            clipId: 'opened-clip',
            row: { controller: 1, value: 64, beat: 1, channel: 0 },
        });

        expect(takePendingOverdubPass(['opened-clip'])).toBeNull();
        expect(recordedControllerTakeState.buffers.get('opened-clip')?.cc).toHaveLength(1);
    });

    it('detaches only non-excluded existing-clip buffers when both opened and overdub buffers exist', async () => {
        bufferRecordedMidiCC({
            clipId: 'opened-clip',
            row: { controller: 1, value: 64, beat: 1, channel: 0 },
        });
        bufferRecordedMidiCC({
            clipId: 'existing-clip',
            row: { controller: 1, value: 96, beat: 2, channel: 0 },
        });

        const pass = takePendingOverdubPass(['opened-clip']);
        expect(pass).not.toBeNull();
        expect(recordedControllerTakeState.buffers.get('opened-clip')?.cc).toHaveLength(1);
        expect(recordedControllerTakeState.buffers.has('existing-clip')).toBe(false);

        let plannedClipIds: string[] = [];
        await pass!.runInOrder(async (action) => {
            plannedClipIds = action?.payload.clips.map((clip) => clip.clipId) ?? [];
        });
        expect(plannedClipIds).toEqual(['existing-clip']);
    });
});
