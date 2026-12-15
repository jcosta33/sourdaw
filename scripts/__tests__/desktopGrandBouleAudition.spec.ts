// @vitest-environment node
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';

import { errors, type Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    assertBlackHoleInput,
    blackHoleCaptureAllowsHiddenDefault,
    cardDeviceId,
    driveDesktopGrandBouleAudition,
} from '../desktopGrandBouleAuditionDrive.ts';
import {
    auditionFailure,
    CaptureReadError,
    freshAuditionObservations,
    measureEarlyPreview,
    measurePreviewCoverage,
    measureReferencePhase,
    measureSignalWindow,
    validWindow,
    type AuditionObservations,
    type AuditionReceiverIntegrity,
    type SignalWindow,
} from '../desktopGrandBouleAuditionEvidence.ts';
import {
    captureAdmissionFailure,
    captureBlackHole,
    captureReadFailure,
    openBlackHoleMedia,
    RECEIVE_WORKLET,
} from '../desktopGrandBouleCapture.ts';
import {
    grandBouleNativeTiming,
    readGrandBouleNativeTiming,
    type GrandBouleNativeTiming,
} from '../desktopGrandBouleNativeTiming.ts';
import { observeGrandBouleReceiverIntegrity } from '../desktopGrandBouleReceiverIntegrity.ts';

const appBoundary = vi.hoisted(() => ({
    launchEditorSession: vi.fn(),
    readyWorkspace: vi.fn(),
    quitEditorSession: vi.fn(),
}));
const execFileSync = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:child_process')>()),
    execFileSync,
}));
vi.mock('../desktopFermenterDrive.ts', () => appBoundary);

const nativePosition = {
    playheadFrame: 5120,
    running: true,
    playing: true,
    batchesApplied: 12,
    engineId: '9007199254740993',
    engineIncarnation: 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:3',
    captureClock: {
        epoch: 2,
        streamEpoch: 4,
        sampleRate: 48000,
        presentationSeconds: 44.2,
        quality: 'estimated' as const,
        uncertaintySeconds: 0.001,
    },
    captureClockQuery: { epoch: 2, enteredSeconds: 44.21, leavingSeconds: 44.22 },
    masterPeak: 0.17,
    stripPeaks: { reference: 0.08, grandBoule: 0.5 },
};

