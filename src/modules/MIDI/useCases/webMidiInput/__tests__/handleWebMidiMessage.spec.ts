import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    defaultTransportState,
    playheadPositionRef,
    playheadWrapCountRef,
    setGestureClockSource,
    transportStore,
} from '#/modules/Transport/stores';

import { memberExpressionState } from '../../../repositories/webMidi/memberExpressionState';
import { resetChannelControllerState } from '../../../repositories/webMidi/resetChannelControllerState';
import { setMpeEnabledInternal } from '../../../repositories/webMidi/setMpeEnabledInternal';
import { setTargetTrackId } from '../../../repositories/webMidi/setTargetTrackId';
import { activeNotes } from '../../../repositories/webMidi/state';

const handle_note_on = vi.hoisted(() => vi.fn());
const handle_note_off = vi.hoisted(() => vi.fn());
const handle_cc = vi.hoisted(() => vi.fn());
const handle_channel_pressure = vi.hoisted(() => vi.fn());
const handle_pitch_bend = vi.hoisted(() => vi.fn());
const audio_clock = vi.hoisted(() => ({ currentTime: 2, sampleRate: 48000 }));

vi.mock('#/modules/Arrangement/useCases', () => ({
    admitRecordingMidiNoteOn: () => null,
    admitRecordingMidiNoteOff: () => undefined,
    admitRecordingMidiExpression: () => undefined,
    findOpenRecordingMidiAdmission: () => undefined,
    findOpenRecordingMidiMemberAdmission: () => undefined,
    takeOwnsRecordingRoot: () => true,
}));

vi.mock('../recordingMidiAdmissionPort', () => ({
    recordingMidiAdmissionPort: {
        isRecordingMidiInputExcluded: () => false,
        admitRecordingMidiNoteOn: () => null,
        admitRecordingMidiNoteOff: () => undefined,
        admitRecordingMidiExpression: () => undefined,
        findOpenRecordingMidiAdmission: () => undefined,
        findOpenRecordingMidiMemberAdmission: () => undefined,
        takeOwnsRecordingRoot: () => true,
    },
}));

vi.mock('../midiLearnRouting', () => ({
    midiLearnRouting: {
        configure: () => undefined,
        read: () => ({
            getMidiLearnState: () => ({ isLearning: false, learningTarget: null, mappings: [] }),
            completeMidiLearn: () => undefined,
            applyMidiMappings: () => undefined,
        }),
    },
}));

vi.mock('../handleWebMidiNoteOn', () => ({
    handleWebMidiNoteOn: handle_note_on,
}));

vi.mock('../handleWebMidiNoteOff', () => ({
    handleWebMidiNoteOff: handle_note_off,
}));

vi.mock('../handleWebMidiCC', () => ({
    handleWebMidiCC: handle_cc,
}));

vi.mock('../handleWebMidiChannelPressure', () => ({
    handleWebMidiChannelPressure: handle_channel_pressure,
}));

vi.mock('../handleWebMidiPitchBend', () => ({
    handleWebMidiPitchBend: handle_pitch_bend,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    applyNoteExpression: vi.fn(),
    AudioEngineToken: { context: audio_clock },
    readAudioEngine: () => ({ context: audio_clock }),
    getCompensationDelay: () => 0,
    getMixLatencySeconds: () => 0,
    getDefaultBendRangeSemitones: () => 48,
    getFactoryDrumKitByIndex: () => null,
    isDeviceCarriedByNativeSession: () => false,
    findMidiTransformDevice: () => undefined,
    sendNativeLiveMidiChannel: async () => true,
    releaseNativeLiveHolds: async () => undefined,
    discardNativeLiveHoldReleases: async () => undefined,
    sendNativeLiveMidiControl: async () => true,
    sendNativeLiveMidiNote: async () => true,
    takesCarriedNativeNotes: () => false,
    builtinSynthVoice: { read: vi.fn() },
    resolveStoredControllerHosting: () => null,
}));

const { handleWebMidiMessage } = await import('../handleWebMidiMessage');
const { handleWebMidiCC: actualHandleWebMidiCC } =
    await vi.importActual<typeof import('../handleWebMidiCC')>('../handleWebMidiCC');
