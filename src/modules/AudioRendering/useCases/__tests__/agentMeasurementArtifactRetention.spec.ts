import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { AGENT_MEASUREMENT_RETENTION_POLICY } from '../../models/AgentMeasurementRetentionPolicy';
import { agentMeasurementArtifactStore } from '../../stores/agentMeasurementArtifactStore';
import { clearAgentMeasurementArtifacts } from '../clearAgentMeasurementArtifacts';
import { findLoudestExcerptStart } from '../findLoudestExcerptStart';
import { pruneExpiredAgentMeasurementArtifacts } from '../pruneExpiredAgentMeasurementArtifacts';
import { retainAgentAuditionPair } from '../retainAgentAuditionPair';

const PCM_SAMPLE_BYTE_SIZE = Float32Array.BYTES_PER_ELEMENT;
const MAX_BYTES = AGENT_MEASUREMENT_RETENTION_POLICY.maxPcmBytes;
/** Leaves each pair 2048 bytes: 256 frames of a mono pair. */
const SMALL_SHARE_SHARING = MAX_BYTES / 2048;

/** A buffer that only states its size, for sizes no test reads samples from. */
function bufferOfBytes(byteSize: number): AudioBuffer {
    const length = Math.ceil(byteSize / PCM_SAMPLE_BYTE_SIZE);
    return { sampleRate: 48_000, length, numberOfChannels: 1, duration: length / 48_000 } as unknown as AudioBuffer;
}

/** A real mono buffer at 100 Hz, so one excerpt step is 100 frames. */
function bufferOfSamples(length: number, sample: (frame: number) => number): AudioBuffer {
    const buffer = new MockAudioBuffer({ length, numberOfChannels: 1, sampleRate: 100 });
    buffer.getChannelData(0).set(Array.from({ length }, (_unused, frame) => sample(frame)));
    return buffer;
}

/** Quiet but for frames 500 to 800, or the same fraction of a shorter render. */
function loudInTheMiddle(length: number): AudioBuffer {
    return bufferOfSamples(length, (frame) => (frame >= length * 0.5 && frame < length * 0.8 ? 0.9 : 0.01));
}

/** Every sample names its own frame, so an excerpt shows where it was cut from. */
function ramp(length: number): AudioBuffer {
    return bufferOfSamples(length, (frame) => frame / 10_000);
}

function pair(name: string, baseline: AudioBuffer, preview: AudioBuffer) {
    return {
        baseline: { contentAddress: `${name}-baseline`, buffer: baseline },
        preview: { contentAddress: `${name}-preview`, buffer: preview },
    };
}

/** Stands in for the measuring module: each excerpt's figure is its length, so a row can tell which was read. */
const readLoudness = vi.fn<Parameters<typeof retainAgentAuditionPair>[0]['readLoudness']>();

function retain(candidates: Parameters<typeof retainAgentAuditionPair>[0]['candidates'], pairsSharing = 1, now = 1) {
    retainAgentAuditionPair({ candidates, sourceRevision: 'rev-1', pairsSharing, readLoudness, now });
}

function artifacts() {
    return agentMeasurementArtifactStore.value?.artifacts ?? [];
}

function contentAddresses(): string[] {
    return artifacts().map((artifact) => artifact.contentAddress);
}

function retainedBytes(): number {
    return artifacts().reduce((total, artifact) => total + artifact.byteSize, 0);
}

