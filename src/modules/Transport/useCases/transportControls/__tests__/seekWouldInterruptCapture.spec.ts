import { beforeEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    createAutomationLane,
    recordAutomationValue,
    setAutomationRecordingDependencies,
    startAutomationRecording,
} from '#/modules/Automation/useCases';

import { loopStationCapturePort } from '../../../ports/loopStationCapturePort';
import { recordingStartStore } from '../../../stores/recordingStartStore';
import { defaultTransportState, transportStore, type TransportState } from '../../../stores/transportStore';
import { seekWouldInterruptCapture } from '../seekWouldInterruptCapture';

const punchArmed = { punchInEnabled: true, punchInBeat: 4, punchOutBeat: 8 };

const audioTrack = (flags: { armed: boolean; frozen: boolean }) => ({
    ...createTrack({ id: 't1', name: 'Audio', kind: 'audio', withoutDefaultDevice: true }),
    ...flags,
});

const setTransport = (patch: Partial<TransportState>) => {
    transportStore.set({ ...defaultTransportState, ...patch });
};

const setTrack = (flags: { armed: boolean; frozen: boolean }) => {
    trackStore.set({ tracks: [audioTrack(flags)], selectedTrackId: null, ghostClips: [] });
};

/** A Write-mode gesture on the gain lane, so automation holds a captured value. */
const writeAutomation = () => {
    trackStore.set({
        tracks: [{ ...audioTrack({ armed: false, frozen: false }), automationMode: 'write' }],
        selectedTrackId: null,
        ghostClips: [],
    });
    automationStore.set({ lanes: [createAutomationLane('t1', 'gain', 'Gain')] });
    startAutomationRecording();
    recordAutomationValue('t1', 'gain', 0.5, 1);
};

let isLoopStationRecording = false;

describe('seekWouldInterruptCapture', () => {
    beforeEach(() => {
        isLoopStationRecording = false;
        loopStationCapturePort.configure({ isRecordingEngaged: () => isLoopStationRecording });
        setAutomationRecordingDependencies({
            getAudioContext: () => ({ baseLatency: 0, outputLatency: 0 }) as AudioContext,
            getCompensationDelay: () => 0,
        });
        setTransport({});
        setTrack({ armed: true, frozen: false });
        automationStore.set({ lanes: [] });
        startAutomationRecording();
        recordingStartStore.set(false);
    });

    it('is false while the transport is idle', () => {
        expect(seekWouldInterruptCapture()).toBe(false);
    });

    it('is false during plain playback', () => {
        setTransport({ isPlaying: true });

        expect(seekWouldInterruptCapture()).toBe(false);
    });

    it('is true while recording', () => {
        setTransport({ isPlaying: true, isRecording: true });

        expect(seekWouldInterruptCapture()).toBe(true);
    });

    it('is true while a recording start waits, before anything records', () => {
        recordingStartStore.set(true);

        expect(seekWouldInterruptCapture()).toBe(true);
    });

    it('is true while playback rolls with automatic punch armed for a take target', () => {
        setTransport({ isPlaying: true, ...punchArmed });

        expect(seekWouldInterruptCapture()).toBe(true);
    });

    it('is true while automation is being written during playback', () => {
        setTransport({ isPlaying: true });
        writeAutomation();

        expect(seekWouldInterruptCapture()).toBe(true);
    });

    it('is false for a captured automation value once the transport is stopped', () => {
        setTransport({ isPlaying: true });
        writeAutomation();
        setTransport({ isPlaying: false });

        expect(seekWouldInterruptCapture()).toBe(false);
    });

    it('is true while the Loop Station records, with the transport stopped', () => {
        isLoopStationRecording = true;

        expect(seekWouldInterruptCapture()).toBe(true);
    });

    it.each([
        { name: 'punch is armed but playback is stopped', patch: punchArmed, armed: true, frozen: false },
        { name: 'no track is armed', patch: { isPlaying: true, ...punchArmed }, armed: false, frozen: false },
        { name: 'the armed track is frozen', patch: { isPlaying: true, ...punchArmed }, armed: true, frozen: true },
        {
            name: 'the punch region is empty',
            patch: { isPlaying: true, ...punchArmed, punchOutBeat: 4 },
            armed: true,
            frozen: false,
        },
        {
            name: 'the punch region is inverted',
            patch: { isPlaying: true, punchInEnabled: true, punchInBeat: 8, punchOutBeat: 4 },
            armed: true,
            frozen: false,
        },
    ])('is false when $name', ({ patch, armed, frozen }) => {
        setTransport(patch);
        setTrack({ armed, frozen });

        expect(seekWouldInterruptCapture()).toBe(false);
    });
});