const { handleWebMidiPitchBend: actualHandleWebMidiPitchBend } =
    await vi.importActual<typeof import('../handleWebMidiPitchBend')>('../handleWebMidiPitchBend');
const { channelPitchBendState } = await import('../../../repositories/webMidi/channelPitchBendState');
const { heldPedalState } = await import('../../../repositories/webMidi/heldPedalState');
const { readHeldPedalRows } = await import('../../recordedControllerTake/readHeldPedalRows');
const { resolveChannelBendAtNoteStart } = await import('../resolveChannelBendAtNoteStart');
const { resolveInputEventTime } = await import('../resolveInputEventTime');
const { resolveInputDispatchFrame } = await import('../resolveInputDispatchFrame');

/** Browser receipt time every event in this suite carries. */
const EVENT_TIME_STAMP = 12_345;

function midi_event(data: number[], timeStamp: number = EVENT_TIME_STAMP): MIDIMessageEvent {
    return { data: new Uint8Array(data), timeStamp } as MIDIMessageEvent;
}

describe('handleWebMidiMessage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        audio_clock.currentTime = 2;
        activeNotes.clear();
        channelPitchBendState.clear();
    });

    it('should dispatch CC bytes to the CC use case', async () => {
        await handleWebMidiMessage(midi_event([0xb3, 7, 101]));

        // The timestamp is resolved on admission, before a queued handler waits.
        expect(handle_cc).toHaveBeenCalledWith(3, 7, 101, { audioTime: 2 });
    });

    it('should normalize raw note-off release velocity before dispatch', async () => {
        await handleWebMidiMessage(midi_event([0x81, 72, 96]));

        expect(handle_note_off).toHaveBeenCalledWith(1, 72, 96 / 127, { audioTime: 2 });
    });

    it('should ignore short or empty browser MIDI events', async () => {
        await handleWebMidiMessage(midi_event([]));
        await handleWebMidiMessage(midi_event([0x90]));

        expect(handle_note_on).not.toHaveBeenCalled();
        expect(handle_note_off).not.toHaveBeenCalled();
        expect(handle_cc).not.toHaveBeenCalled();
        expect(handle_channel_pressure).not.toHaveBeenCalled();
        expect(handle_pitch_bend).not.toHaveBeenCalled();
    });

    it('should serialize note events while a Yeast runtime request is pending', async () => {
        let resolveNoteOn!: () => void;
        const noteOnPending = new Promise<void>((resolve) => {
            resolveNoteOn = resolve;
        });
        handle_note_on.mockImplementationOnce(() => noteOnPending);

        const noteOn = handleWebMidiMessage(midi_event([0x90, 60, 100]));
        const noteOff = handleWebMidiMessage(midi_event([0x80, 60, 0]));

        expect(handle_note_on).toHaveBeenCalledTimes(1);
        expect(handle_note_off).not.toHaveBeenCalled();

        resolveNoteOn();
        await noteOnPending;
        await vi.waitFor(() => expect(handle_note_off).toHaveBeenCalledWith(0, 60, 0, { audioTime: 2 }));
        await noteOn;
        await noteOff;
    });

    it('should hold a pitch bend behind a pending note-on so the opening bend is not dropped', async () => {
        let resolveNoteOn!: () => void;
        const noteOnPending = new Promise<void>((resolve) => {
            resolveNoteOn = resolve;
        });
        const order: string[] = [];
        handle_note_on.mockImplementationOnce(() => {
            order.push('noteOn');
            return noteOnPending;
        });
        handle_pitch_bend.mockImplementation(() => {
            order.push('pitchBend');
        });

        // An MPE controller sends the member-channel bend together with the
        // note-on. The note-on is queued behind the async tail, so the bend has
        // to queue behind it too — run first it resolves against a
        // channel->note map the note-on has not written yet, returns early, and
        // the note's opening bend is lost (audit MD-3).
        const noteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
        const bend = handleWebMidiMessage(midi_event([0xe1, 0, 96]));

        expect(order).toEqual(['noteOn']);

        resolveNoteOn();
        await noteOnPending;
        await Promise.resolve();
        await Promise.resolve();

        expect(order).toEqual(['noteOn', 'pitchBend']);
        await noteOn;
        await bend;
    });

    it('should hold channel pressure and CC behind a pending note-on, in arrival order', async () => {
        let resolveNoteOn!: () => void;
        const noteOnPending = new Promise<void>((resolve) => {
            resolveNoteOn = resolve;
        });
        const order: string[] = [];
        handle_note_on.mockImplementationOnce(() => {
            order.push('noteOn');
            return noteOnPending;
        });
        handle_channel_pressure.mockImplementation(() => {
            order.push('channelPressure');
        });
        handle_cc.mockImplementation(() => {
            order.push('cc');
        });

        const noteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
        const pressure = handleWebMidiMessage(midi_event([0xd1, 90]));
        const controller = handleWebMidiMessage(midi_event([0xb1, 74, 40]));

        expect(order).toEqual(['noteOn']);

        resolveNoteOn();
        await noteOnPending;
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(order).toEqual(['noteOn', 'channelPressure', 'cc']);
        await noteOn;
        await pressure;
        await controller;
    });

    it('commits release only after admitted member expression, before the next note on that channel', async () => {
        let releaseFirstOn!: () => void;
        const firstOn = new Promise<void>((resolve) => {
            releaseFirstOn = resolve;
        });
        const order: string[] = [];
        let releaseDone!: () => void;
        const done = new Promise<void>((resolve) => {
            releaseDone = resolve;
        });
        handle_note_on.mockImplementationOnce(() => {
            order.push('on60');
            return firstOn;
        });
        handle_note_on.mockImplementationOnce(() => {
            order.push('on62');
        });
        handle_channel_pressure.mockImplementation(() => {
            order.push('pressure');
        });
        handle_cc.mockImplementation(() => {
            order.push('slide');
        });
        handle_pitch_bend.mockImplementation(() => {
            order.push('bend');
        });
        handle_note_off.mockImplementation(() => {
            order.push('off60');
            releaseDone();
        });

        const on60 = handleWebMidiMessage(midi_event([0x91, 60, 100]));
        const pressure = handleWebMidiMessage(midi_event([0xd1, 80]));
        const slide = handleWebMidiMessage(midi_event([0xb1, 74, 90]));
        const bend = handleWebMidiMessage(midi_event([0xe1, 0, 96]));
        const off60 = handleWebMidiMessage(midi_event([0x81, 60, 0]));
        const on62 = handleWebMidiMessage(midi_event([0x91, 62, 100]));
        expect(order).toEqual(['on60']);

        releaseFirstOn();
        await done;
        await vi.waitFor(() => expect(order).toEqual(['on60', 'pressure', 'slide', 'bend', 'off60', 'on62']));
        await on60;
        await pressure;
        await slide;
        await bend;
        await off60;
        await on62;
    });

    it.each([
        ['input reset', () => resetChannelControllerState()],
        ['target change', () => setTargetTrackId('new-target')],
        ['MPE transition', () => setMpeEnabledInternal(false)],
    ])('fences accepted expression after %s while a note-on is still in flight', async (_boundary, clear) => {
        let finishOld!: () => void;
        const oldNote = new Promise<void>((resolve) => {
            finishOld = resolve;
        });
        let finishNew!: () => void;
        const newNote = new Promise<void>((resolve) => {
            finishNew = resolve;
        });
        let newInitialPressure: number | undefined;
        handle_note_on.mockReset();
        handle_note_on.mockImplementationOnce(() => oldNote);
        handle_note_on.mockImplementationOnce(() => {
            newInitialPressure = memberExpressionState.get(1)?.pressure;
            finishNew();
        });
        handle_channel_pressure.mockReset();
        handle_channel_pressure.mockImplementation(() => {
            memberExpressionState.set(1, { pressure: 90 });
        });
        memberExpressionState.clear();
        setTargetTrackId('old-target');
        setMpeEnabledInternal(true);

        const retiredNote = handleWebMidiMessage(midi_event([0x91, 60, 100]));
        const retiredExpression = handleWebMidiMessage(midi_event([0xd1, 90]));
        clear();
        const currentNote = handleWebMidiMessage(midi_event([0x91, 62, 100]));
        try {
            await vi.waitFor(() => expect(handle_note_on).toHaveBeenCalledTimes(2));
            await currentNote;
            await newNote;
            expect(newInitialPressure).toBeUndefined();
            expect(memberExpressionState.get(1)).toBeUndefined();
        } finally {
            finishOld();
        }
        // This is the retired queue task's completion, not a stale handler
        // callback: the callback must never run after the boundary.
        expect(retiredExpression).toBeInstanceOf(Promise);
        await retiredExpression;
        await retiredNote;
        expect(handle_channel_pressure).not.toHaveBeenCalled();
        expect(memberExpressionState.get(1)).toBeUndefined();

        let laterInitialPressure: number | undefined;
        handle_note_on.mockImplementationOnce(() => {
            laterInitialPressure = memberExpressionState.get(1)?.pressure;
        });
        await handleWebMidiMessage(midi_event([0x91, 64, 100]));
        expect(handle_note_on).toHaveBeenCalledTimes(3);
        expect(laterInitialPressure).toBeUndefined();
    });

    it('keeps an admitted release for an active voice after a target change', async () => {
        let finishNoteOn!: () => void;
        const pending = new Promise<void>((resolve) => {
            finishNoteOn = resolve;
        });
        handle_note_on.mockReset();
        handle_note_off.mockReset();
        handle_note_on.mockImplementationOnce(() => pending);
        activeNotes.set('1:60', {
            startTime: 0,
            startBeat: 0,
            channel: 1,
            note: 60,
            trackId: 'old-target',
            instrumentTrackId: 'old-target',
        });
        setTargetTrackId('old-target');
        const noteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
        const noteOff = handleWebMidiMessage(midi_event([0x81, 60, 0]));
        setTargetTrackId('new-target');
        finishNoteOn();
        await vi.waitFor(() => expect(handle_note_off).toHaveBeenCalledWith(1, 60, 0, { audioTime: 2 }));
        await noteOn;
        await noteOff;
    });

    it('should not delay expression past its arrival frame behind an unrelated note-on', async () => {
        let resolveNoteOn!: () => void;
        const noteOnPending = new Promise<void>((resolve) => {
            resolveNoteOn = resolve;
        });
        handle_note_on.mockImplementationOnce(() => noteOnPending);

        // The bend records the frame it would voice at, resolved exactly the
        // way the real pitch-bend handler resolves it.
        let bendFrame: number | null = null;
        handle_pitch_bend.mockImplementation(
            (_channel: number, _lsb: number, _msb: number, timeStamp?: number | { audioTime: number }) => {
                bendFrame = resolveInputDispatchFrame({ eventTime: resolveInputEventTime({ timeStamp }) });
            }
        );

        const performance_now = vi.spyOn(performance, 'now');

        // A note-on on channel 1 lands on a Yeast-equipped track and stalls in
        // its cross-thread worker round trip.
        audio_clock.currentTime = 2;
        performance_now.mockReturnValue(1000);
        const stalledNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100], 1000));

        // 50 ms later an unrelated channel-2 bend arrives. It owes nothing to
        // the stalled note, so it must voice at its own arrival frame rather
        // than waiting and being clamped forward to a later render position.
        audio_clock.currentTime = 2.05;
        performance_now.mockReturnValue(1050);
        const unrelatedBend = handleWebMidiMessage(midi_event([0xe2, 0, 96], 1050));

        // 2.05 s at 48 kHz, plus the one-quantum scheduling budget.
        expect(bendFrame).toBe(98_528);

        // Draining the note-on must not retroactively move it.
        audio_clock.currentTime = 2.1;
        performance_now.mockReturnValue(1100);
        resolveNoteOn();
        await noteOnPending;
        await Promise.resolve();
        await Promise.resolve();

        expect(bendFrame).toBe(98_528);
        await stalledNoteOn;
        await unrelatedBend;

        performance_now.mockRestore();
    });

    it('captures the wrapped native transport beat before a queued note-on can wait', async () => {
        const previous = transportStore.value;
        let nativeBeat = 0.12;
        transportStore.set({ ...defaultTransportState, isPlaying: true, isRecording: true, playheadPosition: 7.95 });
        playheadPositionRef.current = 7.95;
        setGestureClockSource({
            getAudioTimeSeconds: () => audio_clock.currentTime,
            readNativeCursorBeats: () => nativeBeat,
        });
        let finishFirst!: () => void;
        const first = new Promise<void>((resolve) => {
            finishFirst = resolve;
        });
        handle_note_on.mockReset();
        handle_note_on.mockImplementationOnce(() => first);
        try {
            const firstNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
            nativeBeat = 0.15;
            const queued = handleWebMidiMessage(midi_event([0x91, 62, 100]));
            nativeBeat = 1.25;
            finishFirst();
            await queued;
            await firstNoteOn;
            const centred = { channel: 0, master: 0 };
            expect(handle_note_on).toHaveBeenNthCalledWith(
                1,
                1,
                60,
                100,
                { audioTime: 2, recordingBeat: 0.12, recordingPassIndex: 0 },
                centred
            );
            expect(handle_note_on).toHaveBeenNthCalledWith(
                2,
                1,
                62,
                100,
                { audioTime: 2, recordingBeat: 0.15, recordingPassIndex: 0 },
                centred
            );
        } finally {
            transportStore.set(previous);
            setGestureClockSource({
                getAudioTimeSeconds: () => audio_clock.currentTime,
                readNativeCursorBeats: () => null,
            });
        }
    });

    it.each([
        { name: 'controller', bytes: [0xb1, 64, 127], handler: handle_cc, expectedArgs: [1, 64, 127] },
        { name: 'pitch bend', bytes: [0xe1, 0, 96], handler: handle_pitch_bend, expectedArgs: [1, 0, 96] },
    ])(
        'stamps a queued $name with the beat of its arrival, not the beat its pending note-on resolves at',
        async ({ bytes, handler, expectedArgs }) => {
            const previous = transportStore.value;
            let nativeBeat = 0.12;
            transportStore.set({
                ...defaultTransportState,
                isPlaying: true,
                isRecording: true,
                playheadPosition: 7.95,
            });
            playheadPositionRef.current = 7.95;
            setGestureClockSource({
                getAudioTimeSeconds: () => audio_clock.currentTime,
                readNativeCursorBeats: () => nativeBeat,
            });
            let finishNoteOn!: () => void;
            const noteOnPending = new Promise<void>((resolve) => {
                finishNoteOn = resolve;
            });
            handle_note_on.mockReset();
            handle_note_on.mockImplementationOnce(() => noteOnPending);
            handler.mockReset();
            try {
                const pendingNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
                nativeBeat = 0.15;
                const queued = handleWebMidiMessage(midi_event(bytes));
                nativeBeat = 1.25;
                finishNoteOn();
                await queued;
                await pendingNoteOn;

                expect(handler).toHaveBeenCalledTimes(1);
                expect(handler).toHaveBeenCalledWith(...expectedArgs, {
                    audioTime: 2,
                    recordingBeat: 0.15,
                    recordingPassIndex: 0,
                });
            } finally {
                transportStore.set(previous);
                setGestureClockSource({
                    getAudioTimeSeconds: () => audio_clock.currentTime,
                    readNativeCursorBeats: () => null,
                });
            }
        }
    );

    it.each([
        { name: 'controller', bytes: [0xb1, 64, 127], handler: handle_cc, expectedArgs: [1, 64, 127] },
        { name: 'pitch bend', bytes: [0xe1, 0, 96], handler: handle_pitch_bend, expectedArgs: [1, 0, 96] },
    ])('keeps a queued $name on its admitted pass across a loop wrap', async ({ bytes, handler, expectedArgs }) => {
        const previousTransport = transportStore.value;
        const previousWrapCount = playheadWrapCountRef.current;
        let nativeBeat = 4.5;
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: true,
            isLooping: true,
            loopStart: 4,
            loopEnd: 8,
            playheadPosition: 4,
        });
        playheadPositionRef.current = nativeBeat;
        playheadWrapCountRef.current = 1;
        setGestureClockSource({
            getAudioTimeSeconds: () => audio_clock.currentTime,
            readNativeCursorBeats: () => nativeBeat,
        });
        let finishNoteOn!: () => void;
        const noteOnPending = new Promise<void>((resolve) => {
            finishNoteOn = resolve;
        });
        handle_note_on.mockReset();
        handle_note_on.mockImplementationOnce(() => noteOnPending);
        handler.mockReset();
        try {
            const pendingNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
            const queued = handleWebMidiMessage(midi_event(bytes));
            nativeBeat = 4.25;
            playheadPositionRef.current = nativeBeat;
            playheadWrapCountRef.current = 2;
            finishNoteOn();
            await queued;
            await pendingNoteOn;

            expect(handler).toHaveBeenCalledTimes(1);
            expect(handler).toHaveBeenCalledWith(...expectedArgs, {
                audioTime: 2,
                recordingBeat: 4.5,
                recordingPassIndex: 1,
            });
        } finally {
            transportStore.set(previousTransport);
            playheadWrapCountRef.current = previousWrapCount;
            setGestureClockSource({
                getAudioTimeSeconds: () => audio_clock.currentTime,
                readNativeCursorBeats: () => null,
            });
        }
    });

    it("stamps a recording take's controller and bend with the beat of their own arrival", async () => {
        const previous = transportStore.value;
        transportStore.set({ ...defaultTransportState, isPlaying: true, isRecording: true, playheadPosition: 7.95 });
        playheadPositionRef.current = 7.95;
        setGestureClockSource({
            getAudioTimeSeconds: () => audio_clock.currentTime,
            readNativeCursorBeats: () => 3.5,
        });
        try {
            await handleWebMidiMessage(midi_event([0xb3, 64, 127]));
            await handleWebMidiMessage(midi_event([0xe2, 0, 96]));

            expect(handle_cc).toHaveBeenCalledWith(3, 64, 127, {
                audioTime: 2,
                recordingBeat: 3.5,
                recordingPassIndex: 0,
            });
            expect(handle_pitch_bend).toHaveBeenCalledWith(2, 0, 96, {
                audioTime: 2,
                recordingBeat: 3.5,
                recordingPassIndex: 0,
            });
        } finally {
            transportStore.set(previous);
            setGestureClockSource({
                getAudioTimeSeconds: () => audio_clock.currentTime,
                readNativeCursorBeats: () => null,
            });
        }
    });

    describe('the wheel a channel receives', () => {
        beforeEach(() => {
            channelPitchBendState.clear();
            setMpeEnabledInternal(false);
            setTargetTrackId('wheel-target');
            handle_note_on.mockReset();
            handle_pitch_bend.mockReset();
            handle_pitch_bend.mockImplementation(actualHandleWebMidiPitchBend);
        });

        afterEach(() => {
            handle_pitch_bend.mockReset();
            setMpeEnabledInternal(false);
            channelPitchBendState.clear();
        });

        /** What a note struck now on channel 1, outside MPE, starts under. */
        function startBendOnChannelOne() {
            return resolveChannelBendAtNoteStart({ channel: 1, mpeEnabled: false, ownPitchBend: undefined });
        }

        it.each([
            ['transport reset', () => resetChannelControllerState()],
            ['target change', () => setTargetTrackId('other-target')],
            ['MPE toggle', () => setMpeEnabledInternal(true)],
        ])(
            'keeps a centring bend queued behind a note-on that a %s then fences, so the next note starts unbent',
            async (_boundary, fence) => {
                let finishNoteOn!: () => void;
                const noteOnInFlight = new Promise<void>((resolve) => {
                    finishNoteOn = resolve;
                });
                handle_note_on.mockImplementationOnce(() => noteOnInFlight);
                await handleWebMidiMessage(midi_event([0xe1, 0, 96]));
                expect(startBendOnChannelOne()?.pitchBend).toBe(4096);

                const fencedNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
                const queuedCentre = handleWebMidiMessage(midi_event([0xe1, 0, 64]));
                fence();
                finishNoteOn();
                await noteOnInFlight;
                await queuedCentre;
                await fencedNoteOn;

                expect(startBendOnChannelOne()).toBeUndefined();
            }
        );

        it('starts a queued note at the wheel it was admitted under, and the bend queued behind it moves it', async () => {
            let finishFirstNoteOn!: () => void;
            const firstNoteOnInFlight = new Promise<void>((resolve) => {
                finishFirstNoteOn = resolve;
            });
            let secondNoteStart: ReturnType<typeof resolveChannelBendAtNoteStart>;
            handle_note_on.mockImplementationOnce(() => firstNoteOnInFlight);
            handle_note_on.mockImplementationOnce(
                (_channel: number, _note: number, _velocity: number, _time: unknown, admittedWheels: unknown) => {
                    secondNoteStart = resolveChannelBendAtNoteStart({
                        channel: 1,
                        mpeEnabled: false,
                        ownPitchBend: undefined,
                        admittedWheels: admittedWheels as Parameters<
                            typeof resolveChannelBendAtNoteStart
                        >[0]['admittedWheels'],
                    });
                }
            );

            const firstNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
            const secondNoteOn = handleWebMidiMessage(midi_event([0x91, 62, 100]));
            const queuedBend = handleWebMidiMessage(midi_event([0xe1, 0, 96]));

            // The bend is held from its arrival, but it arrived behind the note.
            expect(startBendOnChannelOne()?.pitchBend).toBe(4096);
            expect(handle_pitch_bend).not.toHaveBeenCalled();

            finishFirstNoteOn();
            await queuedBend;
            await firstNoteOn;
            await secondNoteOn;

            expect(secondNoteStart).toBeUndefined();
            expect(handle_pitch_bend).toHaveBeenCalledWith(1, 0, 96, { audioTime: 2 });
        });

        it('hands a note-on the wheel of its channel and the zone master as they stood when it arrived', async () => {
            await handleWebMidiMessage(midi_event([0xe1, 0, 96]));
            await handleWebMidiMessage(midi_event([0xe0, 0, 32]));

            await handleWebMidiMessage(midi_event([0x91, 60, 100]));

            expect(handle_note_on).toHaveBeenCalledWith(
                1,
                60,
                100,
                { audioTime: 2, recordingBeat: expect.any(Number), recordingPassIndex: 0 },
                {
                    channel: 4096,
                    master: -4096,
                }
            );
        });

        it('keeps an MPE member-channel bend as the channel wheel for a note struck after MPE is switched off', async () => {
            setMpeEnabledInternal(true);
            await handleWebMidiMessage(midi_event([0xe2, 0, 96]));
            expect(channelPitchBendState.get(2)).toBe(4096);
            await handleWebMidiMessage(midi_event([0xe2, 0, 64]));
            setMpeEnabledInternal(false);

            expect(channelPitchBendState.get(2)).toBe(0);
        });

        it('recentres a channel on Reset All Controllers when it is received, in arrival order with the bends around it', async () => {
            let finishNoteOn!: () => void;
            const noteOnInFlight = new Promise<void>((resolve) => {
                finishNoteOn = resolve;
            });
            handle_note_on.mockImplementationOnce(() => noteOnInFlight);
            await handleWebMidiMessage(midi_event([0xe1, 0, 96]));
            await handleWebMidiMessage(midi_event([0xe2, 0, 96]));

            const pendingNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
            const queuedReset = handleWebMidiMessage(midi_event([0xb1, 121, 0]));
            resetChannelControllerState();
            finishNoteOn();
            await queuedReset;
            await pendingNoteOn;

            expect(startBendOnChannelOne()).toBeUndefined();
            expect(channelPitchBendState.get(2)).toBe(4096);
        });
    });

    describe('the pedals a channel receives', () => {
        beforeEach(() => {
            heldPedalState.clear();
            setMpeEnabledInternal(false);
            setTargetTrackId('pedal-target');
            handle_note_on.mockReset();
            handle_cc.mockReset();
            handle_cc.mockImplementation(actualHandleWebMidiCC);
        });

        afterEach(() => {
            handle_cc.mockReset();
            setMpeEnabledInternal(false);
            heldPedalState.clear();
        });

        it.each([
            [64, 'sustain', 'transport reset', () => resetChannelControllerState()],
            [66, 'sostenuto', 'transport reset', () => resetChannelControllerState()],
            [67, 'soft', 'transport reset', () => resetChannelControllerState()],
            [64, 'sustain', 'MPE toggle', () => setMpeEnabledInternal(true)],
            [66, 'sostenuto', 'MPE toggle', () => setMpeEnabledInternal(true)],
            [67, 'soft', 'MPE toggle', () => setMpeEnabledInternal(true)],
        ])(
            'keeps a %s (%s) pedal lift queued behind a note-on that a %s then fences, so the next take is not seeded held',
            async (cc, _label, _boundary, fence) => {
                let finishNoteOn!: () => void;
                const noteOnInFlight = new Promise<void>((resolve) => {
                    finishNoteOn = resolve;
                });
                handle_note_on.mockImplementationOnce(() => noteOnInFlight);

                await handleWebMidiMessage(midi_event([0xb1, cc, 127]));
                expect(readHeldPedalRows()).toEqual([
                    expect.objectContaining({ controller: cc, value: 127, beat: 0, channel: 1 }),
                ]);

                const fencedNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
                const queuedLift = handleWebMidiMessage(midi_event([0xb1, cc, 0]));
                fence();
                finishNoteOn();
                await noteOnInFlight;
                await queuedLift;
                await fencedNoteOn;

                expect(readHeldPedalRows()).toEqual([]);
            }
        );

        it('lifts only the channel receiving Reset All Controllers when queued behind a fenced note-on', async () => {
            let finishNoteOn!: () => void;
            const noteOnInFlight = new Promise<void>((resolve) => {
                finishNoteOn = resolve;
            });
            handle_note_on.mockImplementationOnce(() => noteOnInFlight);

            await handleWebMidiMessage(midi_event([0xb1, 64, 127]));
            await handleWebMidiMessage(midi_event([0xb2, 64, 127]));

            const pendingNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
            const queuedReset = handleWebMidiMessage(midi_event([0xb1, 121, 0]));
            resetChannelControllerState();
            finishNoteOn();
            await noteOnInFlight;
            await queuedReset;
            await pendingNoteOn;

            expect(readHeldPedalRows()).toEqual([
                expect.objectContaining({ controller: 64, value: 127, beat: 0, channel: 2 }),
            ]);
        });

        it('does not let a queued pedal press overwrite a later lift when the queue drains', async () => {
            let finishNoteOn!: () => void;
            const noteOnInFlight = new Promise<void>((resolve) => {
                finishNoteOn = resolve;
            });
            const observedAfterPress: (number | undefined)[] = [];
            handle_note_on.mockImplementationOnce(() => noteOnInFlight);
            handle_cc.mockImplementationOnce(
                (
                    channel: number,
                    cc: number,
                    value: number,
                    timeStamp?: Parameters<typeof actualHandleWebMidiCC>[3]
                ) => {
                    actualHandleWebMidiCC(channel, cc, value, timeStamp);
                    observedAfterPress.push(heldPedalState.get(1)?.get(64));
                }
            );

            const pendingNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
            const queuedPress = handleWebMidiMessage(midi_event([0xb1, 64, 127]));
            const queuedLift = handleWebMidiMessage(midi_event([0xb1, 64, 0]));

            expect(heldPedalState.get(1)?.get(64)).toBe(0);
            expect(readHeldPedalRows()).toEqual([]);

            finishNoteOn();
            await noteOnInFlight;
            await queuedPress;
            await queuedLift;
            await pendingNoteOn;

            expect(observedAfterPress).toEqual([0]);
            expect(heldPedalState.get(1)?.get(64)).toBe(0);
            expect(readHeldPedalRows()).toEqual([]);
        });

        it('still clears held pedals when the target track changes after a queued press', async () => {
            let finishNoteOn!: () => void;
            const noteOnInFlight = new Promise<void>((resolve) => {
                finishNoteOn = resolve;
            });
            handle_note_on.mockImplementationOnce(() => noteOnInFlight);

            const pendingNoteOn = handleWebMidiMessage(midi_event([0x91, 60, 100]));
            const queuedPress = handleWebMidiMessage(midi_event([0xb1, 64, 127]));
            setTargetTrackId('other-target');
            finishNoteOn();
            await noteOnInFlight;
            await queuedPress;
            await pendingNoteOn;

            expect(readHeldPedalRows()).toEqual([]);
        });
    });
});
