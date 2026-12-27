/**
 * End-to-end loop-seam alignment across the real producer (`projectLiveAutomationWrites`),
 * store seam (`readLiveAutomationWrites`), and writer (`armNativeLiveAutomationWriter`)
 * at 44,100 Hz with fractional loop bounds and fractional compensation delay (#7610).
 *
 * Unlike `nativeLiveAutomationWriter.spec.ts` (which mocks `readLiveAutomationWrites`),
 * this spec exercises the real unmocked pipeline for both strip (`track-fader`) and
 * segment-bound (`device-parameter`) lanes so a horizon clamp in `compiledEventsToSegments`
 * or a fractional rounding mismatch between producer and writer cannot hide behind a double.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type Device, type Track, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { tempoMapStore, transportStore } from '#/modules/Transport/stores';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommandBatch,
    type AudioGraphParameterWrite,
    type AudioGraphWriteParameterCommand,
} from '../../../models/AudioGraphBackend';
import { offlineDeviceParameterLawState } from '../../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import {
    offlinePpqEndpointProjectorState,
    type OfflinePpqEndpointProjector,
} from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { armNativeLiveAutomationWriter } from '../armNativeLiveAutomationWriter';
import { disarmNativeLiveAutomationWriter } from '../disarmNativeLiveAutomationWriter';
import { nativeLiveAutomationWriter } from '../nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { pumpNativeLiveAutomationWriter } from '../pumpNativeLiveAutomationWriter';
import { readLiveAutomationWrites } from '../readLiveAutomationWrites';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('../stopNativeEnginePlayheadFeed', () => ({
    stopNativeEnginePlayheadFeed: vi.fn(),
}));
vi.mock('../../../repositories/engineTransport/getEngineTransportPosition', () => ({
    getEngineTransportPosition: vi.fn(),
}));

registerDeviceEnginePorts();

const SAMPLE_RATE = 44_100;
const SECONDS_PER_BEAT = 0.5;
const APPLIED: AudioGraphApplyResult = {
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
};

const projectPpqEndpoints: OfflinePpqEndpointProjector = ({ startPpq, endPpq, sampleRate }) => {
    const startSamples = Math.round(startPpq * SECONDS_PER_BEAT * sampleRate);
    const endSamples = Math.round(endPpq * SECONDS_PER_BEAT * sampleRate);
    return {
        startSamples,
        endSamples,
        durationSamples: endSamples - startSamples,
        startSeconds: startSamples / sampleRate,
        endSeconds: endSamples / sampleRate,
        durationSeconds: (endSamples - startSamples) / sampleRate,
    };
};

const HOSTED_DEVICE: Device = {
    id: 'plugin-1',
    name: 'Compressor',
    type: 'external-plugin',
    bypassed: false,
    parameterValues: {},
    externalInstanceId: 'instance-1',
};

const TRACK: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#ff0000',
    clips: [],
    devices: [HOSTED_DEVICE],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'hw_out',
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

type StoredAutomationLane = NonNullable<typeof automationStore.value>['lanes'][number];

function makeLane(
    overrides: Partial<StoredAutomationLane> & Pick<StoredAutomationLane, 'id' | 'parameterId' | 'points'>
): StoredAutomationLane {
    return {
        trackId: TRACK.id,
        parameterName: overrides.parameterId,
        enabled: true,
        visible: true,
        collapsed: false,
        objects: [],
        minValue: 0,
        maxValue: 1,
        ...overrides,
    };
}

function frameOf(seconds: number): number {
    return Math.round(seconds * SAMPLE_RATE);
}

function writeStartFrame(write: AudioGraphParameterWrite): number {
    return frameOf(write.shape === 'ramp-to' ? write.startTime : write.time);
}

describe('loop-seam automation alignment at 44.1 kHz (#7610)', () => {
    const applySpy = vi.fn<(batch: AudioGraphCommandBatch) => Promise<AudioGraphApplyResult>>();
    const backend: AudioGraphBackend = {
        backendId: 'seam-alignment-spec',
        apply: (batch) => applySpy(batch),
        dispose: () => undefined,
    };

    // Fractional loop bounds and fractional compensation delay at 44,100 Hz:
    //   loopStart: 44,100.35 -> startFrame = 44,100
    //   loopEnd:   132,300.40 -> endFrame = 132,300 (lengthFrames = 88,200)
    //   delay:     11,025.40 -> delayFrames = 11,025
    // Under the unaligned math, (loopEnd + delay) * 44,100 = 143,325.8 -> 143,326,
    // which overshoots the producer's loop-end stamp (143,325) so the loop-end value
    // survives and folds onto cutFrame - 1.
    const frame = 1 / SAMPLE_RATE;
    const loopStartSeconds = 1 + 0.35 * frame;
    const loopEndSeconds = 3 + 0.4 * frame;
    const compensationDelay = 0.25 + 0.4 * frame;
    const expectedStartFrame = 44_100;
    const expectedDelayFrames = 11_025;
    const expectedCutFrame = expectedStartFrame + expectedDelayFrames; // 55,125

    beforeEach(() => {
        disarmNativeLiveAutomationWriter();
        applySpy.mockReset();
        applySpy.mockResolvedValue(APPLIED);
        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = (_id, paramId) => paramId === '7';
        offlineDeviceParameterLawState.clampExternalPluginValue = ({ value }) => Math.max(0, Math.min(1, value));
        offlineDeviceParameterLawState.quantiseValue = ({ value }) => value;
        trackStore.set({ tracks: [TRACK], selectedTrackId: null });
        transportStore.set({
            isPlaying: true,
            tempo: 120,
            scheduleGrainMs: 10,
            isLooping: true,
            loopStart: 2,
            loopEnd: 6,
            currentBeat: 2,
        } as unknown as NonNullable<typeof transportStore.value>);
        tempoMapStore.set({ changes: [] });
        automationStore.set({ lanes: [] });
        nativeLiveAutomationWriter.epoch += 1;
        nativeLiveAutomationWriter.inFlightEpoch = null;
        nativeLiveAutomationWriter.pass = null;
        nativeLiveAutomationWriter.reportedExclusions = null;
        nativeLiveAutomationWriter.pendingRearm = null;
        nativeLiveGraphSession.backend = backend;
        nativeLiveGraphSession.rolling = true;
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeLiveGraphSession.carriedStripIds = new Set([TRACK.id]);
        nativeLiveGraphSession.nativeChainByStripId = new Map([[TRACK.id, [HOSTED_DEVICE.id]]]);
        nativeLiveGraphSession.loopEnabled = true;
        nativeLiveGraphSession.loopRegion = {
            enabled: true,
            startSeconds: loopStartSeconds,
            endSeconds: loopEndSeconds,
        };
        nativeLiveGraphSession.compensationDelaysByStripId = new Map([[TRACK.id, compensationDelay]]);
    });

    afterEach(() => {
        disarmNativeLiveAutomationWriter();
        offlinePpqEndpointProjectorState.project = null;
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = null;
        offlineDeviceParameterLawState.clampExternalPluginValue = null;
        offlineDeviceParameterLawState.quantiseValue = null;
        automationStore.set({ lanes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null });
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.carriedStripIds = new Set();
        nativeLiveGraphSession.nativeChainByStripId = new Map();
        nativeLiveGraphSession.compensationDelaysByStripId = new Map();
        nativeLiveGraphSession.loopRegion = null;
        nativeLiveGraphSession.loopEnabled = false;
    });

    it('drops the loop-end fader stamp and folds the pre-end value onto cutFrame - 1', async () => {
        // Beat 2 = 1.0s (frame 44,100 = loopStart)
        // Beat 6 - 2/44,100 = frame 132,299 (1 frame before loopEnd)
        // Beat 6 = 3.0s (frame 132,300 = loopEnd)
        const faderLane = makeLane({
            id: 'lane-gain',
            parameterId: 'gain',
            points: [
                { beat: 2, value: 0.4, curve: 'step', tension: 0 },
                { beat: 6 - 2 / SAMPLE_RATE, value: 0.2, curve: 'step', tension: 0 },
                { beat: 6, value: 0.05, curve: 'step', tension: 0 },
            ],
        });
        automationStore.set({ lanes: [faderLane] });

        armNativeLiveAutomationWriter({
            stripTracks: [TRACK],
            sampleRate: SAMPLE_RATE,
            programmeEndSeconds: 6,
            positionSeconds: 1,
            provenAfterBatch: 1,
        });
        await vi.waitFor(() => {
            expect(applySpy).toHaveBeenCalled();
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
        });

        const loopFaderWrites =
            nativeLiveAutomationWriter.pass?.loopTargets?.find((t) => t.target.kind === 'track-fader')?.writes ?? [];
        const rows = loopFaderWrites.map((write) => ({
            frame: writeStartFrame(write),
            value: write.shape === 'hold' ? null : write.value,
        }));

        expect(rows).toEqual([
            { frame: expectedCutFrame - 1, value: 0.2 },
            { frame: expectedCutFrame, value: 0.4 },
        ]);
        const writeTimes = loopFaderWrites.map((write) => (write.shape === 'ramp-to' ? write.startTime : write.time));
        expect(writeTimes[0]).toBeCloseTo((expectedCutFrame - 1) / SAMPLE_RATE, 9);
        expect(writeTimes[1]).toBeCloseTo(expectedCutFrame / SAMPLE_RATE, 9);
        expect(rows.some((row) => row.value === 0.05)).toBe(false);

        // Anchor the entry pass wrap count (0), then pump across the wrap into cutFrame (55,125 = 1.25 s)
        // and verify no batch ever sends the loop-end 0.05 stamp.
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 2.95,
            loopWraps: 0,
            batchesApplied: 1,
            writerEpoch: nativeLiveAutomationWriter.epoch,
        });
        await vi.waitFor(() => {
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
        });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 1.2,
            loopWraps: 1,
            batchesApplied: 1,
            writerEpoch: nativeLiveAutomationWriter.epoch,
        });
        await vi.waitFor(() => {
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
        });

        const pumpedCommands = applySpy.mock.calls.flatMap(([batch]) =>
            batch.commands.filter(
                (command): command is AudioGraphWriteParameterCommand =>
                    command.kind === 'write-parameter' && command.target.kind === 'track-fader'
            )
        );
        expect(pumpedCommands.some((cmd) => cmd.write.shape !== 'hold' && cmd.write.value === 0.05)).toBe(false);
        expect(
            pumpedCommands.some(
                (cmd) =>
                    cmd.write.shape === 'step' &&
                    writeStartFrame(cmd.write) === expectedCutFrame - 1 &&
                    cmd.write.value === 0.2
            )
        ).toBe(true);
    });

    it('projects compensated device-parameter overhang across the seam, restates seed at cutFrame, and drops loop-end 0.05', async () => {
        // Loop spans 1.0s..3.0s (beats 2..6), delay = 0.25s, so authored material in
        // (2.75s, 3.0s) = (beat 5.5, beat 6) wraps to (1.0s, 1.25s) = frames [44,100, 55,125).
        // Ramp 0.4 -> 0.8 across beats 5.7..5.98 (2.85s..2.99s, inside the overhang),
        // then jump to 0.05 right at beat 6 (3.0s = loopEnd).
        const deviceLane = makeLane({
            id: 'lane-plugin-7',
            parameterId: 'plugin-1:7',
            points: [
                { beat: 2, value: 0.4, curve: 'step', tension: 0 },
                { beat: 5.7, value: 0.4, curve: 'linear', tension: 0 },
                { beat: 5.98, value: 0.8, curve: 'step', tension: 0 },
                { beat: 6, value: 0.05, curve: 'step', tension: 0 },
            ],
        });
        automationStore.set({ lanes: [deviceLane] });
        const currentTransport = transportStore.value;
        if (currentTransport) {
            transportStore.set({ ...currentTransport, scheduleGrainMs: 3 });
        }

        armNativeLiveAutomationWriter({
            stripTracks: [TRACK],
            sampleRate: SAMPLE_RATE,
            programmeEndSeconds: 6,
            positionSeconds: 1,
            provenAfterBatch: 1,
        });
        await vi.waitFor(() => {
            expect(applySpy).toHaveBeenCalled();
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
        });

        const loopDeviceWrites =
            nativeLiveAutomationWriter.pass?.loopTargets?.find((t) => t.target.kind === 'device-parameter')?.writes ??
            [];
        const rows = loopDeviceWrites.map((write) => ({
            frame: writeStartFrame(write),
            value: write.shape === 'hold' ? null : write.value,
        }));

        // Overhang writes must NOT be crushed onto expectedStartFrame (44,100); they must
        // advance through (44,100, 55,125) up to right before cutFrame (55,125).
        const overhangRows = rows.filter((row) => row.frame > expectedStartFrame && row.frame < expectedCutFrame);
        expect(overhangRows.length).toBeGreaterThan(5);
        expect(overhangRows.at(-1)!.frame).toBeGreaterThan(expectedCutFrame - 500);
        expect(overhangRows.at(-1)!.value).toBeGreaterThan(0.75);

        // The opening value (0.4) must be restated at cutFrame (55,125) via `restatesSeed`
        // so the wrapped pass resets cleanly from ~0.8 back to 0.4 at the delayed loop start.
        expect(rows.find((row) => row.frame === expectedCutFrame)).toEqual({
            frame: expectedCutFrame,
            value: 0.4,
        });

        // The loop-end stamp (0.05) and any downward slew toward 0.05 at loopEnd must be dropped.
        expect(rows.every((row) => row.value !== null && row.value >= 0.4)).toBe(true);

        // Compare wrapped overhang frames directly against the uncompensated projection over [1.0, 3.0]:
        // uncompensated writes in [132,300 - expectedDelayFrames, 132,300) shifted by
        // (+ expectedDelayFrames - loopLengthFrames) must match the wrapped overhang sample-for-sample.
        nativeLiveGraphSession.compensationDelaysByStripId = new Map();
        const uncompensated = readLiveAutomationWrites({
            stripTracks: [TRACK],
            sampleRate: SAMPLE_RATE,
            regionStartSeconds: 1,
            regionEndSeconds: 3,
        });
        nativeLiveGraphSession.compensationDelaysByStripId = new Map([[TRACK.id, compensationDelay]]);

        const uncompensatedEntry = uncompensated.entries.find((e) => e.target.kind === 'device-parameter');
        const uncompensatedDevice = uncompensatedEntry?.writes ?? [];
        const loopLengthFrames = 88_200;
        const uncompensatedRows = uncompensatedDevice.map((write) => ({
            frame: writeStartFrame(write),
            value: write.shape === 'hold' ? null : write.value,
        }));
        const uncompensatedOverhang = uncompensatedRows.filter(
            (row) => row.frame >= 132_300 - expectedDelayFrames && row.frame < 132_300
        );
        const expectedOverhang = uncompensatedOverhang.map((row) => ({
            frame: row.frame + expectedDelayFrames - loopLengthFrames,
            value: row.value,
        }));
        const wrappedOverhang = rows.filter((row) => row.frame >= expectedStartFrame && row.frame < expectedCutFrame);
        expect(wrappedOverhang).toEqual(expectedOverhang);
    });

    it('splits a compensated linear track-fader ramp crossing loopEnd at 44.1 kHz and pumps the overhang on wrap', async () => {
        const expectedEndFrame = 132_300;
        const loopLengthFrames = 88_200;
        // Beat 2 (1.0s) holds 0.4; ramp 0.4 -> 0.8 runs beat 5.3..5.7 (2.65s..2.85s).
        // Delayed by 11,025 frames (0.25s), it sounds from 127,890 (2.90s) to 136,710 (3.10s),
        // crossing endFrame 132,300 (3.00s) exactly halfway at 0.6.
        const faderLane = makeLane({
            id: 'lane-gain-ramp',
            parameterId: 'gain',
            points: [
                { beat: 2, value: 0.4, curve: 'step', tension: 0 },
                { beat: 5.3, value: 0.4, curve: 'linear', tension: 0 },
                { beat: 5.7, value: 0.8, curve: 'step', tension: 0 },
            ],
        });
        automationStore.set({ lanes: [faderLane] });

        nativeLiveGraphSession.compensationDelaysByStripId = new Map();
        const uncompensated = readLiveAutomationWrites({
            stripTracks: [TRACK],
            sampleRate: SAMPLE_RATE,
            regionStartSeconds: 1,
            regionEndSeconds: 3,
        });
        nativeLiveGraphSession.compensationDelaysByStripId = new Map([[TRACK.id, compensationDelay]]);

        const uncompRamp = uncompensated.entries
            .find((entry) => entry.target.kind === 'track-fader')
            ?.writes.find((write) => write.shape === 'ramp-to');
        expect(uncompRamp).toBeDefined();
        const uncompStartFrame = frameOf(uncompRamp!.startTime);
        const uncompLandFrame = frameOf(uncompRamp!.landTime);
        const expectedStartRampFrame = uncompStartFrame + expectedDelayFrames;
        const expectedFoldedLandFrame = uncompLandFrame + expectedDelayFrames - loopLengthFrames;
        const expectedCutValue =
            0.4 +
            ((0.8 - 0.4) * (expectedEndFrame - expectedStartRampFrame)) /
                (uncompLandFrame + expectedDelayFrames - expectedStartRampFrame);

        armNativeLiveAutomationWriter({
            stripTracks: [TRACK],
            sampleRate: SAMPLE_RATE,
            programmeEndSeconds: 6,
            positionSeconds: 1,
            provenAfterBatch: 1,
        });
        await vi.waitFor(() => {
            expect(applySpy).toHaveBeenCalled();
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
        });

        const loopWrites =
            nativeLiveAutomationWriter.pass?.loopTargets?.find((t) => t.target.kind === 'track-fader')?.writes ?? [];
        expect(loopWrites).toEqual([
            expect.objectContaining({ shape: 'step', time: expectedStartFrame / SAMPLE_RATE }),
            expect.objectContaining({
                shape: 'ramp-to',
                startTime: (expectedStartFrame + 1) / SAMPLE_RATE,
                landTime: expectedFoldedLandFrame / SAMPLE_RATE,
                value: 0.8,
            }),
            expect.objectContaining({ shape: 'step', time: expectedCutFrame / SAMPLE_RATE, value: 0.4 }),
            expect.objectContaining({
                shape: 'step',
                time: (expectedStartRampFrame - 1) / SAMPLE_RATE,
                value: 0.4,
            }),
            expect.objectContaining({
                shape: 'ramp-to',
                startTime: expectedStartRampFrame / SAMPLE_RATE,
                landTime: expectedEndFrame / SAMPLE_RATE,
            }),
        ]);
        const anchor = loopWrites[0];
        const preSeam = loopWrites[4];
        expect(anchor?.shape === 'step' ? anchor.value : undefined).toBeCloseTo(expectedCutValue, 12);
        expect(preSeam?.shape === 'ramp-to' ? preSeam.value : undefined).toBe(
            anchor?.shape === 'step' ? anchor.value : undefined
        );

        await pumpNativeLiveAutomationWriter({
            positionSeconds: 2.95,
            loopWraps: 0,
            batchesApplied: 1,
            writerEpoch: nativeLiveAutomationWriter.epoch,
        });
        await vi.waitFor(() => {
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
        });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 1.0,
            loopWraps: 1,
            batchesApplied: 1,
            writerEpoch: nativeLiveAutomationWriter.epoch,
        });
        await vi.waitFor(() => {
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
        });

        const pumpedFader = applySpy.mock.calls.flatMap(([batch]) =>
            batch.commands.filter(
                (command): command is AudioGraphWriteParameterCommand =>
                    command.kind === 'write-parameter' && command.target.kind === 'track-fader'
            )
        );
        expect(
            pumpedFader.some(
                (cmd) =>
                    cmd.write.shape === 'step' &&
                    writeStartFrame(cmd.write) === expectedStartFrame &&
                    Math.abs(cmd.write.value - expectedCutValue) < 1e-12
            )
        ).toBe(true);
        expect(
            pumpedFader.some(
                (cmd) =>
                    cmd.write.shape === 'ramp-to' &&
                    writeStartFrame(cmd.write) === expectedStartFrame + 1 &&
                    frameOf(cmd.write.landTime) === expectedFoldedLandFrame &&
                    cmd.write.value === 0.8
            )
        ).toBe(true);
    });
});