describe('Grand Boule native timing', () => {
    it('brackets the exact bridge query with renderer time and capture frames', async () => {
        vi.useFakeTimers();
        const reply = Promise.withResolvers<unknown>();
        const invoke = vi.fn(() => reply.promise);
        vi.stubGlobal('window', { sourdaw: { invoke } });
        const receiver = { frame: vi.fn().mockReturnValueOnce(8192).mockReturnValueOnce(8448) };
        try {
            const started = performance.now();
            const reading = readGrandBouleNativeTiming(receiver, 'reference');
            expect(receiver.frame).toHaveBeenCalledTimes(1);
            expect(invoke).toHaveBeenCalledExactlyOnceWith('engine_transport_position', []);
            await vi.advanceTimersByTimeAsync(9);
            reply.resolve(nativePosition);
            expect(await reading).toEqual({
                before: { frame: 8192, rendererMs: started },
                after: { frame: 8448, rendererMs: started + 9 },
                transport: {
                    playheadFrame: 5120,
                    running: true,
                    playing: true,
                    batchesApplied: 12,
                    engineId: '9007199254740993',
                    engineIncarnation: 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:3',
                    captureClock: nativePosition.captureClock,
                    captureClockQuery: nativePosition.captureClockQuery,
                    heldPeaks: { master: 0.17, reference: 0.08 },
                },
            });
        } finally {
            vi.useRealTimers();
            vi.unstubAllGlobals();
        }
    });

    it('rejects malformed query clocks and reports a missing bridge', async () => {
        const receiver = { frame: () => 8192 };
        const invoke = vi.fn().mockResolvedValue({
            ...nativePosition,
            captureClockQuery: { epoch: 2, enteredSeconds: 44.22, leavingSeconds: 44.21 },
        });
        try {
            vi.stubGlobal('window', {});
            expect(await readGrandBouleNativeTiming(receiver, 'reference')).toBe('unavailable');
            vi.stubGlobal('window', { sourdaw: { invoke } });
            expect(await readGrandBouleNativeTiming(receiver, 'reference')).toBe('invalid');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('limits records and passively timestamps only the output XRuns during the arm', async () => {
        vi.useFakeTimers();
        const bus = new EventEmitter();
        const reading = {
            before: { frame: 128, rendererMs: 1 },
            after: { frame: 256, rendererMs: 2 },
            transport: { ...nativePosition, heldPeaks: { master: 0.17, reference: 0.08 } },
        };
        const read = vi.fn(async () => reading);
        const reports: GrandBouleNativeTiming[] = [];
        try {
            const stop = grandBouleNativeTiming(bus, read)('close', reports);
            bus.emit('console', { text: () => '[AudioEngine] native engine streamError on the input stream: xrun' });
            const delivery = performance.now();
            const xrun = { text: () => '[AudioEngine] native engine streamError on the output stream: xrun' };
            for (let i = 0; i < 33; i++) {
                bus.emit('console', xrun);
            }
            await vi.advanceTimersByTimeAsync(11_000);
            expect(read).toHaveBeenCalledTimes(160);
            expect(reports[0]).toMatchObject({
                status: 'bounded',
                consoleDelivery: { outputXrunNodeMs: Array(32).fill(delivery), truncated: true },
            });
            expect(reports[0]?.samples).toHaveLength(160);
            expect(reports[0]?.samples[1]).toMatchObject({ sentNodeMs: delivery + 50, receivedNodeMs: delivery + 50 });
            stop();
            expect(bus.listenerCount('console')).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('resumes on the next sampling tick after a retired arm releases the outstanding query', async () => {
        vi.useFakeTimers();
        const messages = new EventEmitter();
        const pending = Promise.withResolvers<'invalid'>();
        const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue('unavailable');
        const reports: GrandBouleNativeTiming[] = [];
        try {
            const start = grandBouleNativeTiming(messages, read);
            start('held', reports)();
            const stop = start('release', reports);
            await vi.advanceTimersByTimeAsync(100);
            expect(read).toHaveBeenCalledTimes(1);
            pending.resolve('invalid');
            await vi.advanceTimersByTimeAsync(50);
            stop();
            expect(read).toHaveBeenCalledTimes(2);
            expect(reports).toMatchObject([
                { status: 'stopped', pendingAtStop: true },
                { status: 'unavailable', pendingAtStop: false },
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('allows the arm to end with an unsettled probe and discards its later completion', async () => {
        vi.useFakeTimers();
        const bus = new EventEmitter();
        const pending = Promise.withResolvers<'invalid'>();
        const read = vi.fn(() => pending.promise);
        const reports: GrandBouleNativeTiming[] = [];
        try {
            const start = grandBouleNativeTiming(bus, read);
            const stop = start('held', reports);
            await vi.advanceTimersByTimeAsync(12001);
            stop();
            const stopOther = start('release', reports);
            stopOther();
            expect(read).toHaveBeenCalledTimes(1);
            pending.resolve('invalid');
            await pending.promise;
            expect(reports).toMatchObject([
                { kind: 'held', status: 'bounded', pendingAtStop: true, samples: [] },
                { kind: 'release', status: 'busy', pendingAtStop: false, samples: [] },
            ]);
            expect(bus.listenerCount('console')).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});

function signal(firstFrame = 0, frames = 32768, preview = 0.01, sentinel = 0.02): SignalWindow {
    return measureSignalWindow({
        firstFrame,
        endFrame: firstFrame + frames,
        sampleRate: 48000,
        values: Array.from(
            { length: frames },
            (_, i) =>
                sentinel * Math.sin((2 * Math.PI * 220 * i) / 48000) +
                preview * Math.sin((2 * Math.PI * 261.625565 * i) / 48000)
        ),
    });
}
function auditionPcm(firstFrame: number, frames: number, previewEnd = frames, previewStart = 0) {
    const sampleRate = 48000;
    return {
        firstFrame,
        endFrame: firstFrame + frames,
        sampleRate,
        values: Array.from({ length: frames }, (_, index) => {
            const time = (firstFrame + index - 36864) / sampleRate;
            const reference = 0.02 * Math.sin((2 * Math.PI * 220 * index) / sampleRate);
            if (index < previewStart || index >= previewEnd) {
                return reference;
            }
            return reference + 0.025 * Math.exp(-1.3 * time) * Math.sin(2 * Math.PI * 261.625565 * time);
        }),
    };
}
function undampedTail(firstFrame: number, frames: number): SignalWindow {
    return measureSignalWindow(auditionPcm(firstFrame, frames));
}
const completeReceiverIntegrity = {
    status: 'complete',
    reason: null,
    events: 4300,
    peakBufferUsage: 0.3,
    onData: 786,
    provideInput: 2940,
    fifoFull: 0,
    underruns: 0,
} as const;

function complete(): AuditionObservations {
    const o = freshAuditionObservations();
    return {
        ...o,
        input: 'BlackHole 2ch',
        output: 'BlackHole 2ch',
        trackId: 'track',
        referenceTrackId: 'audio-reference',
        deviceId: 'piano',
        appQuit: true,
        quiet: signal(0, 32768, 0, 0),
        receiverIntegrity: (['held', 'release', 'close'] as const).map((kind, index) => ({
            ...completeReceiverIntegrity,
            kind,
            upstream: {
                status: 'complete',
                rendererClock: { pid: 31, tid: 41, rendererMs: 8000 * index, traceUs: 8_000_000 * index },
                captureCallbacks: 480,
                captureBlockSizes: [{ frames: 128, callbacks: 480 }],
                captureBlockSizesOmitted: 0,
                faultCount: 0,
                faults: [],
            },
        })),
        trials: (['held', 'release', 'close'] as const).map((kind) => {
            const actionFrame = 70144;
            const late = auditionPcm(69632, 98304, kind === 'held' ? 98304 : 0);
            return {
                kind,
                pressFrame: 32768,
                scheduled: signal(0, 32768, 0),
                positive: undampedTail(36864, 32768),
                late: measureSignalWindow(late),
                early: measureEarlyPreview(late, actionFrame),
                coverage: measurePreviewCoverage(late),
                referencePhase: measureReferencePhase(late),
                actionFrame,
                nativeCarrier: true,
                advancing: true,
            };
        }),
    };
}
describe('Grand Boule packaged output evidence', () => {
    it.each([
        { kind: 'release', phase: -0.9215239384810388, amplitude: 0.04687662920933939, limit: 0.000019792261373861664 },
        { kind: 'close', phase: 2.8483877621967664, amplitude: 0.04687669043680457, limit: 0.000019851978410716778 },
    ])('separates the signed $kind reference from C4 at the held null', ({ phase, amplitude, limit }) => {
        const width = 9600;
        const windowOffset = 52800;
        const sampleRate = 48000;
        const late = {
            firstFrame: 69632,
            endFrame: 167936,
            sampleRate,
            values: Array.from(
                { length: 98304 },
                (_, index) => amplitude * Math.sin((2 * Math.PI * 220 * (index - windowOffset)) / sampleRate + phase)
            ),
        };
        const readC4 = () => measurePreviewCoverage(late)!.windows[11]!;
        expect(readC4()).toMatchObject({ firstFrame: late.firstFrame + windowOffset, frames: width });
        expect(readC4().preview).toBeLessThan(limit);
        expect(measureEarlyPreview(late, late.firstFrame + 512)!.preview).toBeLessThan(1e-10);
        for (let index = 0; index < width; index++) {
            late.values[windowOffset + index] =
                late.values[windowOffset + index]! +
                0.00004 * Math.sin((2 * Math.PI * 261.625565 * index) / sampleRate);
        }
        expect(readC4().preview).toBeGreaterThan(limit);
    });

    it('discriminates matched held decay, ordinary release and close while sentinel continues', () => {
        const observations = complete();
        const held = observations.trials[0]!;
        expect(held.late.preview / held.positive.preview).toBeCloseTo(0.07, 3);
        expect(auditionFailure(observations)).toBeNull();
    });
    it.each(['release', 'close'] as const)(
        'rejects C4 in a %s that stays quiet early and returns in the final tail',
        (kind) => {
            const o = complete();
            const trial = o.trials.find((candidate) => candidate.kind === kind)!;
            const late = auditionPcm(69632, 98304, 98304, 65536);
            trial.late = measureSignalWindow(late);
            trial.referencePhase = measureReferencePhase(late);
            expect(trial.early?.preview).toBeLessThan(0.0002);
            expect(auditionFailure(o)).toBe('preview-did-not-release');
        }
    );
    it.each(['release', 'close'] as const)('rejects audible C4 persisting through a timely %s', (kind) => {
        const o = complete();
        const trial = o.trials.find((candidate) => candidate.kind === kind)!;
        const late = auditionPcm(69632, 98304, 9400);
        trial.late = measureSignalWindow(late);
        trial.early = measureEarlyPreview(late, trial.actionFrame);
        trial.coverage = measurePreviewCoverage(late);
        trial.referencePhase = measureReferencePhase(late);
        expect(trial.early?.preview).toBeGreaterThan(0.005);
        expect(trial.late.preview).toBeLessThan(0.00001);
        expect(trial.late.minimumSentinel).toBeGreaterThan(0.01);
        expect(auditionFailure(o)).toBe('preview-did-not-release');
    });
    it.each(['release', 'close'] as const)('rejects C4 returning only in the middle of a timely %s', (kind) => {
        const o = complete();
        const trial = o.trials.find((candidate) => candidate.kind === kind)!;
        const late = auditionPcm(69632, 98304, 65536, 11000);
        trial.late = measureSignalWindow(late);
        trial.early = measureEarlyPreview(late, trial.actionFrame);
        trial.coverage = measurePreviewCoverage(late);
        trial.referencePhase = measureReferencePhase(late);
        expect(trial.early?.preview).toBeLessThan(0.0002);
        expect(trial.late.preview).toBeLessThan(0.00001);
        expect(trial.late.minimumSentinel).toBeGreaterThan(0.01);
        expect(auditionFailure(o)).toBe('preview-did-not-release');
    });
    it('rejects a missing or aliased reference track identity', () => {
        const o = complete();
        o.referenceTrackId = o.trackId;
        expect(auditionFailure(o)).toBe('audition-incomplete');
        o.referenceTrackId = null;
        expect(auditionFailure(o)).toBe('audition-incomplete');
    });
    it('rejects a delayed action beyond 200 ms or stopped playhead', () => {
        const o = complete();
        const release = o.trials[1]!;
        release.actionFrame = release.positive.endFrame + 9601;
        expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
        release.actionFrame--;
        release.early = measureEarlyPreview(auditionPcm(69632, 98304, 0), release.actionFrame);
        expect(auditionFailure(o)).toBeNull();
        release.advancing = false;
        expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
    });
    it('anchors early PCM using capture frames and refuses unavailable samples', () => {
        const late = { ...auditionPcm(69632, 98304), sampleRate: 44107 };
        expect(measureEarlyPreview(late, 70144)).toMatchObject({ firstFrame: 74554, endFrame: 78965, frames: 4411 });
        expect(measureEarlyPreview({ ...late, values: late.values.slice(0, 9332) }, 70144)).toBeNull();
        expect(measureEarlyPreview(late, 64000)).toBeNull();
        expect(measureEarlyPreview(late, 160000)).toBeNull();
    });
    it('rejects missing, truncated, unanchored and invalid early evidence', () => {
        const o = complete();
        const trial = o.trials[2]!;
        const early = trial.early!;
        for (const malformed of [
            null,
            { ...early, frames: early.frames - 1 },
            { ...early, firstFrame: early.firstFrame + 1, endFrame: early.endFrame + 1 },
            { ...early, preview: NaN },
            { ...early, preview: -0.01 },
            { ...early, preview: 2.01 },
        ]) {
            trial.early = malformed;
            expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
        }
        Reflect.deleteProperty(trial, 'early');
        expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
    });
    it('measures overlapping 200 ms spans through the exact last frame of the capture', () => {
        const late = auditionPcm(69632, 98304);
        const coverage = measurePreviewCoverage(late)!;
        expect(coverage.sampleRate).toBe(48000);
        expect(coverage.windows).toHaveLength(20);
        expect(coverage.windows[0]).toMatchObject({ firstFrame: 69632, endFrame: 79232, frames: 9600 });
        expect(coverage.windows[1]).toMatchObject({ firstFrame: 74432, endFrame: 84032, frames: 9600 });
        expect(coverage.windows.at(-1)).toMatchObject({ firstFrame: 158336, endFrame: 167936, frames: 9600 });
        expect(measurePreviewCoverage({ ...late, values: late.values.slice(0, -1) })).toBeNull();
    });
    it.each([44107, 48000])('keeps continuous 220 Hz phase anchored to the late interval at %s Hz', (sampleRate) => {
        const firstFrame = 69632;
        const phase = -2.8;
        const values = Array.from(
            { length: 98304 },
            (_, i) => 0.046875 * Math.sin((2 * Math.PI * 220 * i) / sampleRate + phase)
        );
        const endFrame = firstFrame + values.length;
        const witness = measureReferencePhase({ firstFrame, endFrame, sampleRate, values })!;
        const width = Math.floor(sampleRate * 0.05);
        expect(witness.sampleRate).toBe(sampleRate);
        expect(witness.windows).toHaveLength(Math.ceil(values.length / width));
        for (const [index, window] of witness.windows.entries()) {
            const start = Math.min(firstFrame + index * width, endFrame - width);
            expect(window.firstFrame).toBe(start);
            expect(window.endFrame).toBe(start + width);
            expect(window.amplitude).toBeCloseTo(0.046875, 10);
            expect(window.phaseRadians).toBeCloseTo(phase, 10);
            expect(window.residualRms).toBeLessThan(1e-8);
        }
    });
    it('sees the expected persistent phase step after replaying 128 reference frames', () => {
        const late = auditionPcm(69632, 98304, 0);
        const replayStart = 56832;
        const repeated = 128;
        const slipped = {
            ...late,
            values: late.values.map((value, index) => (index < replayStart ? value : late.values[index - repeated]!)),
        };
        const witness = measureReferencePhase(slipped)!;
        const edge = late.firstFrame + replayStart;
        const straddling = witness.windows.find((window) => window.firstFrame < edge && edge < window.endFrame)!;
        expect(straddling).toMatchObject({ firstFrame: 124832, endFrame: 127232 });
        expect(straddling.residualRms).toBeGreaterThan(0.005);
        const expectedShift = (-2 * Math.PI * 220 * repeated) / late.sampleRate;
        for (const window of witness.windows) {
            if (window === straddling) {
                continue;
            }
            const shift = window.endFrame <= edge ? 0 : expectedShift;
            expect(Math.cos(window.phaseRadians)).toBeCloseTo(Math.cos(shift), 10);
            expect(Math.sin(window.phaseRadians)).toBeCloseTo(Math.sin(shift), 10);
            expect(window.amplitude).toBeCloseTo(0.02, 10);
        }
        expect(measurePreviewCoverage(slipped)!.windows.some((window) => window.preview > 0.0003)).toBe(true);
    });
    it.each(['held', 'release', 'close'] as const)(
        'rejects an exact late %s interval with a 128-frame reference slip',
        (kind) => {
            const observations = complete();
            const trial = observations.trials.find((candidate) => candidate.kind === kind)!;
            const late = auditionPcm(69632, 98304, kind === 'held' ? 98304 : 0);
            const continuousReference = auditionPcm(69632, 98304, 0).values;
            for (let i = 56832; i < late.values.length; i++) {
                late.values[i] = late.values[i]! - continuousReference[i]! + continuousReference[i - 128]!;
            }
            trial.late = measureSignalWindow(late);
            trial.early = measureEarlyPreview(late, trial.actionFrame);
            trial.coverage = measurePreviewCoverage(late);
            trial.referencePhase = measureReferencePhase(late);
            expect(trial.late.minimumSentinel).toBeGreaterThan(0.01);
            expect(auditionFailure(observations)).toBe('reference-continuity-invalid');
        }
    );
    it('refuses incomplete, shifted, malformed and weak reference phase evidence', () => {
        const observations = complete();
        const close = observations.trials[2]!;
        const measured = close.referencePhase!;
        const [first, ...rest] = measured.windows;
        const patchFirst = (change: Partial<NonNullable<typeof first>>) => ({
            ...measured,
            windows: [{ ...first!, ...change }, ...rest],
        });
        for (const invalid of [
            null,
            { ...measured, sampleRate: 44100 },
            { ...measured, windows: measured.windows.slice(0, -1) },
            { ...measured, windows: measured.windows.toReversed() },
            patchFirst({ endFrame: first!.endFrame - 1 }),
            patchFirst({ phaseRadians: NaN }),
            patchFirst({ phaseRadians: 3.2 }),
            patchFirst({ amplitude: Infinity }),
            patchFirst({ amplitude: 0.0099 }),
            patchFirst({ residualRms: -1 }),
        ]) {
            close.referencePhase = invalid;
            expect(auditionFailure(observations)).toBe('reference-continuity-invalid');
        }
        Reflect.deleteProperty(close, 'referencePhase');
        expect(auditionFailure(observations)).toBe('reference-continuity-invalid');
    });
    it('accepts a small reference phase step across the wrapped angle boundary', () => {
        const observations = complete();
        const phase = observations.trials[2]!.referencePhase!;
        for (const window of phase.windows) {
            window.phaseRadians = -Math.PI + 0.02;
        }
        phase.windows[0]!.phaseRadians = Math.PI - 0.02;

        expect(auditionFailure(observations)).toBeNull();
    });
    it('rejects FIFO loss even when a 2400-frame replay preserves the 220 Hz waveform', () => {
        const observations = complete();
        const close = observations.trials[2]!;
        const late = auditionPcm(69632, 98304, 0);
        const original = late.values.slice();
        for (let i = 56832; i < late.values.length; i++) {
            late.values[i] = original[i - 5 * 480]!;
        }
        expect(Math.max(...late.values.map((sample, index) => Math.abs(sample - original[index]!)))).toBeLessThan(
            1e-14
        );
        close.late = measureSignalWindow(late);
        close.early = measureEarlyPreview(late, close.actionFrame);
        close.coverage = measurePreviewCoverage(late);
        close.referencePhase = measureReferencePhase(late);
        expect(auditionFailure(observations)).toBeNull();

        observations.receiverIntegrity[2]!.fifoFull = 5;
        expect(auditionFailure(observations)).toBe('receiver-integrity-invalid');
    });
    it('refuses proof without complete receiver tracing and both callback witnesses', () => {
        const observations = complete();
        for (const [index, arm] of observations.receiverIntegrity.entries()) {
            for (const invalid of [
                { ...arm, status: 'unavailable' as const },
                { ...arm, status: 'incomplete' as const },
                { ...arm, status: 'data-loss' as const },
                { ...arm, reason: 'flush-timeout' as const },
                { ...arm, events: 200_001 },
                { ...arm, peakBufferUsage: 1 },
                { ...arm, onData: 0 },
                { ...arm, provideInput: 0 },
                { ...arm, underruns: 1 },
                { ...arm, onData: Infinity },
                { ...arm, upstream: { ...arm.upstream!, captureCallbacks: 0 } },
                { ...arm, upstream: { ...arm.upstream!, rendererClock: null } },
            ]) {
                observations.receiverIntegrity[index] = invalid;
                expect(auditionFailure(observations)).toBe('receiver-integrity-invalid');
            }
            observations.receiverIntegrity[index] = arm;
        }
        Reflect.deleteProperty(observations.receiverIntegrity[1]!, 'upstream');
        expect(auditionFailure(observations)).toBe('receiver-integrity-invalid');
        Reflect.deleteProperty(observations, 'receiverIntegrity');
        expect(auditionFailure(observations)).toBe('receiver-integrity-invalid');
    });
    it('requires one distinct renderer clock for each ordered arm', () => {
        const observations = complete();
        const [held, release, close] = observations.receiverIntegrity;
        for (const rows of [
            [held!, release!],
            [release!, held!, close!],
            [held!, { ...release!, kind: 'held' as const }, close!],
            [held!, { ...held!, kind: 'release' as const }, close!],
            [
                held!,
                {
                    ...release!,
                    upstream: {
                        ...release!.upstream!,
                        rendererClock: { ...release!.upstream!.rendererClock!, pid: 32 },
                    },
                },
                close!,
            ],
        ]) {
            observations.receiverIntegrity = rows;
            expect(auditionFailure(observations)).toBe('receiver-integrity-invalid');
        }
        observations.receiverIntegrity = [held!, release!, close!];
        expect(auditionFailure(observations)).toBeNull();
    });
    it('retains a real C4 recurrence without the persistent reference phase shift', () => {
        const observations = complete();
        const close = observations.trials[2]!;
        const start = 56832;
        const length = 3600;
        const late = auditionPcm(69632, 98304, 0);
        for (let i = 0; i < length; i++) {
            const envelope = Math.sin((Math.PI * i) / length) ** 2;
            const c4 = 0.03 * envelope * Math.sin((2 * Math.PI * 261.625565 * i) / late.sampleRate);
            late.values[start + i] = late.values[start + i]! + c4;
        }
        close.late = measureSignalWindow(late);
        close.early = measureEarlyPreview(late, close.actionFrame);
        close.coverage = measurePreviewCoverage(late);
        close.referencePhase = measureReferencePhase(late);
        expect(close.early?.preview).toBeLessThan(0.0002);
        expect(close.late.preview).toBeLessThan(0.00001);
        expect(auditionFailure(observations)).toBe('preview-did-not-release');
        const witness = close.referencePhase!;
        expect(Math.max(...witness.windows.map((window) => window.residualRms))).toBeGreaterThan(0.01);
        const burstStart = late.firstFrame + start;
        const burstEnd = burstStart + length;
        const before = witness.windows.filter((window) => window.endFrame <= burstStart);
        const after = witness.windows.filter((window) => window.firstFrame >= burstEnd);
        expect(before.length).toBeGreaterThan(0);
        expect(after.length).toBeGreaterThan(0);
        for (const window of [...before, ...after]) {
            expect(window.phaseRadians).toBeCloseTo(0, 10);
        }
    });
    it('omits reference phase for malformed or incomplete late PCM', () => {
        const late = auditionPcm(69632, 98304, 0);
        for (const invalid of [
            { ...late, firstFrame: -1 },
            { ...late, endFrame: late.endFrame + 1 },
            { ...late, sampleRate: Infinity },
            { ...late, values: late.values.slice(0, -1) },
            { ...late, values: [...late.values, 0] },
        ]) {
            expect(measureReferencePhase(invalid)).toBeNull();
        }
        const gap = 49091;
        const nonFinite = [...late.values];
        nonFinite[gap] = NaN;
        expect(measureReferencePhase({ ...late, values: nonFinite })).toBeNull();

        const sparse = late.values.slice(0, gap).concat(Array<number>(1), late.values.slice(gap + 1));
        expect(sparse).toHaveLength(late.values.length);
        expect(gap in sparse).toBe(false);
        expect(measureReferencePhase({ ...late, values: sparse })).toBeNull();
    });
    it('refuses missing, shifted, truncated or invalid C4 coverage', () => {
        const o = complete();
        const trial = o.trials[2]!;
        const coverage = trial.coverage!;
        const [first, ...rest] = coverage.windows;
        const patchFirst = (change: Partial<NonNullable<typeof first>>) => ({
            ...coverage,
            windows: [{ ...first!, ...change }, ...rest],
        });
        for (const malformed of [
            null,
            { ...coverage, sampleRate: 44100 },
            { ...coverage, windows: coverage.windows.slice(0, -1) },
            patchFirst({ firstFrame: first!.firstFrame + 1 }),
            patchFirst({ frames: first!.frames - 1 }),
            patchFirst({ preview: NaN }),
            patchFirst({ preview: -0.01 }),
            patchFirst({ preview: 2.01 }),
        ]) {
            trial.coverage = malformed;
            expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
        }
        trial.coverage = coverage;
        expect(auditionFailure(o)).toBeNull();
    });
    it('rejects a held control without early C4 even when its final tail is present', () => {
        const o = complete();
        const held = o.trials[0]!;
        held.early = { ...held.early!, preview: 0 };
        expect(auditionFailure(o)).toBe('held-control-decayed');
    });
    it('rejects sentinel loss and a short drop inside an otherwise positive post-action span', () => {
        const o = complete();
        const values = Array.from({ length: 98304 }, (_, i) =>
            i >= 8192 && i < 16384 ? 0 : 0.02 * Math.sin((2 * Math.PI * 220 * i) / 48000)
        );
        o.trials[2]!.late = measureSignalWindow({ firstFrame: 69632, endFrame: 167936, sampleRate: 48000, values });
        expect(o.trials[2]!.late.sentinel).toBeGreaterThan(0.01);
        expect(auditionFailure(o)).toBe('positive-or-sentinel-lost');
    });
    it('rejects a decayed held control and missing positive preview', () => {
        const o = complete();
        o.trials[0]!.late = signal(69632, 98304, 0);
        expect(auditionFailure(o)).toBe('held-control-decayed');
        o.trials[0]!.positive = signal(36864, 32768, 0);
        expect(auditionFailure(o)).toBe('positive-or-sentinel-lost');
    });
    it('rejects noise, absent frames, stale windows, rate drift and missing carrier', () => {
        const o = complete();
        o.quiet!.rms = 0.01;
        expect(auditionFailure(o)).toBe('quiet-baseline-invalid');
        o.quiet = signal(0, 32768, 0, 0);
        o.trials[0]!.late.firstFrame++;
        expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
        o.trials[0]!.late = signal(69632, 98304, 0.008);
        o.trials[0]!.nativeCarrier = false;
        expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
        o.trials[0]!.nativeCarrier = true;
        o.trials[0]!.late.sampleRate = 44100;
        expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
        expect(validWindow({ ...signal(), frames: 0 })).toBe(false);
        expect(validWindow({ ...signal(), rms: NaN })).toBe(false);
    });
    it('rejects mismatched note age and preview content already present before pressing', () => {
        const o = complete();
        o.trials[1]!.pressFrame -= 128;
        expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
        o.trials[1]!.pressFrame += 128;
        o.trials[1]!.scheduled = signal(0);
        expect(auditionFailure(o)).toBe('positive-or-sentinel-lost');
        o.trials[1]!.scheduled = signal(0, 32768, 0, 0);
        expect(auditionFailure(o)).toBe('positive-or-sentinel-lost');
        o.trials[1]!.scheduled = signal(128, 32768, 0);
        expect(auditionFailure(o)).toBe('clock-or-playback-invalid');
    });
    it.each([0.0001, 0.00011])(
        'rejects unchanged release at or near the measured floor with positive C4 %s',
        (amplitude) => {
            const observations = complete();
            observations.quiet!.rms = 0.00001;
            for (const trial of observations.trials) {
                trial.scheduled.preview = 0;
                trial.positive.preview = amplitude;
                trial.late.preview = trial.kind === 'held' ? amplitude : Math.min(amplitude, 0.0001);
            }
            expect(auditionFailure(observations)).toBe('preview-did-not-release');
        }
    );
    it('retains unavailable capture as no proof', () => {
        const o = complete();
        o.unavailable = 'permission-or-capture-unavailable';
        expect(auditionFailure(o)).toBe('capture-unavailable');
    });
});

type Processor = {
    port: { onmessage: ({ data }: { data: { start: number; count: number } }) => void };
    process: (input: number[][][]) => boolean;
};
function worklet() {
    const messages: { error?: string; firstFrame?: number; endFrame?: number; values?: Float32Array }[] = [];
    let processor: Processor | undefined;
    const scope = {
        currentFrame: 0,
        sampleRate: 48000,
        AudioWorkletProcessor: class {
            port = { postMessage: (data: (typeof messages)[number]) => messages.push(data) };
        },
        registerProcessor: (_name: string, Constructor: new () => Processor) => {
            processor = new Constructor();
        },
    };
    runInNewContext(RECEIVE_WORKLET, scope);
    if (!processor) {
        throw new Error('processor absent');
    }
    return {
        processor,
        scope,
        messages,
        tick: (channel = true, value = 0.125, frames = 128) => {
            processor!.process(channel ? [[Array(frames).fill(value)]] : [[]]);
            scope.currentFrame += 128;
        },
    };
}
describe('actual bounded receive worklet', () => {
    it('returns exact historical contiguous frames without an audible output', () => {
        const w = worklet();
        w.tick();
        w.processor.port.onmessage({ data: { start: 128, count: 32768 } });
        for (let i = 0; i < 256; i++) {
            w.tick();
        }
        expect(w.messages[0]).toMatchObject({ firstFrame: 128, endFrame: 32896 });
        expect(w.messages[0]!.values).toHaveLength(32768);
        w.processor.port.onmessage({ data: { start: 128, count: 32768 } });
        w.tick();
        expect(w.messages[1]).toMatchObject({ firstFrame: 128, endFrame: 32896 });
    });
    it.each(['gap', 'empty'] as const)('fails closed on %s input', (kind) => {
        const w = worklet();
        w.tick();
        w.processor.port.onmessage({ data: { start: 128, count: 32768 } });
        if (kind === 'gap') {
            w.scope.currentFrame += 128;
        }
        w.tick(kind !== 'empty');
        expect(w.messages).toEqual([{ error: 'capture-continuity-lost' }]);
    });
    it.each(['skipped', 'channel-less'] as const)(
        'recovers a fresh read after %s quanta before and during acquisition',
        (kind) => {
            const w = worklet();
            const gap = () => {
                if (kind === 'skipped') {
                    w.scope.currentFrame += 128;
                } else {
                    w.tick(false);
                }
            };
            w.tick(true, 0.0625);
            gap();
            w.tick(true, 0.125);
            w.processor.port.onmessage({ data: { start: 0, count: 256 } });
            w.tick(true, 0.25);
            gap();
            w.tick(true, 0.5);
            expect(w.messages).toEqual([]);
            w.tick(true, 0.75);
            expect(w.messages).toEqual([
                { firstFrame: 640, endFrame: 896, sampleRate: 48000, values: expect.anything() },
            ]);
            expect(Array.from(w.messages[0]!.values!)).toEqual([...Array(128).fill(0.5), ...Array(128).fill(0.75)]);
        }
    );
    it('rejects exact intervals crossing an observed gap and serves exact future and retained post-gap intervals', () => {
        const w = worklet();
        w.tick(true, 0.125);
        w.processor.port.onmessage({ data: { start: 96, count: 256 } });
        w.tick();
        expect(w.messages).toEqual([]);
        w.tick(false);
        expect(w.messages).toEqual([{ error: 'capture-continuity-lost' }]);

        w.processor.port.onmessage({ data: { start: 448, count: 128 } });
        w.tick(true, 0.25);
        expect(w.messages).toHaveLength(1);
        w.tick(true, 0.5);
        expect(w.messages[1]).toMatchObject({ firstFrame: 448, endFrame: 576, sampleRate: 48000 });
        const samples = [...Array(64).fill(0.25), ...Array(64).fill(0.5)];
        expect(Array.from(w.messages[1]!.values!)).toEqual(samples);

        w.processor.port.onmessage({ data: { start: 224, count: 224 } });
        w.tick(true, 0.75);
        expect(w.messages[2]).toEqual({ error: 'capture-window-stale' });
        w.processor.port.onmessage({ data: { start: 448, count: 128 } });
        w.tick(true, 0.875);
        expect(w.messages[3]).toMatchObject({ firstFrame: 448, endFrame: 576, sampleRate: 48000 });
        expect(Array.from(w.messages[3]!.values!)).toEqual(samples);
    });
    it('keeps an exact future anchor when an earlier skipped quantum cannot intersect it', () => {
        const w = worklet();
        w.tick(true, 0.125);
        w.processor.port.onmessage({ data: { start: 448, count: 128 } });
        w.scope.currentFrame += 128;
        w.tick(true, 0.25);
        w.tick(true, 0.5);
        expect(w.messages).toEqual([]);
        w.tick(true, 0.75);
        expect(w.messages[0]).toMatchObject({ firstFrame: 448, endFrame: 576, sampleRate: 48000 });
        expect(Array.from(w.messages[0]!.values!)).toEqual([...Array(64).fill(0.5), ...Array(64).fill(0.75)]);
    });
    it('discards a partial fresh read when a quantum has the wrong size', () => {
        const w = worklet();
        w.processor.port.onmessage({ data: { start: 0, count: 256 } });
        w.tick(true, 0.125);
        w.tick(true, 0.25, 127);
        w.tick(true, 0.5);
        expect(w.messages).toEqual([]);
        w.tick(true, 0.75);
        expect(w.messages[0]).toMatchObject({ firstFrame: 256, endFrame: 512 });
        expect(Array.from(w.messages[0]!.values!)).toEqual([...Array(128).fill(0.5), ...Array(128).fill(0.75)]);
    });
    it('rejects a reversed clock without presenting its samples as a later fresh read', () => {
        const w = worklet();
        w.tick();
        w.tick();
        w.scope.currentFrame = 128;
        w.processor.port.onmessage({ data: { start: 0, count: 128 } });
        w.tick(true, 0.25);
        w.processor.port.onmessage({ data: { start: 0, count: 128 } });
        w.tick(true, 0.5);
        expect(w.messages).toEqual([{ error: 'capture-continuity-lost' }, { error: 'capture-continuity-lost' }]);
    });
    it('waits for first real input and rejects nonexistent pre-start history', () => {
        const w = worklet();
        w.processor.port.onmessage({ data: { start: 0, count: 32768 } });
        w.tick(false);
        w.scope.currentFrame = 4096;
        for (let i = 0; i < 256; i++) {
            w.tick();
        }
        expect(w.messages[0]).toMatchObject({ firstFrame: 4096, endFrame: 36864 });
        w.processor.port.onmessage({ data: { start: 128, count: 32768 } });
        w.tick();
        expect(w.messages[1]).toEqual({ error: 'capture-window-stale' });
    });
    it('refuses frames aged out of its bounded ring', () => {
        const w = worklet();
        for (let i = 0; i < 2100; i++) {
            w.tick();
        }
        w.processor.port.onmessage({ data: { start: 128, count: 32768 } });
        w.tick();
        expect(w.messages).toEqual([{ error: 'capture-window-stale' }]);
    });
});

describe('packaged receiver read bridge', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    async function receiver() {
        const port = {
            onmessage: null as ((event: { data: unknown }) => void) | null,
            postMessage: vi.fn(),
        };
        const context = {
            state: 'running',
            sampleRate: 48000,
            audioWorklet: { addModule: vi.fn() },
            createMediaStreamSource: () => ({ connect: vi.fn() }),
            resume: vi.fn(),
        };
        const track = { readyState: 'live' };
        const media = { context, track, stream: {}, input: 'BlackHole 2ch' };
        vi.stubGlobal(
            'AudioWorkletNode',
            class {
                port = port;
            }
        );
        const page = {
            evaluateHandle: async () => ({
                evaluate: async (read: (value: typeof media, src: string) => unknown, src: string) => read(media, src),
                evaluateHandle: async (read: (value: typeof media) => unknown) => {
                    const value = await read(media);
                    return {
                        evaluate: async (evaluate: (value: unknown) => unknown) => {
                            try {
                                return await evaluate(value);
                            } catch (error) {
                                throw new Error(`jsHandle.evaluate: ${String(error)}\n    at renderer`, {
                                    cause: error,
                                });
                            }
                        },
                    };
                },
                dispose: vi.fn(),
            }),
        } as unknown as Pick<Page, 'evaluateHandle'>;
        const handle = await captureBlackHole(page);
        return {
            context,
            track,
            port,
            sample: () => handle.evaluate((value) => value.sample(128, 2)),
            reply: (data: unknown) => port.onmessage?.({ data }),
        };
    }

    it.each([
        [{ error: 'capture-continuity-lost' }, 'capture-continuity-lost'],
        [{ error: 'capture-window-stale' }, 'capture-window-stale'],
        [{ error: 'capture-private-path' }, 'capture-message-invalid'],
        [{ error: 'capture-window-stale', unexpected: true }, 'capture-message-invalid'],
        [null, 'capture-message-invalid'],
        [{ firstFrame: 129, endFrame: 131, sampleRate: 48000, values: new Float32Array(2) }, 'capture-message-invalid'],
        [{ firstFrame: 128, endFrame: 130, sampleRate: 44100, values: new Float32Array(2) }, 'capture-message-invalid'],
    ])('retains only a valid known error from worklet reply %j', async (reply, code) => {
        const bridge = await receiver();
        const reading = bridge.sample();
        bridge.reply(reply);
        expect(await reading.catch(captureReadFailure)).toBe(code);
    });

    it('forwards exact anchored values and coordinates after a typed worklet rejection', async () => {
        const bridge = await receiver();
        const rejected = bridge.sample();
        bridge.reply({ error: 'capture-continuity-lost' });
        expect(await rejected.catch(captureReadFailure)).toBe('capture-continuity-lost');
        const reading = bridge.sample();
        bridge.reply({ firstFrame: 128, endFrame: 130, sampleRate: 48000, values: new Float32Array([0.125, 0.5]) });
        await expect(reading).resolves.toEqual({
            firstFrame: 128,
            endFrame: 130,
            sampleRate: 48000,
            values: [0.125, 0.5],
        });
        expect(bridge.port.postMessage.mock.calls).toEqual([[{ start: 128, count: 2 }], [{ start: 128, count: 2 }]]);
    });

    it('retains known capture read codes from renderer handle requests only', () => {
        expect(
            captureReadFailure(new Error('jsHandle.evaluateHandle: Error: capture-window-stale\n    at renderer'))
        ).toBe('capture-window-stale');
        expect(captureReadFailure(new Error('jsHandle.evaluateHandle: Error: capture-private-detail'))).toBeUndefined();
        expect(
            captureReadFailure(new Error('unexpected: jsHandle.evaluateHandle: Error: capture-window-stale'))
        ).toBeUndefined();
    });

    it('ends reads at the existing deadline and ignores a late reply', async () => {
        vi.useFakeTimers();
        const bridge = await receiver();
        const reading = bridge.sample().catch(captureReadFailure);
        await vi.advanceTimersByTimeAsync(8000);
        expect(await reading).toBe('capture-clock-stale');
        const successor = bridge.sample().catch(captureReadFailure);
        bridge.reply({ firstFrame: 128, endFrame: 130, sampleRate: 48000, values: new Float32Array(2) });
        expect(await successor).toBe('capture-clock-stale');
        expect(bridge.port.postMessage).toHaveBeenCalledTimes(1);
    });

    it.each(['suspended clock', 'stopped track'] as const)('refuses a window from a %s', async (failure) => {
        const bridge = await receiver();
        if (failure === 'suspended clock') {
            bridge.context.state = 'suspended';
        } else {
            bridge.track.readyState = 'ended';
        }
        expect(await bridge.sample().catch(captureReadFailure)).toBe('capture-clock-unavailable');
        expect(bridge.port.postMessage).not.toHaveBeenCalled();
    });
});

describe('read-only BlackHole input admission', () => {
    function selector(current: string) {
        const calls: string[][] = [];
        return {
            calls,
            run(args: string[]): string {
                calls.push(args);
                if (args.length !== 3 || args.join(' ') !== '-c -t input') {
                    throw new Error('unexpected audio command');
                }
                return current;
            },
        };
    }
    it('checks the exact current input without selecting a device', () => {
        const source = selector('BlackHole 2ch');
        assertBlackHoleInput(source.run);
        expect(source.calls).toEqual([['-c', '-t', 'input']]);
    });
    it.each(['Built-in Microphone', ''])('rejects missing or drifted exact input %j', (current) => {
        const source = selector(current);
        expect(() => assertBlackHoleInput(source.run)).toThrow();
        expect(source.calls).toEqual([['-c', '-t', 'input']]);
    });
    it.each([null, 'device-card-', 'device-card-a/b', 'unrelated'])(
        'rejects absent or invalid inspector identity %s',
        (id) => {
            expect(() => cardDeviceId(id)).toThrow('missing generated Grand Boule device identity');
        }
    );
    it('narrows the exact generated inspector identity', () => {
        expect(cardDeviceId('device-card-owned-123')).toBe('owned-123');
    });
});

const mediaStreamCategory = 'disabled-by-default-mediastream';
function receiverEvent(name: string, args?: object) {
    return { name: `WebAudioMediaStreamAudioSink::${name}`, cat: mediaStreamCategory, pid: 31, args };
}

function captureCallback() {
    return {
        cat: 'audio',
        name: 'AUAudioInputStream::Provide',
        ph: 'X',
        pid: 21,
        tid: 7,
        ts: 2_540_000,
        dur: 120,
        args: { number_of_frames: 128 },
    };
}

function mockBrowserReceiverTrace(flushArmEvents = false) {
    const session = new EventEmitter();
    const rendererMs = 801;
    const rendererMark = vi.fn(async (_evaluate: (name: string) => number, _name: string) => rendererMs);
    const marker = (pid = 31) => ({
        cat: 'blink.user_timing',
        name: rendererMark.mock.calls.at(-1)?.[1],
        ph: 'I',
        ts: 2_500_000 + (rendererMark.mock.calls.length - 1) * 1000,
        pid,
        tid: 41,
        args: {
            data: { startTime: rendererMs + rendererMark.mock.calls.length - 1, navigationId: 'private document' },
        },
    });
    const batch = (...value: object[]) => session.emit('Tracing.dataCollected', { value });
    const dispatch = async (method: string, _options?: object) => {
        if (method === 'Tracing.end') {
            if (flushArmEvents) {
                batch(marker(), captureCallback(), receiverEvent('OnData'), receiverEvent('ProvideInput'));
            }
            session.emit('Tracing.tracingComplete', { dataLossOccurred: false });
        }
    };
    const send = vi.fn(dispatch);
    const detach = vi.fn();
    const newCDPSession = vi.fn();
    const newBrowserCDPSession = vi.fn().mockResolvedValue(Object.assign(session, { send, detach }));
    const context = () => ({ newCDPSession, browser: () => ({ newBrowserCDPSession }) });
    const page = { context, evaluate: rendererMark } as unknown as Page;
    return {
        page,
        context,
        newCDPSession,
        session,
        send,
        detach,
        newBrowserCDPSession,
        batch,
        rendererMark,
        marker,
        rendererMs,
    };
}

describe('Grand Boule receiver integrity trace', () => {
    afterEach(() => vi.useRealTimers());

    it('counts exact FIFO events and callback witnesses without retaining any raw trace data', async () => {
        const trace = mockBrowserReceiverTrace(true);
        const observe = vi.fn(async () => {
            trace.session.emit('Tracing.dataCollected', {
                value: [
                    receiverEvent('OnData', { frames: 480, private: 'device detail' }),
                    receiverEvent('OnData under lock'),
                    { ...receiverEvent('OnData FIFO full'), cat: 'audio' },
                    ...Array.from({ length: 5 }, () => receiverEvent('OnData FIFO full')),
                    receiverEvent('ProvideInput underrun'),
                ],
            });
        });
        const report = vi.fn<(integrity: AuditionReceiverIntegrity) => void>();
        await observeGrandBouleReceiverIntegrity(trace.page, observe, report);
        expect(trace.newBrowserCDPSession).toHaveBeenCalledExactlyOnceWith();
        expect(trace.send.mock.calls).toEqual([
            [
                'Tracing.start',
                {
                    transferMode: 'ReportEvents',
                    bufferUsageReportingInterval: 1000,
                    traceConfig: {
                        recordMode: 'recordUntilFull',
                        traceBufferSizeInKb: 8192,
                        includedCategories: [mediaStreamCategory, 'audio', 'blink.user_timing'],
                        excludedCategories: ['*'],
                    },
                },
            ],
            ['Tracing.end'],
        ]);
        expect(trace.send.mock.invocationCallOrder[0]).toBeLessThan(observe.mock.invocationCallOrder[0]!);
        expect(observe.mock.invocationCallOrder[0]).toBeLessThan(trace.send.mock.invocationCallOrder[1]!);
        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'complete',
                onData: 2,
                provideInput: 1,
                fifoFull: 5,
                underruns: 1,
                upstream: expect.objectContaining({ status: 'complete' }),
            })
        );
        expect(trace.detach).toHaveBeenCalledExactlyOnceWith();
        expect(trace.session.eventNames()).toEqual([]);
    });

    it('anchors one whole-browser trace to the actual renderer and attributes capture faults by callback span', async () => {
        const trace = mockBrowserReceiverTrace();
        const observe = vi.fn(async () => {
            trace.batch(
                { ...receiverEvent('OnData'), pid: 31 },
                { ...receiverEvent('ProvideInput'), pid: 31 },
                { ...receiverEvent('OnData FIFO full'), pid: 31 },
                { ...receiverEvent('OnData FIFO full'), pid: 32 },
                { ...receiverEvent('ProvideInput underrun'), pid: 32 },
                {
                    cat: 'audio',
                    name: 'AUAudioInputStream::Provide',
                    ph: 'X',
                    pid: 21,
                    tid: 7,
                    ts: 2540000,
                    dur: 120,
                    args: { number_of_frames: 128 },
                },
                {
                    cat: 'audio',
                    name: 'Glitch!',
                    ph: 'I',
                    pid: 21,
                    tid: 7,
                    ts: 2540020,
                    args: { 'glitch duration': 2667, 'glitch count': 1 },
                },
                { cat: 'audio', name: 'Glitch!', ph: 'I', pid: 22, tid: 7, ts: 2540020 },
                { cat: 'audio', name: 'Glitch!', ph: 'I', pid: 21, tid: 7, ts: 2550020 },
                {
                    cat: 'audio',
                    name: 'AUAudioInputStream::Provide',
                    ph: 'X',
                    pid: 21,
                    tid: 7,
                    ts: 2550000,
                    dur: 120,
                    args: { number_of_frames: 128 },
                },
                { cat: 'audio', name: 'AudioUnitRender error', ph: 'I', pid: 21, tid: 7, ts: 2560000 },
                trace.marker()
            );
        });
        const report = vi.fn();
        await observeGrandBouleReceiverIntegrity(trace.page, observe, report);

        expect(trace.newBrowserCDPSession).toHaveBeenCalledOnce();
        expect(trace.newCDPSession).not.toHaveBeenCalled();
        expect(trace.send).toHaveBeenCalledTimes(2);
        expect(trace.send).toHaveBeenNthCalledWith(
            1,
            'Tracing.start',
            expect.objectContaining({
                traceConfig: expect.objectContaining({
                    includedCategories: [mediaStreamCategory, 'audio', 'blink.user_timing'],
                    traceBufferSizeInKb: 8192,
                }),
            })
        );
        expect(trace.send.mock.invocationCallOrder[0]).toBeLessThan(trace.rendererMark.mock.invocationCallOrder[0]!);
        expect(trace.rendererMark.mock.invocationCallOrder[0]).toBeLessThan(observe.mock.invocationCallOrder[0]!);
        expect(report).toHaveBeenCalledExactlyOnceWith({
            status: 'complete',
            reason: null,
            events: 12,
            peakBufferUsage: 0,
            onData: 1,
            provideInput: 1,
            fifoFull: 1,
            underruns: 0,
            upstream: {
                status: 'complete',
                rendererClock: { pid: 31, tid: 41, traceUs: 2_500_000, rendererMs: trace.rendererMs },
                captureCallbacks: 2,
                captureBlockSizes: [{ frames: 128, callbacks: 2 }],
                captureBlockSizesOmitted: 0,
                faultCount: 4,
                faults: [
                    {
                        kind: 'glitch',
                        source: 'capture-callback',
                        durationUs: 2667,
                        count: 1,
                        pid: 21,
                        tid: 7,
                        traceUs: 2540020,
                    },
                    {
                        kind: 'glitch',
                        source: 'unknown',
                        durationUs: null,
                        count: null,
                        pid: 22,
                        tid: 7,
                        traceUs: 2540020,
                    },
                    {
                        kind: 'glitch',
                        source: 'capture-callback',
                        durationUs: null,
                        count: null,
                        pid: 21,
                        tid: 7,
                        traceUs: 2550020,
                    },
                    { kind: 'capture-render-error', pid: 21, tid: 7, traceUs: 2560000 },
                ],
            },
        });
        expect(trace.detach).toHaveBeenCalledOnce();
        expect(trace.session.eventNames()).toEqual([]);
    });

    it('supplies an explicit whole-millisecond start time from the renderer callback', async () => {
        const trace = mockBrowserReceiverTrace();
        const now = () => 801.32;
        const mark = vi.fn((_name: string, options?: { startTime: number }) => ({
            startTime: options?.startTime ?? now(),
        }));
        const clearMarks = vi.fn();
        trace.rendererMark.mockImplementation(async (evaluate, markerName) => {
            const result: unknown = runInNewContext(`(${evaluate.toString()})(markerName)`, {
                markerName,
                performance: { now, mark, clearMarks },
            });
            if (typeof result !== 'number') {
                throw new TypeError('expected the renderer mark to return a timestamp');
            }
            return result;
        });
        const report = vi.fn();
        await observeGrandBouleReceiverIntegrity(
            trace.page,
            async () => {
                trace.batch(
                    trace.marker(),
                    captureCallback(),
                    { ...receiverEvent('OnData'), pid: 31 },
                    { ...receiverEvent('ProvideInput'), pid: 31 }
                );
            },
            report
        );

        const markerName = trace.rendererMark.mock.calls[0]?.[1];
        expect(mark).toHaveBeenCalledExactlyOnceWith(markerName, { startTime: 801 });
        expect(clearMarks).toHaveBeenCalledExactlyOnceWith(markerName);
        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'complete',
                onData: 1,
                provideInput: 1,
                upstream: expect.objectContaining({
                    rendererClock: { pid: 31, tid: 41, traceUs: 2_500_000, rendererMs: 801 },
                }),
            })
        );
    });

    it.each([
        { name: 'missing' },
        { name: 'duplicate' },
        { name: 'mismatched-clock', returnedMs: 801, traceMs: 800 },
        { name: 'old adjacent clocks', returnedMs: 431.70000000298023, traceMs: 431.7000000029802 },
        { name: 'old wider floating mismatch', returnedMs: 1036.5999999940395, traceMs: 1036.59999999404 },
        { name: 'matching fractional clock', returnedMs: 801.32, traceMs: 801.32 },
        { name: 'negative clock', returnedMs: -1, traceMs: -1 },
        { name: 'unsafe clock', returnedMs: Number.MAX_SAFE_INTEGER + 1, traceMs: Number.MAX_SAFE_INTEGER + 1 },
        { name: 'nonfinite-clock', returnedMs: 801, traceMs: Number.NaN },
        { name: 'valid' },
    ])(
        'keeps foreign receiver callbacks out of proof with a $name renderer marker',
        async ({ name, returnedMs, traceMs }) => {
            const trace = mockBrowserReceiverTrace();
            if (returnedMs !== undefined) {
                trace.rendererMark.mockResolvedValue(returnedMs);
            }
            const report = vi.fn();
            await observeGrandBouleReceiverIntegrity(
                trace.page,
                async () => {
                    trace.batch({ ...receiverEvent('OnData'), pid: 32 }, { ...receiverEvent('ProvideInput'), pid: 32 });
                    if (name === 'valid') {
                        trace.batch(trace.marker(), captureCallback());
                    } else if (name === 'duplicate') {
                        trace.batch(trace.marker(), trace.marker(32));
                    } else if (traceMs !== undefined) {
                        trace.batch({ ...trace.marker(32), args: { data: { startTime: traceMs } } });
                    }
                },
                report
            );
            let reason = 'marker-invalid';
            if (name === 'valid') {
                reason = 'receiver-callbacks-missing';
            } else if (name === 'missing') {
                reason = 'marker-missing';
            }
            expect(report).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    status: 'incomplete',
                    reason,
                    onData: 0,
                    provideInput: 0,
                    fifoFull: 0,
                    underruns: 0,
                })
            );
        }
    );

    it('caps upstream details and refuses a browser trace that exhausts the receive event limit', async () => {
        const trace = mockBrowserReceiverTrace();
        const report = vi.fn<(integrity: AuditionReceiverIntegrity) => void>();
        await observeGrandBouleReceiverIntegrity(
            trace.page,
            async () => {
                trace.batch(
                    trace.marker(),
                    ...Array.from({ length: 70 }, (_, index) => ({
                        cat: 'audio',
                        name: 'Glitch!',
                        ph: 'I',
                        pid: 21,
                        tid: 7,
                        ts: 2_540_000 + index,
                    }))
                );
                trace.session.emit('Tracing.dataCollected', { value: Array<object>(200_000).fill({}) });
            },
            report
        );
        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'data-loss',
                reason: 'event-limit',
                events: 200_001,
                upstream: expect.objectContaining({ status: 'incomplete', faultCount: 70 }),
            })
        );
        expect(report.mock.calls[0]?.[0].upstream?.faults).toHaveLength(64);
    });

    it('refuses an anchored renderer trace with no browser capture callback', async () => {
        const trace = mockBrowserReceiverTrace();
        const report = vi.fn();
        await observeGrandBouleReceiverIntegrity(
            trace.page,
            async () => {
                trace.batch(trace.marker(), receiverEvent('OnData'), receiverEvent('ProvideInput'));
            },
            report
        );

        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'incomplete',
                reason: 'capture-callbacks-missing',
                onData: 1,
                provideInput: 1,
                upstream: expect.objectContaining({ captureCallbacks: 0 }),
            })
        );
    });

    it('refuses a marker that resolves after the renderer deadline', async () => {
        vi.useFakeTimers();
        const trace = mockBrowserReceiverTrace(true);
        const evaluating = Promise.withResolvers<void>();
        const marking = Promise.withResolvers<number>();
        trace.rendererMark.mockImplementation(async () => {
            evaluating.resolve();
            return await marking.promise;
        });
        const report = vi.fn();
        const outcome = observeGrandBouleReceiverIntegrity(
            trace.page,
            async () => {
                marking.resolve(trace.rendererMs);
            },
            report
        );
        await evaluating.promise;
        await vi.advanceTimersByTimeAsync(4000);
        await outcome;
        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'incomplete',
                reason: 'marker-evaluation-timeout',
                onData: 0,
                provideInput: 0,
                upstream: expect.objectContaining({ rendererClock: null, captureCallbacks: 1 }),
            })
        );
    });

    it('refuses a target-only trace when browser attachment fails before start', async () => {
        const trace = mockBrowserReceiverTrace();
        trace.newBrowserCDPSession.mockRejectedValue(new Error('browser CDP unavailable'));
        const report = vi.fn();
        await observeGrandBouleReceiverIntegrity(trace.page, vi.fn(), report);
        expect(trace.newCDPSession).not.toHaveBeenCalled();
        expect(trace.rendererMark).not.toHaveBeenCalled();
        expect(trace.send).not.toHaveBeenCalled();
        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'unavailable',
                reason: 'attach-failed',
                onData: 0,
                provideInput: 0,
                upstream: expect.objectContaining({ status: 'unavailable' }),
            })
        );
    });

    it.each([
        { payload: { dataLossOccurred: true }, expected: 'data-loss', reason: 'reported-data-loss' },
        { payload: {}, expected: 'incomplete', reason: 'malformed-completion' },
        {
            payload: { dataLossOccurred: false, stream: 'unexpected' },
            expected: 'incomplete',
            reason: 'malformed-completion',
        },
    ])('refuses a malformed or lossy trace completion $payload', async ({ payload, expected, reason }) => {
        const trace = mockBrowserReceiverTrace();
        trace.send.mockImplementation(async (method) => {
            if (method === 'Tracing.end') {
                trace.session.emit('Tracing.tracingComplete', payload);
            }
        });
        const report = vi.fn();

        await observeGrandBouleReceiverIntegrity(trace.page, vi.fn(), report);

        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: expected,
                reason,
                onData: 0,
                provideInput: 0,
                fifoFull: 0,
                underruns: 0,
                upstream: expect.objectContaining({ status: 'incomplete' }),
            })
        );
        expect(trace.detach).toHaveBeenCalledExactlyOnceWith();
    });

    it.each([
        { event: 'Tracing.dataCollected', payload: null, status: 'incomplete', reason: 'malformed-events' },
        { event: 'Tracing.bufferUsage', payload: { percentFull: 1 }, status: 'data-loss', reason: 'buffer-full' },
        {
            event: 'Tracing.tracingComplete',
            payload: { dataLossOccurred: false },
            status: 'incomplete',
            reason: 'premature-completion',
        },
    ])('refuses a partial trace after $event', async ({ event, payload, status, reason }) => {
        const trace = mockBrowserReceiverTrace(true);
        const report = vi.fn();
        await observeGrandBouleReceiverIntegrity(
            trace.page,
            async () => {
                trace.session.emit(event, payload);
            },
            report
        );

        expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status, reason }));
        expect(trace.detach).toHaveBeenCalledExactlyOnceWith();
    });

    it('preserves the action failure and detaches when the trace command is unsupported', async () => {
        const trace = mockBrowserReceiverTrace();
        const actionFailure = new Error('first action failure');
        trace.send.mockRejectedValueOnce(new Error('Tracing.start is unsupported'));
        const report = vi.fn();
        const observe = vi.fn().mockRejectedValue(actionFailure);

        await expect(observeGrandBouleReceiverIntegrity(trace.page, observe, report)).rejects.toBe(actionFailure);

        expect(trace.send).toHaveBeenCalledOnce();
        expect(trace.detach.mock.invocationCallOrder[0]).toBeLessThan(observe.mock.invocationCallOrder[0]!);
        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'unavailable',
                reason: 'start-failed',
                onData: 0,
                provideInput: 0,
                fifoFull: 0,
                underruns: 0,
                upstream: expect.objectContaining({ status: 'unavailable' }),
            })
        );
    });

    it('retains the first action error when Chromium never flushes the trace', async () => {
        vi.useFakeTimers();
        const trace = mockBrowserReceiverTrace();
        const actionFailure = new Error('first action failure');
        const ended = Promise.withResolvers<void>();
        trace.send.mockImplementation(async (method) => {
            if (method === 'Tracing.end') {
                ended.resolve();
            }
        });
        const report = vi.fn();
        const outcome = observeGrandBouleReceiverIntegrity(
            trace.page,
            vi.fn().mockRejectedValue(actionFailure),
            report
        ).catch((error: unknown) => error);

        await ended.promise;
        await vi.advanceTimersByTimeAsync(4000);
        expect(await outcome).toBe(actionFailure);
        expect(trace.detach).toHaveBeenCalledExactlyOnceWith();
        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'incomplete',
                reason: 'flush-timeout',
                onData: 0,
                provideInput: 0,
                fifoFull: 0,
                underruns: 0,
                upstream: expect.objectContaining({ status: 'incomplete' }),
            })
        );
    });

    it('ends the trace once at its duration limit and refuses the partial trace', async () => {
        vi.useFakeTimers();
        const trace = mockBrowserReceiverTrace(true);
        const observed = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        const report = vi.fn();
        const outcome = observeGrandBouleReceiverIntegrity(
            trace.page,
            async () => {
                started.resolve();
                await observed.promise;
            },
            report
        );

        await started.promise;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(trace.send).toHaveBeenCalledTimes(2);
        expect(trace.send).toHaveBeenLastCalledWith('Tracing.end');
        expect(trace.detach).toHaveBeenCalledExactlyOnceWith();
        observed.resolve();
        await outcome;

        expect(trace.send).toHaveBeenCalledTimes(2);
        expect(trace.detach).toHaveBeenCalledExactlyOnceWith();
        expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'incomplete',
                reason: 'duration-expired',
                onData: 1,
                provideInput: 1,
                fifoFull: 0,
                underruns: 0,
                upstream: expect.objectContaining({ status: 'incomplete', captureCallbacks: 1 }),
            })
        );
    });
});

