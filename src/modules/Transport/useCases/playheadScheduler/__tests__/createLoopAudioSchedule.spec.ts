import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sidechainStore } from '#/modules/Routing/stores';

import { type SourceWithFade } from '../../../models/SourceWithFade';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduledAudioPartKeys } from '../../scheduling/scheduledAudioPartKeys';
import { createLoopAudioSchedule } from '../createLoopAudioSchedule';

const fixture = vi.hoisted(() => ({
    tracks: [] as {
        id: string;
        kind: string;
        muted: boolean;
        disabled?: boolean;
        sends: { busId: string; preFader: boolean }[];
        devices?: { id: string; bypassed: boolean }[];
        freezeState: { status: string; frozenBufferId?: string };
        clips: { id: string; type: string; startBeat: number; endBeat: number; audioBufferId: string }[];
    }[],
    time: 10,
    current: true,
    fail: false,
    advanceOnNextEmit: 0,
    advancePerEmit: 0,
    compensationSeconds: 0,
    midiReady: true,
}));
const buffer = vi.hoisted(() => ({ duration: 16 }));
const audioSets = vi.hoisted(() => [] as Set<string>[]);
const compensationCalls = vi.hoisted(() => [] as { trackId: string; pass: object | undefined }[]);
const emitted = vi.hoisted(() => [] as SourceWithFade[]);
const windows = vi.hoisted(() => [] as { from: number; to: number; anchor: number }[]);
vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: {
        get value() {
            return { tracks: fixture.tracks };
        },
    },
    gainEnvelopeStore: { value: null },
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    resolveClipsWithComping: (
        _id: string,
        clips: { startBeat: number; endBeat: number }[],
        window?: { fromBeat: number; toBeat: number }
    ) => (window ? clips.filter((clip) => clip.startBeat < window.toBeat && clip.endBeat > window.fromBeat) : clips),
}));
vi.mock('#/modules/MIDI/stores', () => ({
    midiStore: {
        get value() {
            return fixture.midiReady ? {} : null;
        },
    },
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: () => buffer,
    getCompensationDelay: (trackId: string, _omit?: unknown, _hosted?: unknown, pass?: object) => {
        compensationCalls.push({ trackId, pass });
        return fixture.compensationSeconds;
    },
}));
vi.mock('../../scheduling/scheduleFrozenTrack', () => ({ scheduleFrozenTrack: vi.fn() }));
vi.mock('../../scheduling/scheduleAudioClips', () => ({
    scheduleAudioClips: (
        from: number,
        to: number,
        _position: number,
        audio: Set<string>,
        _frozen: Set<string>,
        active: SourceWithFade[],
        _transport: typeof defaultTransportState,
        anchor: number
    ) => {
        windows.push({ from, to, anchor });
        audioSets.push(audio);
        if (audio.has('source')) {
            return;
        }
        const source = {
            scheduledTrackId: 'track',
            scheduledAudioKey: 'source',
            scheduledStartTime: anchor + fixture.compensationSeconds,
            scheduledEndTime: anchor + 10,
            compensationSeconds: fixture.compensationSeconds,
            start: vi.fn(),
            stop: vi.fn(),
            fadeGainNode: {
                gain: {
                    cancelAndHoldAtTime: vi.fn(),
                    cancelScheduledValues: vi.fn(),
                    setValueAtTime: vi.fn(),
                    linearRampToValueAtTime: vi.fn(),
                    value: 1,
                },
            },
        } as unknown as SourceWithFade;
        active.push(source);
        emitted.push(source);
        audio.add('source');
        scheduledAudioPartKeys.recordScheduledPartKey(audio, 'source', {
            trackId: 'track',
            clipId: 'clip',
            partKey: 'source',
            bufferId: 'buffer',
            buffer: buffer as unknown as AudioBuffer,
            compensation: fixture.compensationSeconds,
            startBeat: 0,
            endBeat: 4,
            regionStartBeat: 0,
            regionEndBeat: 4,
            programme: { source: [], envelope: null },
        });
        fixture.time += fixture.advanceOnNextEmit + fixture.advancePerEmit;
        fixture.advanceOnNextEmit = 0;
        if (fixture.fail) {
            throw new Error('Source emission failed');
        }
    },
}));

