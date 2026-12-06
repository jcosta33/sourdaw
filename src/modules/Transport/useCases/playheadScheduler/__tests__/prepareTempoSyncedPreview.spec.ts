import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { playheadClockRef } from '../../../stores/playheadClockRef';
import { type TempoChange, tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { defaultTransportState, transportStore } from '../../../stores/transportStore';
import { advanceSchedulerDiscontinuityEpoch } from '../advanceSchedulerDiscontinuityEpoch';
import { prepareTempoSyncedPreview } from '../prepareTempoSyncedPreview';
import { schedulerSession } from '../schedulerSession';

const authority = vi.hoisted(() => ({
    status: vi.fn(),
    position: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    readNativeEngineStatus: authority.status,
    readNativeEnginePlayheadSeconds: authority.position,
}));

const sampleRate = 48_000;
const offset = 3 / sampleRate;
const clock = {
    bufferDuration: 8,
    sampleRate,
    currentTime: 10.1 + offset,
    stop: () => undefined,
};

function publishAnchor(changes: TempoChange[]): void {
    tempoMapStore.set({ changes });
    schedulerSession.browserPreviewClock = {
        epoch: schedulerSession.discontinuityEpoch,
        tempo: 100,
        tempoChanges: tempoMapStore.value!.changes,
    };
}

function requireSchedule() {
    const schedule = prepareTempoSyncedPreview(120, vi.fn());
    if (!schedule) {
        throw new Error('Expected the rolling transport to admit the audition');
    }
    return schedule;
}

describe('prepareTempoSyncedPreview', () => {
    let dispose: (() => void) | undefined;

    beforeEach(() => {
        authority.status.mockReturnValue({ audibleCarrier: false, diagnostics: null });
        authority.position.mockReturnValue(null);
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 100 });
        timeSignatureMapStore.set({ changes: [] });
        playheadClockRef.generation = schedulerSession.generation;
        playheadClockRef.beat = 1.5;
        playheadClockRef.audioTimeSeconds = 10 + offset;
        playheadClockRef.pendingLoopSeam = null;
        playheadClockRef.hold = null;
        publishAnchor([]);
    });

    afterEach(() => {
        dispose?.();
        dispose = undefined;
        schedulerSession.browserPreviewClock = null;
    });

    it('starts at the scheduler downbeat and carries the source offset across a non-quantum step', () => {
        publishAnchor([
            { id: 'first', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 7.25, tempo: 120, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            { startTime: 552_003 / sampleRate, endTime: 645_603 / sampleRate, sourceOffset: 0, playbackRate: 5 / 6 },
            { startTime: 645_603 / sampleRate, endTime: 951_603 / sampleRate, sourceOffset: 1.625, playbackRate: 1 },
        ]);
    });

    it('chooses a bar after decode and honors a meter change that cuts an earlier bar', () => {
        timeSignatureMapStore.set({ changes: [{ id: 'seven', beat: 2.5, numerator: 7, denominator: 8 }] });
        const schedule = requireSchedule();
        // By the time the buffer arrives, the shortened bar has already gone by.
        const programme = schedule({ ...clock, currentTime: 10.7 });
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            { startTime: 609_603 / sampleRate, endTime: 1_070_403 / sampleRate, sourceOffset: 0, playbackRate: 5 / 6 },
        ]);
    });

    it('refuses a tempo ramp starting on the launch bar', () => {
        publishAnchor([
            { id: 'first', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'ramp', beat: 4, tempo: 100, curve: 'linear' },
            { id: 'target', beat: 8, tempo: 140, curve: 'instant' },
        ]);
        const onUnavailable = vi.fn();
        const schedule = prepareTempoSyncedPreview(120, onUnavailable);
        expect(schedule).toBeTypeOf('function');
        expect(schedule?.(clock)).toBeNull();
        expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('ramp');
    });

    it('refuses a native-authoritative roll even before its cursor feed is ready', () => {
        authority.status.mockReturnValue({ audibleCarrier: true, diagnostics: null });
        const onUnavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, onUnavailable)).toBeNull();
        expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('native-output');
    });

    it('refuses an engaged project loop', () => {
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 100, isLooping: true, loopEnd: 16 });
        const onUnavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, onUnavailable)).toBeNull();
        expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('looping');
    });

    it('rejects the outgoing ticket if the scheduler relocated while the file was loading', () => {
        const onUnavailable = vi.fn();
        const schedule = prepareTempoSyncedPreview(120, onUnavailable);
        expect(schedule).toBeTypeOf('function');
        advanceSchedulerDiscontinuityEpoch();
        publishAnchor([]);
        expect(schedule?.(clock)).toBeNull();
        expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('timing-changed');
    });

    it('stops an already armed preview on a meter edit and releases its clock observer', () => {
        const onUnavailable = vi.fn();
        const schedule = prepareTempoSyncedPreview(120, onUnavailable);
        expect(schedule).toBeTypeOf('function');
        const stop = vi.fn(() => dispose?.());
        const programme = schedule?.({ ...clock, stop });
        expect(programme?.segments).toHaveLength(1);
        dispose = programme?.dispose;

        timeSignatureMapStore.set({ changes: [{ id: 'new-bar', beat: 2.5, numerator: 7, denominator: 8 }] });

        expect(stop).toHaveBeenCalledOnce();
        expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('timing-changed');
        expect(schedulerSession.observeTempoPreviewClock).toBeNull();
    });
});