describe('packaged audition capture admission', () => {
    const device = 'BlackHole 2ch';

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.resetAllMocks();
    });

    const comparisonContextArguments = [{ latencyHint: 0.04, sinkId: { type: 'none' } }];

    it.each([
        {
            name: 'general',
            route: 'general',
            contextArguments: [],
            reportedSink: {},
            failure: 'capture-worklet-failed',
        },
        {
            name: 'audition',
            route: 'audition',
            contextArguments: [{ latencyHint: 0.04 }],
            reportedSink: {},
            failure: 'capture-worklet-failed',
        },
        {
            name: 'comparison',
            route: 'comparison',
            contextArguments: comparisonContextArguments,
            reportedSink: { sinkId: { type: 'none' } },
            failure: 'capture-worklet-failed',
        },
        {
            name: 'comparison without sink reporting',
            route: 'comparison',
            contextArguments: comparisonContextArguments,
            reportedSink: {},
            failure: 'capture-context-creation-failed',
        },
        {
            name: 'comparison reporting the default output',
            route: 'comparison',
            contextArguments: comparisonContextArguments,
            reportedSink: { sinkId: '' },
            failure: 'capture-context-creation-failed',
        },
    ] as const)(
        'constructs the $name receiver through the page evaluation',
        async ({ route, contextArguments, reportedSink, failure }) => {
            vi.stubEnv('RUNNER_ENVIRONMENT', undefined);
            execFileSync.mockReturnValue(`${device}\n`);
            const stop = vi.fn();
            const contextOpened = vi.fn();
            const contextClosed = vi.fn();
            const addModule = vi.fn().mockRejectedValue(new Error('controlled worklet initialization failure'));
            const track = { label: device, stop, getSettings: () => ({ deviceId: 'virtual-id' }) };
            const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] });
            vi.stubGlobal('navigator', {
                mediaDevices: {
                    enumerateDevices: vi
                        .fn()
                        .mockResolvedValue([{ kind: 'audioinput', deviceId: 'virtual-id', label: device }]),
                    getUserMedia,
                },
            });
            vi.stubGlobal(
                'AudioContext',
                class {
                    audioWorklet = { addModule };
                    close = contextClosed;
                    constructor(...options: [AudioContextOptions?]) {
                        contextOpened(...options);
                        Object.assign(this, reportedSink);
                    }
                }
            );
            const page = {
                setDefaultTimeout: vi.fn(),
                getByRole: vi.fn(),
                evaluateHandle: vi.fn(
                    async (evaluate: typeof openBlackHoleMedia, options: Parameters<typeof openBlackHoleMedia>[0]) => {
                        const opened = await evaluate(options).catch((error: unknown) => {
                            throw new Error(`page.evaluateHandle: ${String(error)}`, { cause: error });
                        });
                        return {
                            evaluate: (read: (media: typeof opened, source?: string) => unknown, source?: string) =>
                                read(opened, source),
                            dispose: vi.fn(),
                        };
                    }
                ),
            };
            const app = { page };
            appBoundary.launchEditorSession.mockResolvedValue(app);
            const observations = freshAuditionObservations();
            const drivers = {
                general: async () =>
                    captureBlackHole(page as unknown as Pick<Page, 'evaluateHandle'>).catch(captureAdmissionFailure),
                audition: async () => {
                    await driveDesktopGrandBouleAudition('packaged-binary', observations);
                    return observations.unavailable;
                },
                comparison: async () => {
                    await driveDesktopGrandBouleAudition('packaged-binary', observations, 512 / 48000);
                    return observations.unavailable;
                },
            };

            expect(await drivers[route]()).toBe(failure);
            expect(contextOpened).toHaveBeenCalledExactlyOnceWith(...contextArguments);
            const expectedAudio = {
                deviceId: { exact: 'virtual-id' },
                echoCancellation: { exact: false },
                noiseSuppression: { exact: false },
                autoGainControl: { exact: false },
            };
            const audio =
                route === 'comparison' ? { ...expectedAudio, latency: { ideal: 512 / 48000 } } : expectedAudio;
            expect(getUserMedia.mock.calls).toStrictEqual([[{ audio, video: false }]]);
            const workletCalls = [[expect.stringContaining('blob:')]];
            expect(addModule.mock.calls).toEqual(failure === 'capture-worklet-failed' ? workletCalls : []);
            expect(stop).toHaveBeenCalledExactlyOnceWith();
            expect(contextClosed).toHaveBeenCalledExactlyOnceWith();
        }
    );

    it.each([
        { kind: 'unexpected', error: new Error('unexpected decoder failure'), unavailable: null },
        {
            kind: 'typed',
            error: new Error('jsHandle.evaluate: Error: capture-window-stale\n    at private renderer'),
            unavailable: 'capture-window-stale',
        },
    ])('classifies an admitted $kind read failure', async ({ error: readError, unavailable }) => {
        vi.stubEnv('RUNNER_ENVIRONMENT', undefined);
        execFileSync.mockReturnValue(`${device}\n`);
        const sample = vi.fn().mockRejectedValue(readError);
        const close = vi.fn();
        const capture = { input: device, sample, close };
        const runner = {
            evaluate: async <T, Args extends unknown[]>(
                read: (source: typeof capture, ...args: Args) => T,
                ...args: Args
            ) => await read(capture, ...args),
            dispose: vi.fn(),
        };
        const app = {
            page: {
                setDefaultTimeout: vi.fn(),
                getByRole: vi.fn(),
                evaluateHandle: vi.fn().mockResolvedValue({
                    evaluate: vi.fn(),
                    evaluateHandle: vi.fn().mockResolvedValue(runner),
                    dispose: vi.fn(),
                }),
            },
        };
        appBoundary.launchEditorSession.mockResolvedValue(app);
        const observations = freshAuditionObservations();
        const drive = driveDesktopGrandBouleAudition('packaged-binary', observations);

        await expect(drive).rejects.toHaveProperty('message', unavailable ?? readError.message);
        expect(await drive.catch((error: unknown) => error === readError)).toBe(unavailable === null);
        expect(await drive.catch((error: unknown) => error instanceof CaptureReadError)).toBe(unavailable !== null);
        expect(sample).toHaveBeenCalledExactlyOnceWith(0, 32768);
        expect(close).toHaveBeenCalledExactlyOnceWith();
        expect(runner.dispose).toHaveBeenCalledExactlyOnceWith();
        expect(appBoundary.quitEditorSession).toHaveBeenCalledExactlyOnceWith(app);
        expect(observations).toMatchObject({
            input: device,
            output: device,
            unavailable,
            quiet: null,
            operationFailure: null,
            trials: [],
            appQuit: true,
        });
        expect(JSON.stringify(observations)).not.toContain(readError.message);
    });

    function mockAuditionApp() {
        execFileSync.mockReturnValue(`${device}\n`);
        const close = vi.fn();
        const sample = vi.fn(async (firstFrame: number, frames: number) => ({
            firstFrame,
            endFrame: firstFrame + frames,
            sampleRate: 48000,
            values: Array<number>(frames).fill(0),
        }));
        const capture = { input: device, close, sample, frame: () => 1024 };
        const runner = {
            evaluate: async <T, Args extends unknown[]>(
                read: (source: typeof capture, ...args: Args) => T,
                ...args: Args
            ) => await read(capture, ...args),
            evaluateHandle: async <Arg>(read: (source: typeof capture, arg: Arg) => unknown, arg: Arg) => ({
                jsonValue: vi.fn().mockResolvedValue(await read(capture, arg)),
                dispose: vi.fn(),
            }),
            dispose: vi.fn(),
        };
        const rows = vi
            .fn()
            .mockResolvedValueOnce(['audition-track'])
            .mockResolvedValue(['audition-track', 'reference']);
        const setFiles = vi.fn();
        const stop = vi.fn();
        const play = vi.fn();
        const pause = vi.fn();
        const readout = vi.fn<() => Promise<string>>().mockResolvedValue('Bars 1.1.0');
        async function playheadElement() {
            return {
                textContent: await readout(),
                ownerDocument: {
                    defaultView: { performance },
                    timeline: { currentTime: performance.now() },
                },
            };
        }
        const playhead = {
            textContent: readout,
            evaluate: async (sample: (element: Awaited<ReturnType<typeof playheadElement>>) => unknown) =>
                sample(await playheadElement()),
        };
        const readNative = vi.fn();
        const mouse = { move: vi.fn(), down: vi.fn(), up: vi.fn() };
        const keyboard = { press: vi.fn() };
        const gesture = {
            pressFrame: (): number | null => (mouse.down.mock.calls.length === 1 ? 32768 : null),
            actionFrame: () => 70144,
            cleanup: vi.fn(),
        };
        const piano = {
            boundingBox: vi.fn().mockResolvedValue({ x: 0, y: 0, width: 800, height: 480 }),
            waitFor: vi.fn(),
            evaluate: vi.fn().mockResolvedValue(true),
            evaluateHandle: vi.fn().mockResolvedValue({
                evaluate: async (read: (witness: typeof gesture) => unknown) => await read(gesture),
                dispose: vi.fn(),
            }),
        };
        const closeEditor = { focus: vi.fn(), evaluate: vi.fn().mockResolvedValue(true), press: vi.fn() };
        const locator = {
            getByRole: (_role: string, query?: { name: unknown }) => {
                if (query?.name === 'Stop') {
                    return { click: stop };
                }
                if (query?.name === 'Play') {
                    return { click: play };
                }
                if (query?.name === 'Pause') {
                    return { waitFor: pause };
                }
                if (query?.name === 'Close Grand Boule') {
                    return closeEditor;
                }
                return locator;
            },
            getByLabel: (name: string) => (name === 'Grand Boule interactive piano' ? piano : locator),
            getByTestId: (name: string) => (name === 'transport-playhead' ? playhead : locator),
            getByText: () => locator,
            locator: () => locator,
            filter: () => locator,
            and: () => locator,
            page: () => locator,
            click: vi.fn(),
            waitFor: vi.fn(),
            press: vi.fn(),
            nth: () => locator,
            evaluateAll: rows,
            getAttribute: (name: string) => {
                if (name === 'data-testid') {
                    return 'device-card-audition';
                }
                if (name === 'data-track-id') {
                    return 'audition-track';
                }
                if (name === 'title') {
                    return 'Engine: native running';
                }
                return 'false';
            },
        };
        const transportTrace = mockBrowserReceiverTrace(true);
        transportTrace.rendererMark.mockImplementation(
            async () => transportTrace.rendererMs + transportTrace.rendererMark.mock.calls.length - 1
        );
        const pageEvents = new EventEmitter();
        const app = {
            page: {
                ...locator,
                context: transportTrace.context,
                on: pageEvents.on.bind(pageEvents),
                off: pageEvents.off.bind(pageEvents),
                mouse,
                keyboard,
                setDefaultTimeout: vi.fn(),
                waitForEvent: vi.fn().mockResolvedValue({ setFiles }),
                evaluate: async (evaluate: () => Promise<unknown>, markerName?: string) =>
                    markerName ? await transportTrace.rendererMark(() => 0, markerName) : await evaluate(),
                evaluateHandle: vi.fn().mockResolvedValue({
                    evaluate: vi.fn(),
                    evaluateHandle: vi.fn().mockResolvedValue(runner),
                    dispose: vi.fn(),
                }),
            },
        };
        vi.stubGlobal('window', { sourdaw: { invoke: readNative } });
        appBoundary.launchEditorSession.mockResolvedValue(app);
        return { app, stop, play, pause, readout, readNative, setFiles, close, sample, piano, gesture, transportTrace };
    }

    it('traces all three exact audition arms after fixture import and before capture teardown', async () => {
        const { stop, play, readout, readNative, sample, setFiles, close, gesture, transportTrace } = mockAuditionApp();
        readNative
            .mockResolvedValueOnce(nativePosition)
            .mockRejectedValueOnce(new Error('private optional probe failure'))
            .mockResolvedValueOnce(nativePosition);
        let playing = false;
        let beat = 1;
        const pressFrame = () => 32768 + (play.mock.calls.length - 1) * 262144;
        play.mockImplementation(async () => {
            playing = true;
            beat = 1;
        });
        stop.mockImplementation(async () => {
            playing = false;
        });
        readout.mockImplementation(async () => {
            if (!playing) {
                return 'Bars 1.1.0';
            }
            beat++;
            return `Bars 1.${beat}.0`;
        });
        gesture.pressFrame = pressFrame;
        gesture.actionFrame = () => pressFrame() + 36864 + 512;
        sample.mockImplementation(async (start, count) => {
            if (start === 0 && !playing) {
                return { firstFrame: 0, endFrame: count, sampleRate: 48000, values: Array<number>(count).fill(0) };
            }
            if (start === 0) {
                return auditionPcm(pressFrame() - 32768, count, 0);
            }
            const preview = count === 32768 || play.mock.calls.length === 1;
            const pcm = auditionPcm(start - (pressFrame() - 32768), count, preview ? count : 0);
            return { ...pcm, firstFrame: start, endFrame: start + count };
        });
        const observations = freshAuditionObservations();

        await driveDesktopGrandBouleAudition('packaged-binary', observations);

        expect(observations.trials.map((trial) => trial.kind)).toEqual(['held', 'release', 'close']);
        expect(auditionFailure(observations)).toBeNull();
        expect(observations.nativeTiming).toMatchObject([
            {
                kind: 'held',
                status: 'stopped',
                samples: [{ before: { frame: 1024 }, transport: { batchesApplied: 12 } }],
            },
            { kind: 'release', status: 'failed', samples: [] },
            {
                kind: 'close',
                status: 'stopped',
                samples: [{ before: { frame: 1024 }, transport: { batchesApplied: 12 } }],
            },
        ]);
        expect(JSON.stringify(observations.nativeTiming)).not.toContain('private');
        expect(sample.mock.calls.filter(([, count]) => count === 98304)).toEqual([
            [69632, 98304],
            [331776, 98304],
            [593920, 98304],
        ]);
        expect(transportTrace.newBrowserCDPSession).toHaveBeenCalledTimes(3);
        expect(transportTrace.newCDPSession).not.toHaveBeenCalled();
        expect(transportTrace.send.mock.calls.map(([method]) => method)).toEqual([
            'Tracing.start',
            'Tracing.end',
            'Tracing.start',
            'Tracing.end',
            'Tracing.start',
            'Tracing.end',
        ]);
        const markerNames = transportTrace.rendererMark.mock.calls.map(([, name]) => name);
        expect(new Set(markerNames).size).toBe(3);
        expect(observations.receiverIntegrity.map(({ kind, status }) => ({ kind, status }))).toEqual([
            { kind: 'held', status: 'complete' },
            { kind: 'release', status: 'complete' },
            { kind: 'close', status: 'complete' },
        ]);
        const longReads = sample.mock.invocationCallOrder.filter((_, index) => sample.mock.calls[index]![1] === 98304);
        const traceOrders = transportTrace.send.mock.invocationCallOrder;
        expect(setFiles.mock.invocationCallOrder[0]).toBeLessThan(traceOrders[0]!);
        for (const [index, readOrder] of longReads.entries()) {
            const start = traceOrders[index * 2]!;
            const end = traceOrders[index * 2 + 1]!;
            expect(stop.mock.invocationCallOrder[index]).toBeLessThan(start);
            expect(start).toBeLessThan(play.mock.invocationCallOrder[index]!);
            expect(play.mock.invocationCallOrder[index]).toBeLessThan(readOrder);
            expect(readOrder).toBeLessThan(gesture.cleanup.mock.invocationCallOrder[index]!);
            expect(gesture.cleanup.mock.invocationCallOrder[index]).toBeLessThan(end);
            expect(end).toBeLessThan(transportTrace.detach.mock.invocationCallOrder[index]!);
            expect(transportTrace.detach.mock.invocationCallOrder[index]).toBeLessThan(
                stop.mock.invocationCallOrder[index + 1]!
            );
        }
        expect(stop.mock.invocationCallOrder.at(-1)).toBeLessThan(close.mock.invocationCallOrder[0]!);
    });

    it('retains a first-trial Stop timeout even when capture cleanup also fails', async () => {
        const { app, stop, play, setFiles, close } = mockAuditionApp();
        const timeout = new errors.TimeoutError('private Playwright locator detail');
        const cleanup = new Error('private capture cleanup detail');
        stop.mockRejectedValue(timeout);
        close.mockRejectedValue(cleanup);
        const observations = freshAuditionObservations();

        await expect(driveDesktopGrandBouleAudition('packaged-binary', observations)).rejects.toBe(cleanup);

        expect(setFiles).toHaveBeenCalledExactlyOnceWith({
            name: 'grand-boule-reference-a3.wav',
            mimeType: 'audio/wav',
            buffer: expect.any(Buffer),
        });
        expect(observations.referenceTrackId).toBe('reference');
        expect(stop).toHaveBeenCalledExactlyOnceWith();
        expect(play).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledExactlyOnceWith();
        expect(appBoundary.quitEditorSession).toHaveBeenCalledExactlyOnceWith(app);
        expect(observations).toMatchObject({
            unavailable: null,
            appQuit: true,
            trials: [],
            operationFailure: { operation: 'stop', trial: 'held', error: 'playwright-timeout', signal: null },
        });
        expect(JSON.stringify(observations)).not.toContain('private');
    });

    it.each([
        {
            acknowledge: false,
            playing: false,
            laterFrame: 0,
            operation: 'acknowledge-play',
            clock: 'transport-stopped',
        },
        { acknowledge: true, playing: false, laterFrame: 0, operation: 'advance-playhead', clock: 'transport-stopped' },
        { acknowledge: true, playing: true, laterFrame: 512, operation: 'advance-playhead', clock: 'advancing' },
        {
            acknowledge: true,
            playing: true,
            laterFrame: 512,
            operation: 'advance-playhead',
            clock: 'advancing',
            malformed: true,
        },
    ])(
        'retains $operation with native clock $clock and malformed readout $malformed',
        async ({ acknowledge, playing, laterFrame, operation, clock, malformed }) => {
            vi.useFakeTimers();
            const { stop, play, pause, readout, readNative } = mockAuditionApp();
            if (!acknowledge) {
                pause.mockRejectedValue(new errors.TimeoutError('private missing Pause control'));
            }
            if (malformed) {
                let tick = 0;
                readout.mockResolvedValueOnce('Bars 1.1.0').mockImplementation(async () => `Time 0.00.${++tick}`);
            }
            readNative.mockResolvedValueOnce(null);
            readNative.mockResolvedValueOnce({ running: true, playing, playheadFrame: 0 });
            readNative.mockResolvedValueOnce({ running: true, playing, playheadFrame: 0 });
            readNative.mockResolvedValueOnce({ running: true, playing, playheadFrame: laterFrame });
            const observations = freshAuditionObservations();
            const result = driveDesktopGrandBouleAudition('packaged-binary', observations).catch(
                (error: unknown) => error
            );

            try {
                await vi.advanceTimersByTimeAsync(16_000);
                expect(await result).toMatchObject({
                    message: acknowledge ? 'rendered audition witness timed out' : 'private missing Pause control',
                });
            } finally {
                vi.useRealTimers();
            }

            expect(stop).toHaveBeenCalledExactlyOnceWith();
            expect(play).toHaveBeenCalledExactlyOnceWith();
            expect(pause).toHaveBeenCalledExactlyOnceWith({ state: 'visible' });
            expect(stop.mock.invocationCallOrder[0]).toBeLessThan(readout.mock.invocationCallOrder[0]!);
            expect(readout.mock.invocationCallOrder[0]).toBeLessThan(play.mock.invocationCallOrder[0]!);
            expect(play.mock.invocationCallOrder[0]).toBeLessThan(pause.mock.invocationCallOrder[0]!);
            expect(readNative.mock.calls).toEqual(Array(playing ? 4 : 3).fill(['engine_transport_position', []]));
            expect(observations).toMatchObject({
                trials: [],
                operationFailure: { operation, trial: 'held', restartClock: clock },
                appQuit: true,
            });
            const wait = observations.operationFailure?.playheadWait;
            const expectedFirst = {
                rawText: malformed ? 'Time 0.00.1' : 'Bars 1.1.0',
                parsedBeat: malformed ? null : 0,
                textTruncated: false,
            };
            const expectedLast = { ...expectedFirst, rawText: malformed ? 'Time 0.00.301' : expectedFirst.rawText };
            const expectedChanges = malformed ? Array.from({ length: 8 }, (_, index) => `Time 0.00.${index + 2}`) : [];
            const expectedWait = expect.objectContaining({
                reads: 301,
                changeCount: malformed ? 300 : 0,
                first: expect.objectContaining(expectedFirst),
                last: expect.objectContaining(expectedLast),
            });
            expect(wait).toEqual(acknowledge ? expectedWait : undefined);
            expect(Object.hasOwn(observations.operationFailure ?? {}, 'playheadWait')).toBe(acknowledge);
            expect(wait?.changes.map(({ rawText }) => rawText)).toEqual(acknowledge ? expectedChanges : undefined);

            const first = wait?.first;
            const last = wait?.last;
            const timing = first &&
                last && {
                    observerProgress: first.sentNodeMs < last.sentNodeMs,
                    observerBracket: last.sentNodeMs <= last.receivedNodeMs,
                    rendererProgress: (first.rendererMs ?? Number.NaN) < (last.rendererMs ?? Number.NaN),
                    timelineProgress:
                        (first.documentTimelineMs ?? Number.NaN) < (last.documentTimelineMs ?? Number.NaN),
                };
            const expectedTiming = {
                observerProgress: true,
                observerBracket: true,
                rendererProgress: true,
                timelineProgress: true,
            };
            expect(timing).toEqual(acknowledge ? expectedTiming : undefined);
            expect(JSON.stringify(observations)).not.toContain('private');
        }
    );

    it('attributes a second-roll playhead stall to release after completing the held arm', async () => {
        vi.useFakeTimers();
        const { app, stop, play, pause, readout, readNative, sample, piano, gesture, setFiles, close, transportTrace } =
            mockAuditionApp();
        const quiet = await sample(0, 32768);
        sample
            .mockClear()
            .mockResolvedValueOnce(quiet)
            .mockResolvedValueOnce(quiet)
            .mockResolvedValueOnce(auditionPcm(0, 32768, 0))
            .mockImplementationOnce(async (start, count) => auditionPcm(start, count))
            .mockImplementationOnce(async (start, count) => auditionPcm(start, count));
        readout
            .mockResolvedValueOnce('Bars 1.1.0')
            .mockResolvedValueOnce('Bars 1.1.240')
            .mockResolvedValueOnce('Bars 1.2.0')
            .mockResolvedValueOnce('Bars 2.1.0');
        readNative
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ running: true, playing: true, playheadFrame: 0 })
            .mockResolvedValueOnce({ running: true, playing: true, playheadFrame: 512 });
        const observations = freshAuditionObservations();
        const result = driveDesktopGrandBouleAudition('packaged-binary', observations).catch((error: unknown) => error);
        try {
            await vi.advanceTimersByTimeAsync(16_000);
            expect(await result).toMatchObject({ message: 'rendered audition witness timed out' });
        } finally {
            vi.useRealTimers();
        }

        expect(sample.mock.calls).toEqual([
            [0, 32768],
            [0, 32768],
            [0, 32768],
            [36864, 32768],
            [69632, 98304],
            [0, 32768],
        ]);
        expect(stop).toHaveBeenCalledTimes(2);
        expect(play).toHaveBeenCalledTimes(2);
        expect(pause).toHaveBeenCalledTimes(2);
        expect(readNative.mock.calls).toEqual(Array(4).fill(['engine_transport_position', []]));
        expect(piano.evaluateHandle.mock.calls).toEqual([
            [expect.any(Function), expect.objectContaining({ kind: 'held' })],
        ]);
        expect(app.page.mouse.down).toHaveBeenCalledExactlyOnceWith();
        expect(app.page.mouse.up).toHaveBeenCalledExactlyOnceWith();
        expect(gesture.cleanup).toHaveBeenCalledExactlyOnceWith();
        expect(app.page.keyboard.press).not.toHaveBeenCalled();
        expect(transportTrace.newBrowserCDPSession).toHaveBeenCalledTimes(2);
        expect(transportTrace.send).toHaveBeenCalledTimes(4);
        expect(transportTrace.send).toHaveBeenLastCalledWith('Tracing.end');
        const [traceStarted, , , traceEnded] = transportTrace.send.mock.invocationCallOrder;
        expect(setFiles.mock.invocationCallOrder[0]).toBeLessThan(traceStarted!);
        expect(stop.mock.invocationCallOrder[0]).toBeLessThan(traceStarted!);
        expect(readNative.mock.invocationCallOrder.at(-1)).toBeLessThan(traceEnded!);
        expect(traceEnded).toBeLessThan(close.mock.invocationCallOrder[0]!);
        expect(observations.receiverIntegrity).toMatchObject([
            { kind: 'held', status: 'complete', onData: 1, provideInput: 1, fifoFull: 0, underruns: 0 },
            { kind: 'release', status: 'complete', onData: 1, provideInput: 1, fifoFull: 0, underruns: 0 },
        ]);
        expect(observations.trials).toEqual([
            expect.objectContaining({
                kind: 'held',
                pressFrame: 32768,
                actionFrame: 70144,
                nativeCarrier: true,
                advancing: true,
                early: expect.objectContaining({ preview: expect.closeTo(0.0084, 4) }),
                referencePhase: {
                    sampleRate: 48000,
                    windows: expect.arrayContaining([
                        expect.objectContaining({
                            firstFrame: 69632,
                            endFrame: 72032,
                            amplitude: expect.closeTo(0.02, 3),
                        }),
                        expect.objectContaining({ firstFrame: 165536, endFrame: 167936 }),
                    ]),
                },
            }),
        ]);
        expect(JSON.stringify(observations.trials)).not.toContain('"values"');
        expect(observations.operationFailure).toMatchObject({
            operation: 'advance-playhead',
            trial: 'release',
            error: 'assertion',
            signal: null,
            restartClock: 'advancing',
            playheadWait: { reads: 301, changeCount: 0, first: { rawText: 'Bars 1.1.0', parsedBeat: 0 } },
        });
        expect(observations.appQuit).toBe(true);
    });

    it.each([
        ['local host', undefined, device, false],
        ['self-hosted runner', 'self-hosted', device, false],
        ['hosted runner with a competing input', 'github-hosted', `${device}\nBuilt-in Microphone`, false],
        ['hosted runner with only BlackHole', 'github-hosted', device, true],
    ] as const)(
        'routes concealed capture through host admission on a %s',
        async (_host, environment, inputs, allowed) => {
            vi.stubEnv('RUNNER_ENVIRONMENT', environment);
            execFileSync.mockImplementation((command: string, args: string[]) => {
                expect(command).toBe('SwitchAudioSource');
                switch (args.join(' ')) {
                    case '-c -t output':
                    case '-c -t input':
                        return `${device}\n`;
                    case '-a -t input':
                        return `${inputs}\n`;
                    default:
                        throw new Error('unexpected audio command');
                }
            });
            const getUserMedia = vi
                .fn()
                .mockRejectedValue(new DOMException('controlled capture boundary', 'NotReadableError'));
            vi.stubGlobal('navigator', {
                mediaDevices: {
                    enumerateDevices: vi
                        .fn()
                        .mockResolvedValue([{ kind: 'audioinput', deviceId: '', label: '', groupId: '' }]),
                    getUserMedia,
                },
            });
            const page = {
                setDefaultTimeout: vi.fn(),
                getByRole: vi.fn(),
                evaluateHandle: vi.fn(
                    async (evaluate: typeof openBlackHoleMedia, options: Parameters<typeof openBlackHoleMedia>[0]) => {
                        try {
                            return await evaluate(options);
                        } catch (error) {
                            throw new Error(`page.evaluateHandle: ${String(error)}`, { cause: error });
                        }
                    }
                ),
            };
            const app = { page };
            appBoundary.launchEditorSession.mockResolvedValue(app);
            const observations = freshAuditionObservations();

            await driveDesktopGrandBouleAudition('packaged-binary', observations);

            const rawDefault: MediaStreamConstraints = {
                audio: {
                    deviceId: { exact: 'default' },
                    echoCancellation: { exact: false },
                    noiseSuppression: { exact: false },
                    autoGainControl: { exact: false },
                },
                video: false,
            };
            expect(getUserMedia.mock.calls).toEqual(allowed ? [[rawDefault]] : []);
            expect(observations.unavailable).toBe(
                allowed ? 'capture-input-NotReadableError' : 'capture-named-input-unavailable'
            );
            expect(page.evaluateHandle).toHaveBeenCalledExactlyOnceWith(openBlackHoleMedia, {
                device,
                allowHiddenDefault: allowed,
                grandBouleAudition: true,
            });
            expect(appBoundary.quitEditorSession).toHaveBeenCalledExactlyOnceWith(app);
            expect(observations.appQuit).toBe(true);
        }
    );
});

