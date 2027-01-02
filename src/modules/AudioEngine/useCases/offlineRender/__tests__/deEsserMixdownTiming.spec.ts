/**
 * Verifies the offline mixdown latency capture, head-crop planning, and clip
 * playback projection contract for the stock De-esser (`builtin-deesser`).
 *
 * This spec does not execute Chromium's Blink `DynamicsCompressorNode` or
 * `createDeEsser` DSP rendering; it exercises the offline timing and PDC
 * projection pipeline that aligns tracks and crops the rendered head.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { type Track } from '#/modules/Arrangement/stores';
import { defaultTransportState } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { registeredParameterChase } from '../../../ports/registeredParameterChase';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureOfflineMidiEventProjection } from '../../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { configureOfflineYeastMidiProcessing } from '../../configureOfflineYeastMidiProcessing';
import { getCompensationDelay } from '../../latencyCompensation/compensation/getCompensationDelay';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { cropHistoryFromRenderedBuffer } from '../cropHistoryFromRenderedBuffer';
import { type OfflineRenderProjectSource } from '../OfflineRenderSource';
import { projectOfflineAudioClipPlaybacks } from '../projectOfflineAudioClipPlaybacks';
import { resolveOfflineMixPlan } from '../resolveOfflineMixPlan';

const SAMPLE_RATE = 48_000;
const TEMPO_BPM = 120;
const DURATION_BEATS = 4;
const BUFFER_DURATION_SECONDS = 2;
const IMPULSE_FRAMES = [96, 12_000, 60_000] as const;
const IMPULSE_AMPLITUDE = 0.03;

class TestAudioBuffer implements AudioBuffer {
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly duration: number;
    private readonly channels: Float32Array<ArrayBuffer>[];

    constructor(options: { length: number; numberOfChannels?: number; sampleRate: number }) {
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels ?? 1;
        this.sampleRate = options.sampleRate;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(options.length));
    }

    getChannelData(channel: number): Float32Array<ArrayBuffer> {
        const data = this.channels[channel];
        if (!data) {
            throw new RangeError(`Channel ${channel} out of bounds`);
        }
        return data;
    }

    copyFromChannel(destination: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
        destination.set(this.getChannelData(channelNumber).subarray(bufferOffset, bufferOffset + destination.length));
    }

    copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
        this.getChannelData(channelNumber).set(source, bufferOffset);
    }
}

function makeTrack(overrides: Partial<Track> & Pick<Track, 'id' | 'name' | 'kind'>): Track {
    return {
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#fff',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'off',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt',
        alternatives: [{ id: 'alt', name: 'Alternative', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

function makeAudioClip(trackId: string): Track['clips'][number] {
    return {
        id: `${trackId}-clip`,
        trackId,
        name: `${trackId} Clip`,
        startBeat: 0,
        endBeat: DURATION_BEATS,
        type: 'audio',
        audioBufferId: `${trackId}-buf`,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
    };
}

function makeProject(tracks: Track[]): OfflineRenderProjectSource {
    return {
        tracks: { tracks, selectedTrackId: null },
        midi: { probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        transport: { ...defaultTransportState, tempo: TEMPO_BPM },
        tempoMap: null,
        timeSignatureMap: null,
        automationLanes: [],
        takeLanes: null,
        gainEnvelopes: {},
        sidechainRoutes: [],
        grooveTemplates: null,
        chordTrack: null,
        yeastProcessorsByDevice: {},
    };
}

function makeDeEsserPairProject(deEsserBypassed: boolean): {
    project: OfflineRenderProjectSource;
    deEsserClip: Track['clips'][number];
    dryClip: Track['clips'][number];
} {
    const deEsserClip = makeAudioClip('deesser-track');
    const dryClip = makeAudioClip('dry-track');
    const deEsserTrack = makeTrack({
        id: 'deesser-track',
        name: 'Audio 1',
        kind: 'audio',
        clips: [deEsserClip],
        devices: [
            {
                id: 'deesser-1',
                name: 'De-esser',
                type: 'builtin-deesser',
                bypassed: deEsserBypassed,
                parameterValues: { 'deess-range': 0 },
            },
        ],
    });
    const dryTrack = makeTrack({
        id: 'dry-track',
        name: 'Audio 2',
        kind: 'audio',
        clips: [dryClip],
    });
    return {
        project: makeProject([deEsserTrack, dryTrack]),
        deEsserClip,
        dryClip,
    };
}

function projectSinglePlayback(
    clip: Track['clips'][number],
    compensationDelay: number,
    input: ReturnType<typeof captureOfflineRenderInput>,
    plan: ReturnType<typeof resolveOfflineMixPlan>
) {
    const playbacks = projectOfflineAudioClipPlaybacks({
        clip,
        bufferDurationSeconds: BUFFER_DURATION_SECONDS,
        regionStartBeat: 0,
        regionStartSec: 0,
        durationSeconds: plan.renderContext.durationSeconds,
        regionEndSeconds: input.outputDurationSeconds,
        compensationDelay,
        projectBeatToSeconds: (beat) =>
            plan.renderContext.projectPpqEndpoints({
                startPpq: beat,
                endPpq: beat,
                defaultTempo: TEMPO_BPM,
                sampleRate: SAMPLE_RATE,
                changes: [],
            }).startSeconds,
        resolveTempoAtBeat: (beat) =>
            plan.renderContext.resolveTempoAtBeat({
                changes: [],
                beat,
                defaultTempo: TEMPO_BPM,
            }),
    });
    expect(playbacks).toHaveLength(1);
    const playback = playbacks[0];
    if (!playback) {
        throw new Error('Expected one projected audio clip playback');
    }
    return playback;
}

function findImpulseFrames(samples: Float32Array, threshold: number): number[] {
    const frames: number[] = [];
    for (let frame = 0; frame < samples.length; frame++) {
        const sample = samples[frame] ?? 0;
        if (Math.abs(sample) > threshold) {
            frames.push(frame);
        }
    }
    return frames;
}

describe('De-esser offline mixdown timing and opening audio (#11093)', () => {
    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', TestAudioBuffer);
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureOfflinePpqEndpointProjection({
            project: projectPpqEndpoints,
            resolveTempoAtBeat,
            beatAtSecondsFromAnchor,
        });
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });
        configureOfflineYeastMidiProcessing({ createProcessor: () => () => [] });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('preserves opening and simultaneous impulse frames on an enabled Range 0 dB De-esser track', () => {
        const { project, deEsserClip, dryClip } = makeDeEsserPairProject(false);
        const input = captureOfflineRenderInput(
            { startBeat: 0, durationBeats: DURATION_BEATS, tailSeconds: 0, sampleRate: SAMPLE_RATE },
            { project }
        );
        const plan = resolveOfflineMixPlan(input, undefined, { printsCompensationHead: true });

        expect(input.scheduling.latency.deviceLatencyMs.get('deesser-1')).toBe(0);
        expect(plan.compensationHeadFrameCount).toBe(0);
        expect(plan.dynamicsWarmupFrameCount).toBe(0);

        const deEsserDelay = getCompensationDelay('deesser-track', undefined, undefined, input.scheduling.latency);
        const dryDelay = getCompensationDelay('dry-track', undefined, undefined, input.scheduling.latency);
        expect(deEsserDelay).toBe(0);
        expect(dryDelay).toBe(0);

        const deEsserPlayback = projectSinglePlayback(deEsserClip, deEsserDelay, input, plan);
        const dryPlayback = projectSinglePlayback(dryClip, dryDelay, input, plan);
        expect(deEsserPlayback.startSec).toBe(0);
        expect(deEsserPlayback.bufferOffsetSec).toBe(0);
        expect(dryPlayback.startSec).toBe(0);
        expect(dryPlayback.bufferOffsetSec).toBe(0);

        const renderedBuffer = new AudioBuffer({
            length: plan.frameCount,
            numberOfChannels: 2,
            sampleRate: SAMPLE_RATE,
        });
        const deEsserOffset = Math.round(deEsserPlayback.startSec * SAMPLE_RATE);
        const dryOffset = Math.round(dryPlayback.startSec * SAMPLE_RATE);
        const ch0 = renderedBuffer.getChannelData(0);
        const ch1 = renderedBuffer.getChannelData(1);
        for (const frame of IMPULSE_FRAMES) {
            ch0[deEsserOffset + frame] = IMPULSE_AMPLITUDE;
            ch1[dryOffset + frame] = IMPULSE_AMPLITUDE;
        }

        const cropped = cropHistoryFromRenderedBuffer({
            buffer: renderedBuffer,
            historyFrameCount:
                input.historyFrameCount + plan.compensationHeadFrameCount + plan.dynamicsWarmupFrameCount,
            outputFrameCount: input.outputFrameCount,
        });

        const croppedCh0 = cropped.getChannelData(0);
        const croppedCh1 = cropped.getChannelData(1);
        expect(findImpulseFrames(croppedCh0, 0.01)).toEqual([...IMPULSE_FRAMES]);
        expect(findImpulseFrames(croppedCh1, 0.01)).toEqual([...IMPULSE_FRAMES]);
        for (const frame of IMPULSE_FRAMES) {
            expect(croppedCh0[frame]).toBeCloseTo(IMPULSE_AMPLITUDE, 6);
            expect(croppedCh1[frame]).toBeCloseTo(IMPULSE_AMPLITUDE, 6);
        }
    });

    it('matches bypassed De-esser timing exactly with enabled Range 0 dB timing', () => {
        const captureTiming = (deEsserBypassed: boolean) => {
            const { project, deEsserClip, dryClip } = makeDeEsserPairProject(deEsserBypassed);
            const input = captureOfflineRenderInput(
                { startBeat: 0, durationBeats: DURATION_BEATS, tailSeconds: 0, sampleRate: SAMPLE_RATE },
                { project }
            );
            const plan = resolveOfflineMixPlan(input, undefined, { printsCompensationHead: true });
            const deEsserDelay = getCompensationDelay('deesser-track', undefined, undefined, input.scheduling.latency);
            const dryDelay = getCompensationDelay('dry-track', undefined, undefined, input.scheduling.latency);
            const deEsserPlayback = projectSinglePlayback(deEsserClip, deEsserDelay, input, plan);
            const dryPlayback = projectSinglePlayback(dryClip, dryDelay, input, plan);
            return {
                deviceLatencyMs: input.scheduling.latency.deviceLatencyMs.get('deesser-1'),
                compensationHeadFrameCount: plan.compensationHeadFrameCount,
                dynamicsWarmupFrameCount: plan.dynamicsWarmupFrameCount,
                deEsserDelay,
                dryDelay,
                deEsserPlayback: {
                    startSec: deEsserPlayback.startSec,
                    bufferOffsetSec: deEsserPlayback.bufferOffsetSec,
                    playDuration: deEsserPlayback.playDuration,
                },
                dryPlayback: {
                    startSec: dryPlayback.startSec,
                    bufferOffsetSec: dryPlayback.bufferOffsetSec,
                    playDuration: dryPlayback.playDuration,
                },
            };
        };

        const enabled = captureTiming(false);
        const bypassed = captureTiming(true);
        const expectedPlayback = { startSec: 0, bufferOffsetSec: 0, playDuration: BUFFER_DURATION_SECONDS };

        expect(enabled.deviceLatencyMs).toBe(0);
        expect(enabled.compensationHeadFrameCount).toBe(0);
        expect(enabled.dynamicsWarmupFrameCount).toBe(0);
        expect(enabled.deEsserDelay).toBe(0);
        expect(enabled.dryDelay).toBe(0);
        expect(enabled.deEsserPlayback).toEqual(expectedPlayback);
        expect(enabled.dryPlayback).toEqual(expectedPlayback);
        expect(enabled).toEqual(bypassed);
    });

    it('adds 0 ms on an enabled De-esser track and receives a compressor track’s 6 ms compensation', () => {
        const deEsserTrack = makeTrack({
            id: 'deesser-track',
            name: 'Audio 1',
            kind: 'audio',
            clips: [makeAudioClip('deesser-track')],
            devices: [
                {
                    id: 'deesser-1',
                    name: 'De-esser',
                    type: 'builtin-deesser',
                    bypassed: false,
                    parameterValues: { 'deess-range': 0 },
                },
            ],
        });
        const compTrack = makeTrack({
            id: 'comp-track',
            name: 'Audio 2',
            kind: 'audio',
            clips: [makeAudioClip('comp-track')],
            devices: [
                {
                    id: 'comp-1',
                    name: 'Compressor',
                    type: 'builtin-compressor',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        const project = makeProject([deEsserTrack, compTrack]);

        const input = captureOfflineRenderInput(
            { startBeat: 0, durationBeats: DURATION_BEATS, tailSeconds: 0, sampleRate: SAMPLE_RATE },
            { project }
        );
        const plan = resolveOfflineMixPlan(input, undefined, { printsCompensationHead: true });

        expect(input.scheduling.latency.deviceLatencyMs.get('deesser-1')).toBe(0);
        expect(plan.compensationHeadFrameCount).toBe(288);
        expect(getCompensationDelay('deesser-track', undefined, undefined, input.scheduling.latency)).toBeCloseTo(
            288 / SAMPLE_RATE,
            10
        );
        expect(getCompensationDelay('comp-track', undefined, undefined, input.scheduling.latency)).toBe(0);
    });
});
