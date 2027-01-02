import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetCrdtProjectAuthority } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';

import { type MidiStoreStateInput } from '../../../stores/midiStore';

const mocks = vi.hoisted(() => ({
    midi: { value: null as MidiStoreStateInput | null },
    activeRecordingRef: { current: [] as string[] },
    trackState: {
        value: null as { tracks: { id: string; clips: { id: string; startBeat: number; endBeat: number }[] }[] } | null,
    },
    targetTrackId: { value: null as string | null },
}));

vi.mock('../../../stores/midiStore', () => ({
    midiStore: {
        get value() {
            return mocks.midi.value;
        },
        set: vi.fn((next: MidiStoreStateInput | null) => {
            mocks.midi.value = next;
        }),
    },
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    activeRecordingRef: mocks.activeRecordingRef,
    trackStore: {
        get value() {
            return mocks.trackState.value;
        },
    },
}));

vi.mock('../../../repositories/webMidi/getTargetTrackId', () => ({
    getTargetTrackId: () => mocks.targetTrackId.value,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    resetActionReplayAuthority: vi.fn(),
    executeAppAction: async (action: AppAction): Promise<void> => {
        const { handleAppendOverdubControllers } =
            await import('../../../handlers/overdubControllers/handleAppendOverdubControllers');
        if (action.type === 'appendOverdubControllers') {
            await handleAppendOverdubControllers.execute(action);
        }
    },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const { midiLearnRouting } = await import('../../webMidiInput/midiLearnRouting');
midiLearnRouting.configure({
    getMidiLearnState: () => null,
    completeMidiLearn: vi.fn(),
    applyMidiMappings: vi.fn(),
});
const { channelControllerState } = await import('../../../repositories/webMidi/channelControllerState');
const { heldPedalState } = await import('../../../repositories/webMidi/heldPedalState');
const { ingestChannelControlChange } = await import('../../../repositories/webMidi/ingestChannelControlChange');
const { recordedControllerTakeState } = await import('../../../repositories/webMidi/recordedControllerTakeState');
const { webMidiRuntime } = await import('../../../repositories/webMidi/state');
const { createStoredBendRangeReader } = await import('../../midiClipData/createStoredBendRangeReader');
const { beginRecordedControllerTake } = await import('../beginRecordedControllerTake');
const { bufferRecordedMidiCC } = await import('../bufferRecordedMidiCC');
const { bufferRecordedMidiPitchBend } = await import('../bufferRecordedMidiPitchBend');
const { captureRecordedControllerRetirement } = await import('../captureRecordedControllerRetirement');
const { commitRecordedControllers } = await import('../commitRecordedControllers');
const { endRecordedControllerTake } = await import('../endRecordedControllerTake');
const { planRecordedControllers } = await import('../planRecordedControllers');
const { prepareRecordedControllersCommit } = await import('../prepareRecordedControllersCommit');

const CLIP = 'carried-clip-5534';
const TRACK = 'track-1';

const RPN_MSB = 101;
const RPN_LSB = 100;
const DATA_MSB = 6;
const DATA_LSB = 38;

const spanOf = (id: string) => ({ id, startBeat: 4, endBeat: 8 });

function send(channel: number, ...messages: [controller: number, value: number][]): void {
    for (const [cc, value] of messages) {
        ingestChannelControlChange({ channel, cc, value });
    }
}

function declareRange(channel: number, semitones: number, cents = 0): void {
    send(channel, [RPN_MSB, 0], [RPN_LSB, 0], [DATA_MSB, semitones], [DATA_LSB, cents]);
}

function sendNullRpn(channel: number): void {
    send(channel, [RPN_MSB, 127], [RPN_LSB, 127]);
}

function recordCc(clipId: string, beat: number, ...messages: [controller: number, value: number][]): void {
    for (const [controller, value] of messages) {
        bufferRecordedMidiCC({ clipId, row: { controller, value, beat, channel: 0 } });
    }
}

function recordBend(clipId: string, beat: number): void {
    bufferRecordedMidiPitchBend({ clipId, row: { value: 4096, beat, channel: 0 } });
}

function setLiveClips(...clipIds: string[]): void {
    mocks.trackState.value = {
        tracks: [{ id: TRACK, clips: clipIds.map((id) => spanOf(id)) }],
    };
}

function beginTake(clipId = CLIP): void {
    mocks.activeRecordingRef.current = [clipId];
    mocks.targetTrackId.value = TRACK;
    setLiveClips(clipId);
    transportStore.set({ ...transportStore.value!, isRecording: true });
    beginRecordedControllerTake();
}

function storedRangesAt(...beats: number[]): number[] {
    const rangeAt = createStoredBendRangeReader(mocks.midi.value?.ccByClipId[CLIP] ?? []);
    return beats.map((beat) => rangeAt(0, beat));
}

describe('carried-over clip whose earlier commit lands mid-take (#5534)', () => {
    beforeEach(() => {
        resetCrdtProjectAuthority('carried-over-5534');
        mocks.midi.value = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };
        mocks.activeRecordingRef.current = [];
        mocks.trackState.value = null;
        mocks.targetTrackId.value = null;
        webMidiRuntime.mpeEnabled = false;
        channelControllerState.clear();
        heldPedalState.clear();
        recordedControllerTakeState.buffers.clear();
        recordedControllerTakeState.openedClipIds.clear();
        recordedControllerTakeState.committedClipIds.clear();
        recordedControllerTakeState.carriedOverClips.clear();
        recordedControllerTakeState.heldPedalSeeds.clear();
        recordedControllerTakeState.bendRangeSeeds.clear();
        recordedControllerTakeState.heldWheelSeeds.clear();
        transportStore.set({ ...transportStore.value!, isRecording: false });
    });

    afterEach(() => {
        transportStore.set({ ...transportStore.value!, isRecording: false });
    });

    it('replays Take B bends at 2 when Take A was only seeded at 12 and its commit lands mid-take', async () => {
        declareRange(0, 12);
        beginTake();
        // Take A ended, commit still gated; keyboard switches to 2 + Null RPN.
        declareRange(0, 2);
        sendNullRpn(0);
        // Take B starts into Take A's carried-over clip and records a bend at beat 1.5.
        beginTake();
        recordBend(CLIP, 1.5);

        // Take A's commit lands mid-take.
        commitRecordedControllers({ clip: spanOf(CLIP) });

        // Take B records a bend at beat 2.5 and ends.
        recordBend(CLIP, 2.5);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await endRecordedControllerTake();

        expect(storedRangesAt(1.5, 2.5)).toEqual([2, 2]);
    });

    it('replays Take A at 12 and Take B at 2 when Take A has bends and its commit lands mid-take via commitRecordedControllers', async () => {
        declareRange(0, 12);
        beginTake();
        recordBend(CLIP, 1);
        recordBend(CLIP, 3);

        declareRange(0, 2);
        sendNullRpn(0);
        beginTake();
        recordBend(CLIP, 1.5);

        commitRecordedControllers({ clip: spanOf(CLIP) });

        recordBend(CLIP, 2.5);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await endRecordedControllerTake();

        expect(storedRangesAt(1, 1.5, 2.5, 3)).toEqual([12, 2, 2, 12]);
    });

    it('replays Take A at 12 and Take B at 2 when Take A commits mid-take via prepareRecordedControllersCommit', async () => {
        declareRange(0, 12);
        beginTake();
        recordBend(CLIP, 1);
        recordBend(CLIP, 3);

        declareRange(0, 2);
        sendNullRpn(0);
        beginTake();
        recordBend(CLIP, 1.5);

        const prepared = prepareRecordedControllersCommit({ clip: spanOf(CLIP) });
        prepared.write();
        await prepared.finish();

        expect(mocks.midi.value?.ccByClipId[CLIP]).toEqual(prepared.rows.cc);

        recordBend(CLIP, 2.5);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await endRecordedControllerTake();

        expect(storedRangesAt(1, 1.5, 2.5, 3)).toEqual([12, 2, 2, 12]);
    });

    it('carries forward the state declared by Take B early rows into suffix rows buffered before finish()', async () => {
        declareRange(0, 12);
        beginTake();

        declareRange(0, 2);
        sendNullRpn(0);
        beginTake();
        // Take B explicitly declares RPN 0 = 5 at beat 1.2 and bends at beat 1.5.
        const rpnFive: [number, number][] = [
            [RPN_MSB, 0],
            [RPN_LSB, 0],
            [DATA_MSB, 5],
            [DATA_LSB, 0],
        ];
        send(0, ...rpnFive);
        recordCc(CLIP, 1.2, ...rpnFive);
        recordBend(CLIP, 1.5);

        const prepared = prepareRecordedControllersCommit({ clip: spanOf(CLIP) });
        // Suffix bend arrives before finish() consumes the prepared prefix.
        recordBend(CLIP, 2.5);
        prepared.write();
        await prepared.finish();

        transportStore.set({ ...transportStore.value!, isRecording: false });
        await endRecordedControllerTake();

        expect(storedRangesAt(1.5, 2.5)).toEqual([5, 5]);
    });

    it('is idempotent across repeated planRecordedControllers calls and commits those exact row IDs', () => {
        declareRange(0, 12);
        beginTake();
        recordBend(CLIP, 1);
        recordBend(CLIP, 3);

        declareRange(0, 2);
        sendNullRpn(0);
        beginTake();
        recordBend(CLIP, 1.5);

        const firstPlan = planRecordedControllers({ clip: spanOf(CLIP) });
        const secondPlan = planRecordedControllers({ clip: spanOf(CLIP) });

        expect(secondPlan).toEqual(firstPlan);

        commitRecordedControllers({ clip: spanOf(CLIP) });
        expect(mocks.midi.value?.ccByClipId[CLIP]).toEqual(firstPlan.cc);
        expect(mocks.midi.value?.pitchBendByClipId[CLIP]).toEqual(firstPlan.pitchBend);
        expect(storedRangesAt(1, 1.5, 3)).toEqual([12, 2, 12]);
    });

    it('keeps Take B early rows intact and strips Take A changeover declarations when retiring Take A after planning', async () => {
        declareRange(0, 12);
        beginTake();
        recordBend(CLIP, 1);
        recordBend(CLIP, 3);
        const retireTakeA = captureRecordedControllerRetirement(CLIP);
        const takeARowIds = (recordedControllerTakeState.buffers.get(CLIP)?.pitchBend ?? []).map((row) => row.id);

        declareRange(0, 2);
        sendNullRpn(0);
        beginTake();
        recordBend(CLIP, 1.5);
        const takeBEarlyBendId = recordedControllerTakeState.buffers.get(CLIP)!.pitchBend.at(-1)!.id;

        planRecordedControllers({ clip: spanOf(CLIP) });
        retireTakeA();

        const remaining = recordedControllerTakeState.buffers.get(CLIP);
        expect(remaining?.pitchBend.map((row) => row.id)).toEqual([takeBEarlyBendId]);
        expect(remaining?.pitchBend.some((row) => takeARowIds.includes(row.id))).toBe(false);
        expect(remaining?.cc).toEqual([]);

        recordBend(CLIP, 3.5);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await endRecordedControllerTake();

        expect(storedRangesAt(1.5, 3.5)).toEqual([2, 2]);
    });

    it('replays a suffix bend after a loop wrap under the arrival-order live state, not the beat-end state', async () => {
        declareRange(0, 12);
        beginTake();

        declareRange(0, 2);
        sendNullRpn(0);
        beginTake();
        const rpnFive: [number, number][] = [
            [RPN_MSB, 0],
            [RPN_LSB, 0],
            [DATA_MSB, 5],
            [DATA_LSB, 0],
        ];
        const rpnTwelve: [number, number][] = [
            [RPN_MSB, 0],
            [RPN_LSB, 0],
            [DATA_MSB, 12],
            [DATA_LSB, 0],
        ];
        // Pass 1 at beat 3.0 sets RPN 0 = 5, then loop wraps to pass 2 at beat 0.5 setting RPN 0 = 12.
        send(0, ...rpnFive);
        recordCc(CLIP, 3.0, ...rpnFive);
        send(0, ...rpnTwelve);
        recordCc(CLIP, 0.5, ...rpnTwelve);

        const prepared = prepareRecordedControllersCommit({ clip: spanOf(CLIP) });
        recordBend(CLIP, 1.0);
        prepared.write();
        await prepared.finish();

        transportStore.set({ ...transportStore.value!, isRecording: false });
        await endRecordedControllerTake();

        expect(storedRangesAt(1.0)).toEqual([12]);
    });

    it('does not emit duplicate changeover declarations when endRecordedControllerTake runs between describe and finish', async () => {
        declareRange(0, 12);
        beginTake();
        recordBend(CLIP, 1);
        recordBend(CLIP, 3);

        declareRange(0, 2);
        sendNullRpn(0);
        beginTake();
        recordBend(CLIP, 1.5);

        const prepared = prepareRecordedControllersCommit({ clip: spanOf(CLIP) });
        recordBend(CLIP, 3.5);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await endRecordedControllerTake();

        prepared.write();
        await prepared.finish();

        expect(storedRangesAt(1, 1.5, 3, 3.5)).toEqual([12, 2, 12, 2]);
        const rpnMsbAtSuffix = (mocks.midi.value?.ccByClipId[CLIP] ?? []).filter(
            (row) => row.beat === 3.5 && row.controller === RPN_MSB && row.value === 0
        );
        expect(rpnMsbAtSuffix).toHaveLength(1);
    });
});