describe('BlackHole renderer capture admission', () => {
    const name = 'BlackHole 2ch';
    const virtualLabel = 'BlackHole 2ch (Virtual)';

    function input(deviceId: string, label: string, groupId: string) {
        return { kind: 'audioinput', deviceId, label, groupId };
    }

    function renderer({
        before = [input('', '', '')],
        after = [
            input('default', 'Standard – BlackHole 2ch', 'virtual'),
            input('virtual-id', name, 'virtual'),
        ] as readonly ReturnType<typeof input>[],
        label = 'Standard – BlackHole 2ch',
        deviceId = 'default',
        groupId = 'virtual',
        echoCancellation = false,
    } = {}) {
        const stop = vi.fn();
        const track = {
            label,
            stop,
            getSettings: () => ({ deviceId, groupId, echoCancellation }),
        };
        const getUserMedia = vi.fn((_constraints: MediaStreamConstraints) =>
            Promise.resolve({ getTracks: () => [track], getAudioTracks: () => [track] })
        );
        const enumerateDevices = vi.fn().mockResolvedValueOnce(before).mockResolvedValue(after);
        vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices, getUserMedia } });
        vi.stubGlobal('AudioContext', class {});
        return { getUserMedia, enumerateDevices, stop, track };
    }

    afterEach(() => vi.unstubAllGlobals());

    it('refuses concealed input without explicit host isolation before any media request', async () => {
        const route = renderer();

        await expect(openBlackHoleMedia({ device: name })).rejects.toThrow('capture-named-input-unavailable');
        expect(route.getUserMedia).not.toHaveBeenCalled();
    });

    function host(current = name, available = name) {
        return vi.fn((args: string[]) => {
            if (args.join(' ') === '-a -t input') {
                return available;
            }
            if (args.join(' ') === '-c -t input') {
                return current;
            }
            throw new Error('unexpected audio command');
        });
    }

    it.each([
        ['local host', '', name, [['-c', '-t', 'input']]],
        ['self-hosted runner', 'self-hosted', name, [['-c', '-t', 'input']]],
        [
            'hosted runner with a competing input',
            'github-hosted',
            `${name}\nBuilt-in Microphone`,
            [
                ['-a', '-t', 'input'],
                ['-c', '-t', 'input'],
            ],
        ],
        [
            'hosted runner with duplicate virtual inputs',
            'github-hosted',
            `${name}\n${name}`,
            [
                ['-a', '-t', 'input'],
                ['-c', '-t', 'input'],
            ],
        ],
    ] as const)(
        'refuses hidden capture on a %s before any media request',
        async (_host, environment, available, calls) => {
            const route = renderer();
            const run = host(name, available);
            const allowHiddenDefault = blackHoleCaptureAllowsHiddenDefault(run, environment);

            await expect(openBlackHoleMedia({ device: name, allowHiddenDefault })).rejects.toThrow(
                'capture-named-input-unavailable'
            );
            expect(run.mock.calls).toEqual(calls.map((args) => [args]));
            expect(route.getUserMedia).not.toHaveBeenCalled();
        }
    );

    it('checks the current input after the hosted inventory and refuses a drifted default', () => {
        const run = host('Built-in Microphone');

        expect(() => blackHoleCaptureAllowsHiddenDefault(run, 'github-hosted')).toThrow();
        expect(run.mock.calls).toEqual([[['-a', '-t', 'input']], [['-c', '-t', 'input']]]);
    });

    it.each([name, virtualLabel])('binds the hosted singleton default to the revealed %s group', async (label) => {
        const alias = `Standard – ${label}`;
        const route = renderer({
            after: [input('default', alias, 'virtual'), input('virtual-id', label, 'virtual')],
            label: alias,
        });
        const run = host();
        const allowHiddenDefault = blackHoleCaptureAllowsHiddenDefault(run, 'github-hosted');

        await expect(openBlackHoleMedia({ device: name, allowHiddenDefault })).resolves.toMatchObject({
            input: name,
            track: route.track,
        });
        expect(run.mock.calls).toEqual([[['-a', '-t', 'input']], [['-c', '-t', 'input']]]);
        expect(route.getUserMedia).toHaveBeenCalledExactlyOnceWith({
            audio: {
                deviceId: { exact: 'default' },
                echoCancellation: { exact: false },
                noiseSuppression: { exact: false },
                autoGainControl: { exact: false },
            },
            video: false,
        });
        expect(route.enumerateDevices).toHaveBeenCalledTimes(2);
        expect(route.stop).not.toHaveBeenCalled();
    });

    it.each([name, virtualLabel])(
        'pins the concrete %s identifier despite a different OS default label',
        async (label) => {
            const route = renderer({
                before: [
                    input('default', 'Default - Built-in Microphone', 'physical'),
                    input('virtual-id', label, 'virtual'),
                ],
                label,
                deviceId: 'virtual-id',
            });
            await expect(openBlackHoleMedia({ device: name })).resolves.toMatchObject({
                input: name,
                track: route.track,
            });
            expect(route.getUserMedia).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ audio: expect.objectContaining({ deviceId: { exact: 'virtual-id' } }) })
            );
            expect(route.enumerateDevices).toHaveBeenCalledTimes(1);
        }
    );

    it.each([
        ['visible unrelated input', [input('built-in', 'Built-in Microphone', 'physical')]],
        ['a lookalike label', [input('lookalike', 'Other BlackHole 2ch (Virtual)', 'other')]],
        ['an extended suffix', [input('lookalike', 'BlackHole 2ch (Virtual) Extra', 'other')]],
        ['two same-named inputs', [input('left', name, 'one'), input('right', name, 'two')]],
        ['bare and decorated inputs', [input('left', name, 'one'), input('right', virtualLabel, 'two')]],
    ] as const)('rejects %s before any media request', async (_case, before) => {
        const route = renderer({ before: [...before] });
        await expect(openBlackHoleMedia({ device: name })).rejects.toThrow('capture-named-input-unavailable');
        expect(route.getUserMedia).not.toHaveBeenCalled();
    });

    it.each([
        ['a wrong device id', { label: virtualLabel, deviceId: 'other-id' }],
        ['a lookalike track label', { label: 'BlackHole 2ch (Virtual) Extra', deviceId: 'virtual-id' }],
    ] as const)('stops the concrete stream with %s', async (_case, options) => {
        const route = renderer({ ...options, before: [input('virtual-id', virtualLabel, 'virtual')] });
        await expect(openBlackHoleMedia({ device: name })).rejects.toThrow('capture-returned-input-mismatch');
        expect(route.stop).toHaveBeenCalledOnce();
    });

    it.each([
        ['a changed route', { deviceId: 'built-in' }],
        ['a returned track with the wrong group', { groupId: 'physical' }],
        ['a returned track with the wrong label', { label: 'Built-in Microphone' }],
        [
            'an alias now bound to another group',
            {
                after: [input('default', 'Standard – BlackHole 2ch', 'physical'), input('virtual-id', name, 'virtual')],
            },
        ],
        [
            'more than one revealed concrete input',
            {
                after: [
                    input('default', 'Standard – BlackHole 2ch', 'virtual'),
                    input('virtual-id', name, 'virtual'),
                    input('other-id', virtualLabel, 'other'),
                ],
            },
        ],
        ['a missing concrete input', { after: [input('default', 'Standard – BlackHole 2ch', 'virtual')] }],
    ] as const)('stops capture when there is %s', async (_case, options) => {
        const route = renderer(options);
        await expect(openBlackHoleMedia({ device: name, allowHiddenDefault: true })).rejects.toThrow(
            'capture-returned-input-mismatch'
        );
        expect(route.stop).toHaveBeenCalledOnce();
    });

    it('stops a processed stream and does not admit it as raw output evidence', async () => {
        const route = renderer({ echoCancellation: true });
        await expect(openBlackHoleMedia({ device: name, allowHiddenDefault: true })).rejects.toThrow(
            'capture-raw-input-unavailable'
        );
        expect(route.stop).toHaveBeenCalledOnce();
    });

    it.each([
        ['NotReadableError: Could not start audio source', 'capture-input-NotReadableError'],
        ['OverconstrainedError: audio constraint failed', 'capture-input-OverconstrainedError'],
        ['NotAllowedError: Permission denied', 'capture-input-NotAllowedError'],
        ['Error: capture-returned-input-mismatch', 'capture-returned-input-mismatch'],
        ['Error: permission denied while opening private renderer path', 'capture-input-failed'],
    ])('records a bounded reason for input failure %s', async (detail, code) => {
        const page = {
            evaluateHandle: vi
                .fn<Page['evaluateHandle']>()
                .mockRejectedValue(new Error(`page.evaluateHandle: ${detail}\n    at private renderer path`)),
        };
        const failure = await captureBlackHole(page, true).catch(captureAdmissionFailure);
        expect(page.evaluateHandle).toHaveBeenCalledExactlyOnceWith(openBlackHoleMedia, {
            device: name,
            allowHiddenDefault: true,
        });
        expect(failure).toBe(code);
    });
});