describe('agent measurement audition retention', () => {
    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', MockAudioBuffer);
        readLoudness.mockReset().mockImplementation((buffer) => -buffer.length);
    });

    afterEach(() => {
        clearAgentMeasurementArtifacts();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('keeps only the longest range that fits, whole', () => {
        const longBaseline = bufferOfBytes(4096);
        const longPreview = bufferOfBytes(4096);

        retain([
            pair('short', bufferOfBytes(1024), bufferOfBytes(1024)),
            pair('long', longBaseline, longPreview),
            pair('middle', bufferOfBytes(2048), bufferOfBytes(2048)),
        ]);

        expect(contentAddresses()).toEqual(['long-baseline', 'long-preview']);
        expect(artifacts().map((artifact) => artifact.firstFrame)).toEqual([0, 0]);
        expect(artifacts()[0]?.buffer).toBe(longBaseline);
        expect(artifacts()[1]?.buffer).toBe(longPreview);
        expect(artifacts().map((artifact) => artifact.excerptLoudness)).toEqual([null, null]);
        expect(readLoudness).not.toHaveBeenCalled();
    });

    it('fits each pair into its share of the byte limit', () => {
        const candidates = [
            pair('long', bufferOfBytes(MAX_BYTES * 0.4), bufferOfBytes(MAX_BYTES * 0.4)),
            pair('short', bufferOfBytes(MAX_BYTES * 0.1), bufferOfBytes(MAX_BYTES * 0.1)),
        ];

        retain(candidates, 2);

        expect(contentAddresses()).toEqual(['short-baseline', 'short-preview']);
    });

    it('cuts the same frames from both sides, where the baseline is loudest, when no range fits', () => {
        const baseline = loudInTheMiddle(1000);
        const preview = ramp(1000);

        retain([pair('cut', baseline, preview)], SMALL_SHARE_SHARING);

        const [keptBaseline, keptPreview] = artifacts();
        for (const kept of [keptBaseline, keptPreview]) {
            expect(kept).toMatchObject({ firstFrame: 500, frameCount: 1000, durationSeconds: 10, byteSize: 1024 });
            expect(kept?.buffer.length).toBe(256);
        }
        expect(keptBaseline?.buffer).not.toBe(baseline);
        expect(keptBaseline?.buffer.getChannelData(0)).toEqual(baseline.getChannelData(0).slice(500, 756));
        expect(keptPreview?.buffer.getChannelData(0)).toEqual(preview.getChannelData(0).slice(500, 756));
    });

    it('keeps the complete highest-energy excerpt on both sides within the share', () => {
        const values = new Map([
            [0, 0.5],
            [50, 0.5],
            [250, Math.sqrt(0.5)],
            [400, Math.sqrt(0.495)],
        ]);
        const baseline = bufferOfSamples(500, (frame) => values.get(frame) ?? 0);
        const preview = bufferOfSamples(500, (frame) => frame / 1000);
        const pairsSharing = Math.floor(MAX_BYTES / 2000);

        retain([pair('complete', baseline, preview)], pairsSharing);

        const [keptBaseline, keptPreview] = artifacts();
        expect(artifacts()).toHaveLength(2);
        expect(artifacts().map((artifact) => artifact.firstFrame)).toEqual([200, 200]);
        expect(artifacts().map((artifact) => artifact.buffer.length)).toEqual([250, 250]);
        expect(keptBaseline?.buffer).not.toBe(baseline);
        expect(keptPreview?.buffer).not.toBe(preview);
        expect(keptBaseline?.buffer.getChannelData(0)).toEqual(baseline.getChannelData(0).slice(200, 450));
        expect(keptPreview?.buffer.getChannelData(0)).toEqual(preview.getChannelData(0).slice(200, 450));
        expect(retainedBytes()).toBe(2000);
    });

    it('keeps two renders of different lengths whole when they fit', () => {
        const baseline = ramp(1000);
        const preview = ramp(500);

        retain([pair('tempo', baseline, preview)]);

        expect(artifacts().map((artifact) => artifact.buffer)).toEqual([baseline, preview]);
        expect(artifacts().map((artifact) => artifact.firstFrame)).toEqual([0, 0]);
    });

    it('cuts the same fraction of two renders of different lengths', () => {
        const preview = ramp(500);

        retain([pair('tempo', loudInTheMiddle(1000), preview)], SMALL_SHARE_SHARING);

        const [keptBaseline, keptPreview] = artifacts();
        expect(keptBaseline).toMatchObject({ firstFrame: 500, frameCount: 1000 });
        expect(keptBaseline?.buffer.length).toBe(340);
        expect(keptPreview).toMatchObject({ firstFrame: 250, frameCount: 500 });
        expect(keptPreview?.buffer.length).toBe(170);
        expect(keptPreview?.buffer.getChannelData(0)).toEqual(preview.getChannelData(0).slice(250, 420));
        expect(retainedBytes()).toBeLessThanOrEqual(2048);
        // Each kept side is read once, on its own samples.
        expect(readLoudness.mock.calls).toEqual([[keptBaseline?.buffer], [keptPreview?.buffer]]);
        expect(artifacts().map((artifact) => artifact.excerptLoudness)).toEqual([-340, -170]);
    });

    it('cuts the shortest of the ranges when none fits', () => {
        retain([pair('longer', ramp(2000), ramp(2000)), pair('shorter', ramp(1000), ramp(1000))], SMALL_SHARE_SHARING);

        expect(contentAddresses()).toEqual(['shorter-baseline', 'shorter-preview']);
    });

    it('keeps one artifact for a pair whose two sides are the same audio, at the whole share', () => {
        const render = { contentAddress: 'unchanged', buffer: ramp(1000) };

        retain([{ baseline: render, preview: render }], SMALL_SHARE_SHARING);

        expect(contentAddresses()).toEqual(['unchanged']);
        expect(artifacts()[0]?.buffer.length).toBe(512);
    });

    it('replaces a pair kept again rather than adding a second', () => {
        const candidate = pair('again', bufferOfBytes(1024), bufferOfBytes(1024));

        retain([candidate]);
        retain([candidate], 1, 2);

        expect(contentAddresses()).toEqual(['again-baseline', 'again-preview']);
    });

    it('leaves an earlier pair whole when a later one keeps less of the same baseline', () => {
        const shared = { contentAddress: 'track', buffer: ramp(1000) };

        retain([{ baseline: shared, preview: { contentAddress: 'first-change', buffer: ramp(1000) } }]);
        retain(
            [{ baseline: shared, preview: { contentAddress: 'second-change', buffer: ramp(1000) } }],
            SMALL_SHARE_SHARING,
            2
        );

        expect(artifacts().map((artifact) => [artifact.contentAddress, artifact.buffer.length])).toEqual([
            ['track', 1000],
            ['first-change', 1000],
            ['track', 256],
            ['second-change', 256],
        ]);
    });

    it('leaves an earlier pair whole beside a later one whose change left the baseline as it was', () => {
        const shared = { contentAddress: 'track', buffer: ramp(1000) };

        retain([{ baseline: shared, preview: { contentAddress: 'first-change', buffer: ramp(1000) } }]);
        retain([{ baseline: shared, preview: shared }], SMALL_SHARE_SHARING, 2);

        expect(artifacts().map((artifact) => [artifact.contentAddress, artifact.buffer.length])).toEqual([
            ['track', 1000],
            ['first-change', 1000],
            ['track', 512],
        ]);
    });

    it('evicts both sides of the oldest pair even when one side would free enough', () => {
        retain([pair('first', bufferOfBytes(MAX_BYTES * 0.21), bufferOfBytes(MAX_BYTES * 0.21))], 1, 1);
        retain([pair('second', bufferOfBytes(MAX_BYTES * 0.21), bufferOfBytes(MAX_BYTES * 0.21))], 1, 2);
        retain([pair('third', bufferOfBytes(MAX_BYTES * 0.1), bufferOfBytes(MAX_BYTES * 0.1))], 1, 3);

        expect(contentAddresses()).toEqual(['second-baseline', 'second-preview', 'third-baseline', 'third-preview']);
    });

    it('keeps nothing and evicts nothing without a candidate', () => {
        retain([pair('earlier', bufferOfBytes(1024), bufferOfBytes(1024))]);

        retain([], 1, 2);

        expect(contentAddresses()).toEqual(['earlier-baseline', 'earlier-preview']);
    });

    it('holds three 4-minute stereo pairs at once inside the byte limit', () => {
        // One silent channel stands for every channel of every render.
        const samples = new Float32Array(4 * 60 * 48_000);
        vi.stubGlobal(
            'AudioBuffer',
            class {
                readonly length: number;
                readonly numberOfChannels: number;
                readonly sampleRate: number;
                constructor(options: { length: number; numberOfChannels: number; sampleRate: number }) {
                    this.length = options.length;
                    this.numberOfChannels = options.numberOfChannels;
                    this.sampleRate = options.sampleRate;
                }
                copyToChannel(): void {}
            }
        );
        const song = {
            sampleRate: 48_000,
            length: samples.length,
            numberOfChannels: 2,
            duration: 240,
            getChannelData: () => samples,
        } as unknown as AudioBuffer;

        for (const [index, name] of ['drums', 'bass', 'vocal'].entries()) {
            retain([pair(name, song, song)], 3, index);
        }

        expect(artifacts()).toHaveLength(6);
        expect(retainedBytes()).toBeLessThanOrEqual(MAX_BYTES);
        // A third of the limit holds about 116 of the 240 seconds of each stereo side.
        expect(Math.min(...artifacts().map((artifact) => artifact.buffer.length))).toBeGreaterThan(116 * 48_000);
    });

    it('evicts the oldest pair once the byte limit is exceeded', () => {
        for (const [index, name] of ['first', 'second', 'third'].entries()) {
            retain([pair(name, bufferOfBytes(MAX_BYTES * 0.21), bufferOfBytes(MAX_BYTES * 0.21))], 1, index);
        }

        expect(contentAddresses()).toEqual(['second-baseline', 'second-preview', 'third-baseline', 'third-preview']);
    });

    it('expires a retained artifact by itself once its age limit passes, with no read or new render', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-28T20:00:00Z'));
        retain([pair('expiring', bufferOfBytes(1024), bufferOfBytes(1024))], 1, Date.now());

        vi.advanceTimersByTime(AGENT_MEASUREMENT_RETENTION_POLICY.maxAgeMs + 1);

        expect(artifacts()).toEqual([]);
    });

    it('prunes only the artifact that has actually aged out, keeping a fresher one', () => {
        const now = 1_000_000;
        const artifact = {
            owner: 'agent-measurement',
            retention: 'session',
            sourceRevision: 'rev-1',
            sampleRate: 48_000,
            frameCount: 1,
            channelCount: 1,
            durationSeconds: 1,
            pairId: 'pair',
            firstFrame: 0,
            excerptLoudness: null,
            byteSize: 4,
            buffer: {} as AudioBuffer,
        } as const;
        agentMeasurementArtifactStore.set({
            artifacts: [
                {
                    ...artifact,
                    contentAddress: 'addr-old',
                    renderedAt: now - AGENT_MEASUREMENT_RETENTION_POLICY.maxAgeMs - 1,
                },
                { ...artifact, contentAddress: 'addr-fresh', renderedAt: now - 1 },
            ],
        });

        pruneExpiredAgentMeasurementArtifacts(now);

        expect(contentAddresses()).toEqual(['addr-fresh']);
    });
});

describe('the loudest excerpt position', () => {
    it('takes the earliest of equally loud positions', () => {
        const samples = Float32Array.from({ length: 1000 }, () => 0.5);

        expect(findLoudestExcerptStart({ channels: [samples], excerptFrames: 250, stepFrames: 100 })).toBe(0);
    });

    it('scores the final legal window when it is off the step grid', () => {
        const samples = Float32Array.from({ length: 12 }, (_unused, frame) => {
            if (frame === 6) {
                return 0.7;
            }
            if (frame === 11) {
                return 0.9;
            }
            return 0;
        });

        expect(findLoudestExcerptStart({ channels: [samples], excerptFrames: 5, stepFrames: 2 })).toBe(7);
    });

    it('ends on the last frame when the loudest audio is at the end', () => {
        const samples = Float32Array.from({ length: 1000 }, (_unused, frame) => (frame >= 900 ? 0.9 : 0.01));

        expect(findLoudestExcerptStart({ channels: [samples], excerptFrames: 250, stepFrames: 100 })).toBe(750);
    });
});