function make(clock: () => number = () => 0) {
    return createLoopAudioSchedule({
        context: {
            get currentTime() {
                return fixture.time;
            },
            sampleRate: 48000,
        } as BaseAudioContext,
        isCurrent: () => fixture.current,
        monotonicTime: clock,
    });
}
function input(loopEnd = 0.25, time = 10, position = 0) {
    return {
        transport: { ...defaultTransportState, tempo: 120, isPlaying: true, isLooping: true, loopStart: 0, loopEnd },
        changes: [],
        position,
        audioTime: time,
    };
}
beforeEach(() => {
    sidechainStore.set({ routes: [] });
    fixture.time = 10;
    fixture.current = true;
    fixture.fail = false;
    fixture.advanceOnNextEmit = 0;
    fixture.advancePerEmit = 0;
    fixture.compensationSeconds = 0;
    fixture.midiReady = true;
    compensationCalls.length = 0;
    emitted.length = 0;
    windows.length = 0;
    audioSets.length = 0;
    fixture.tracks = [
        {
            id: 'track',
            kind: 'audio',
            muted: false,
            disabled: false,
            sends: [],
            freezeState: { status: 'unfrozen' },
            clips: [{ id: 'clip', type: 'audio', startBeat: 0, endBeat: 4, audioBufferId: 'buffer' }],
        },
    ];
});
describe('loop buffer work and lifetime ownership', () => {
    it('shares compensation within a programme read and refreshes on the next refill', () => {
        fixture.tracks.push({ ...fixture.tracks[0]!, id: 'second', clips: [] });
        fixture.compensationSeconds = 0.25;
        const owner = make();
        owner.refill(input());
        const first = compensationCalls.filter((call) => call.pass !== undefined);
        expect(first.slice(0, 2).map((call) => call.trackId)).toEqual(['track', 'second']);
        expect(first[0]!.pass).toBe(first[1]!.pass);
        expect(emitted[0]!.scheduledStartTime).toBe(10.25);
        const previous = emitted[0]!;

        compensationCalls.length = 0;
        fixture.compensationSeconds = 0.5;
        fixture.time = 10.1;
        owner.refill(input(0.25, 10.1, 0.2));
        const second = compensationCalls.filter((call) => call.pass !== undefined);
        expect(second.slice(0, 2).map((call) => call.trackId)).toEqual(['track', 'second']);
        expect(second[0]!.pass).toBe(second[1]!.pass);
        expect(second[0]!.pass).not.toBe(first[0]!.pass);
        expect(previous.stop).toHaveBeenLastCalledWith(10.1);
        expect(emitted.at(-1)!.scheduledStartTime).toBe(windows.at(-1)!.anchor + 0.5);
    });

    it('excludes a disabled unmuted audio track from loop-audio playback, while scheduling an enabled one', () => {
        fixture.tracks[0]!.disabled = true;

        const disabledCoverage = make().refill(input());
        expect(disabledCoverage.windows).toBe(0);
        expect(emitted).toEqual([]);

        fixture.tracks[0]!.disabled = false;
        const enabledCoverage = make().refill(input());
        expect(enabledCoverage.windows).toBeGreaterThan(0);
        expect(emitted.length).toBeGreaterThan(0);
    });
    afterEach(() => {
        sidechainStore.set({ routes: [] });
    });

    it('excludes a muted audio track whose pre-fader send targets a disabled bus, while scheduling when the bus is enabled', () => {
        fixture.tracks[0]!.muted = true;
        fixture.tracks[0]!.sends = [{ busId: 'bus-1', preFader: true }];
        fixture.tracks.push({
            id: 'bus-1',
            kind: 'bus',
            muted: false,
            disabled: true,
            sends: [],
            freezeState: { status: 'unfrozen' },
            clips: [],
        });

        const disabledBusCoverage = make().refill(input());
        expect(disabledBusCoverage.windows).toBe(0);
        expect(emitted).toEqual([]);

        fixture.tracks[1]!.disabled = false;
        const enabledBusCoverage = make().refill(input());
        expect(enabledBusCoverage.windows).toBeGreaterThan(0);
        expect(emitted.length).toBeGreaterThan(0);
    });
    it('schedules a muted track with a pre-fader sidechain route into a live compressor and excludes post-fader', () => {
        fixture.tracks[0]!.muted = true;
        fixture.tracks.push({
            id: 'bass',
            kind: 'audio',
            muted: false,
            disabled: false,
            sends: [],
            devices: [{ id: 'comp-1', bypassed: false }],
            freezeState: { status: 'unfrozen' },
            clips: [],
        });

        sidechainStore.set({
            routes: [
                {
                    id: 'sc-post',
                    sourceTrackId: 'track',
                    targetTrackId: 'bass',
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'post-fader',
                },
            ],
        });
        expect(make().refill(input()).windows).toBe(0);
        expect(emitted).toEqual([]);

        sidechainStore.set({
            routes: [
                {
                    id: 'sc-pre',
                    sourceTrackId: 'track',
                    targetTrackId: 'bass',
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ],
        });
        expect(make().refill(input()).windows).toBeGreaterThan(0);
        expect(emitted.length).toBeGreaterThan(0);
    });
    it('admits an active MIDI track carrying an audio clip to the loop programme', () => {
        fixture.tracks[0]!.kind = 'midi';

        const coverage = make().refill(input());

        expect(coverage.windows).toBeGreaterThan(0);
        expect(emitted.length).toBeGreaterThan(0);
    });
    it('admits status-only frozen MIDI audio without a bake, but waits for MIDI state before a frozen bake', () => {
        fixture.tracks[0]!.kind = 'midi';
        fixture.tracks[0]!.freezeState.status = 'frozen';
        fixture.midiReady = false;

        expect(make().refill(input()).windows).toBeGreaterThan(0);
        expect(emitted.length).toBeGreaterThan(0);

        emitted.length = 0;
        windows.length = 0;
        audioSets.length = 0;
        fixture.tracks[0]!.freezeState.frozenBufferId = 'buffer';
        expect(make().refill(input()).windows).toBe(0);
        expect(emitted).toHaveLength(0);
    });
    it('publishes only completed coverage and keeps an admitted successor on late promotion', () => {
        const owner = make();
        expect(owner.refill(input()).through).toBe(10.35);
        const successor = owner.poolAt(10.125, true)?.sources[0];
        fixture.time = 10.2;
        owner.refill(input(0.25, 10.2, 0.15));
        expect(owner.poolAt(10.2)?.sources[0]).toBe(successor);
        expect(successor?.stop).toHaveBeenCalledExactlyOnceWith(10.25);
    });
    it('bounds tiny-loop work with an unmoving monotonic clock and reports the shortfall', () => {
        const owner = make();
        const coverage = owner.refill(input(2e-10));
        expect(coverage.windows).toBe(64);
        expect(coverage.shortfall).toBe('pass-budget');
        expect(coverage.through).toBeLessThan(10.000001);
        expect(emitted).toHaveLength(64);
    });
    it('stops at the measured time allowance between complete units', () => {
        const clock = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(40);
        const owner = make(clock);
        expect(owner.refill(input())).toMatchObject({ through: 10.125, windows: 1, shortfall: 'time-budget' });
        expect(emitted).toHaveLength(1);
    });
    it('measures the completed350ms horizon after preparation advances the actual audio clock', () => {
        fixture.advanceOnNextEmit = 0.02;
        const coverage = make().refill(input());
        expect(coverage.shortfall).toBeNull();
        expect(coverage.through - fixture.time).toBeCloseTo(0.35, 12);
        expect(coverage.target).toBeCloseTo(10.37, 12);
        expect(coverage.completionAudioTime).toBe(10.02);
        expect(coverage.through).toBeGreaterThanOrEqual(coverage.completionAudioTime + 0.35);
    });
    it('reports a finite shortfall when the audio clock keeps outrunning tiny-loop preparation', () => {
        fixture.advancePerEmit = 0.01;
        const coverage = make().refill(input(2e-10));
        expect(coverage.windows).toBe(64);
        expect(coverage.shortfall).toBe('pass-budget');
        expect(coverage.through).toBeLessThan(coverage.completionAudioTime + 0.35);
        expect(emitted).toHaveLength(64);
    });
    it('skips an empty programme without walking its billions of empty passes', () => {
        fixture.tracks = [];
        expect(make().refill(input(2e-10))).toMatchObject({ through: 10.35, windows: 0, shortfall: null });
        expect(emitted).toEqual([]);
    });
    it('cancels all future sources before their starts, including a start less than5ms away', () => {
        const owner = make();
        owner.refill(input());
        const future = owner.poolAt(10.125, true)?.sources[0];
        fixture.time = 10.124;
        owner.reset();
        expect(future?.stop).toHaveBeenLastCalledWith(10.124);
    });
    it('keeps earlier envelope events until the future seam ramp', () => {
        make().refill(input());
        const gain = emitted[0]?.fadeGainNode?.gain;
        expect(gain?.cancelAndHoldAtTime).toHaveBeenCalledExactlyOnceWith(10.12);
        expect(gain?.cancelScheduledValues).not.toHaveBeenCalled();
        expect(gain?.linearRampToValueAtTime).toHaveBeenCalledExactlyOnceWith(0, 10.125);
    });
    it('retires a cancelled generation and emits nothing on its late continuation', () => {
        const owner = make();
        owner.refill(input());
        const count = emitted.length;
        fixture.current = false;
        expect(owner.refill(input()).shortfall).toBe('retired');
        expect(emitted).toHaveLength(count);
        expect(owner.active).toBe(false);
    });
    it('cancels a failed partial suffix without retiring earlier completed pass sources', () => {
        const owner = make();
        owner.refill(input());
        const completed = [...emitted];
        const stops = completed.map((source) => vi.mocked(source.stop).mock.calls.map((call) => [...call]));
        const metadataBefore = audioSets.map((audio) => scheduledAudioPartKeys.scheduledPartMetadataCount(audio));
        fixture.fail = true;
        expect(() => owner.refill(input(0.25, 10.1, 0.2))).toThrow('Source emission failed');
        expect(owner.coverage.through).toBe(10.375);
        expect(owner.poolAt(10.375, true)?.sources).toEqual([]);
        expect(emitted.at(-1)?.stop).toHaveBeenLastCalledWith(10);
        expect(audioSets.length).toBeGreaterThan(metadataBefore.length);
        expect(scheduledAudioPartKeys.scheduledPartMetadataCount(audioSets.at(-1)!)).toBe(0);
        expect(
            audioSets
                .slice(0, metadataBefore.length)
                .map((audio) => scheduledAudioPartKeys.scheduledPartMetadataCount(audio))
        ).toEqual(metadataBefore);
        for (const [index, source] of completed.entries()) {
            expect(vi.mocked(source.stop).mock.calls).toEqual(stops[index]);
        }
    });
    it('drops metadata for a reconciled-away key when a failed window rolls back to the prior pass', () => {
        const owner = make();
        owner.refill(input());
        const emittedBefore = emitted.length;
        expect(emittedBefore).toBeGreaterThan(0);

        fixture.time = 10.1;
        fixture.tracks[0]!.freezeState = { status: 'frozen', frozenBufferId: 'buffer' };
        fixture.fail = true;
        expect(() => owner.refill(input(0.25, 10.1, 0))).toThrow('Source emission failed');
        expect(emitted.length).toBeGreaterThan(emittedBefore);

        const failedAudio = audioSets.at(-1)!;
        expect(failedAudio.size).toBe(0);
        expect(scheduledAudioPartKeys.scheduledPartMetadataCount(failedAudio)).toBe(0);
        expect(scheduledAudioPartKeys.snapshotScheduledPartMetadata(failedAudio)).toBeUndefined();
    });
    it('does not snapshot or restore scheduled-part key membership the dedup set no longer holds', () => {
        const scheduled = new Set(['kept', 'absent']);
        const meta = {
            trackId: 'track',
            clipId: 'clip',
            partKey: 'source',
            bufferId: 'buffer',
            buffer: buffer as unknown as AudioBuffer,
            compensation: 0,
            startBeat: 0,
            endBeat: 4,
            regionStartBeat: 0,
            regionEndBeat: 4,
            programme: { source: [], envelope: null },
        };
        scheduledAudioPartKeys.recordScheduledPartKey(scheduled, 'kept', meta);
        scheduledAudioPartKeys.recordScheduledPartKey(scheduled, 'absent', meta);
        scheduled.delete('absent');

        const snapshot = scheduledAudioPartKeys.snapshotScheduledPartMetadata(scheduled);
        expect(snapshot?.records.get('source')?.scheduledKeys).toEqual(new Set(['kept']));

        const absent = new Set<string>();
        scheduledAudioPartKeys.restoreScheduledPartMetadata(absent, snapshot);
        expect(scheduledAudioPartKeys.scheduledPartMetadataCount(absent)).toBe(0);

        const kept = new Set(['kept']);
        scheduledAudioPartKeys.restoreScheduledPartMetadata(kept, snapshot);
        expect(scheduledAudioPartKeys.scheduledPartMetadataCount(kept)).toBe(1);
        const restored = scheduledAudioPartKeys.snapshotScheduledPartMetadata(kept);
        expect(restored?.records.get('source')?.scheduledKeys).toEqual(new Set(['kept']));
        expect(restored).not.toBe(snapshot);
    });
    it('removes each forgotten key from its metadata record and drops the record with the last key', () => {
        const scheduled = new Set(['first', 'second']);
        const meta = {
            trackId: 'track',
            clipId: 'clip',
            partKey: 'source',
            bufferId: 'buffer',
            buffer: buffer as unknown as AudioBuffer,
            compensation: 0,
            startBeat: 0,
            endBeat: 4,
            regionStartBeat: 0,
            regionEndBeat: 4,
            programme: { source: [], envelope: null },
        };
        scheduledAudioPartKeys.recordScheduledPartKey(scheduled, 'first', meta);
        scheduledAudioPartKeys.recordScheduledPartKey(scheduled, 'second', meta);

        scheduledAudioPartKeys.forgetScheduledAudioKey(scheduled, 'first');
        expect(scheduled.has('first')).toBe(false);
        expect(scheduledAudioPartKeys.scheduledPartMetadataCount(scheduled)).toBe(1);

        scheduledAudioPartKeys.forgetScheduledAudioKey(scheduled, 'second');
        expect(scheduled.has('second')).toBe(false);
        expect(scheduledAudioPartKeys.scheduledPartMetadataCount(scheduled)).toBe(0);
        expect(scheduledAudioPartKeys.snapshotScheduledPartMetadata(scheduled)).toBeUndefined();
    });
    it('reconciles only the retained admitted window rather than widening it to the whole pass', () => {
        const owner = make();
        owner.refill(input(4));
        fixture.tracks[0]!.clips[0]!.audioBufferId = 'replacement';
        fixture.time = 10.1;
        owner.refill(input(4, 10.1, 0.2));
        expect(windows[1]?.anchor).toBe(10);
        expect(windows[1]?.from).toBe(0);
        expect(windows[1]?.to).toBeCloseTo(0.7, 12);
    });
    it('continues pending retained reconciliation after a work shortfall without revisiting its completed prefix', () => {
        fixture.compensationSeconds = 0.5;
        let bounded = false;
        let clockReads = 0;
        const owner = make(() => (!bounded || ++clockReads <= 2 ? 0 : 40));
        owner.refill(input());
        fixture.time = 10.2;
        owner.refill(input(0.25, 10.2, 0.15));
        const oldSecondPass = owner.poolAt(10.125, true)!.sources[0]!;
        fixture.tracks[0]!.clips[0]!.audioBufferId = 'replacement';
        const firstRepair = windows.length;
        bounded = true;
        expect(owner.refill(input(0.25, 10.2, 0.15))).toMatchObject({
            windows: 1,
            through: 10.2,
            shortfall: 'time-budget',
        });
        expect(windows[firstRepair]?.anchor).toBe(10);
        // Unreconciled future material is already invalidated, even when its
        // replacement cannot be admitted within this turn's work allowance.
        expect(oldSecondPass.stop).toHaveBeenLastCalledWith(10.2);
        const nextRepair = windows.length;
        bounded = false;
        expect(owner.refill(input(0.25, 10.2, 0.15)).shortfall).toBeNull();
        expect(windows[nextRepair]?.anchor).toBe(10.125);
        expect(windows.slice(nextRepair).some((window) => window.anchor === 10)).toBe(false);
    });
    it('keeps an unchanged compensated successor when only another MIDI track unfreezes', () => {
        fixture.compensationSeconds = 0.5;
        fixture.tracks.push({
            id: 'midi',
            kind: 'midi',
            muted: false,
            sends: [],
            freezeState: { status: 'frozen', frozenBufferId: 'midi-bake' },
            clips: [{ id: 'midi-clip', type: 'midi', startBeat: 0, endBeat: 4, audioBufferId: 'midi-bake' }],
        });
        let bounded = false;
        let previousHorizon = Number.NEGATIVE_INFINITY;
        const owner = make(() =>
            bounded && (emitted.at(-1)?.scheduledStartTime ?? Infinity) <= previousHorizon ? 40 : 0
        );
        owner.refill(input());
        const successor = owner.poolAt(10.125, true)!.sources[0]! as SourceWithFade;
        expect(successor.scheduledStartTime).toBe(10.625);
        const stopsBeforeChange = vi.mocked(successor.stop).mock.calls.map((call) => [...call]);

        fixture.tracks[1]!.freezeState = { status: 'unfrozen' };
        fixture.time = 10.624;
        const emissionsBeforeChange = emitted.length;
        previousHorizon = Math.max(...emitted.map((source) => source.scheduledStartTime ?? 0));
        bounded = true;
        const coverage = owner.refill(input(0.25, 10.624, 0.15));

        expect(vi.mocked(successor.stop).mock.calls).toEqual(stopsBeforeChange);
        const newEmissions = emitted.slice(emissionsBeforeChange);
        expect(newEmissions.length).toBeGreaterThan(0);
        for (const source of newEmissions) {
            expect(source.scheduledStartTime).toBeGreaterThan(previousHorizon);
        }
        expect(coverage.shortfall).toBeNull();
        expect(coverage.through).toBeGreaterThanOrEqual(coverage.target);
    });
});
