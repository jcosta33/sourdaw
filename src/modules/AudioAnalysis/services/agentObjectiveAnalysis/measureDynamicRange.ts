import { RENDER_SILENCE_LINEAR, SILENCE_FRAME_DBFS } from './measureRenderLevels';

/**
 * Everything a programme measurement reads off a buffer. Stated structurally so a caller
 * holding channels it has already prepared — a render whose non-finite samples
 * were zeroed, say — can be measured through the same code as a decoded file; an
 * `AudioBuffer` satisfies it as it stands.
 */
export type ProgramAudioSource = {
    readonly numberOfChannels: number;
    readonly length: number;
    readonly sampleRate: number;
    getChannelData(channel: number): Float32Array;
};

const FRAME_WINDOW = 2048;
const FRAME_HOP = 512;

type FrameLevels = { readonly peakDb: number; readonly rmsDb: number };

export function monoChannelAverage(buffer: ProgramAudioSource): Float32Array {
    const left = buffer.getChannelData(0);
    if (buffer.numberOfChannels < 2) {
        return left;
    }
    const right = buffer.getChannelData(1);
    // Both channels of a buffer have its length, so the right one is never missing a sample.
    return left.map((sample, i) => (sample + (right[i] ?? 0)) / 2);
}

/** The value `fraction` of the way up the sorted values, or 0 when there are none. */
function percentile(values: readonly number[], fraction: number): number {
    const sorted = [...values].sort((left, right) => left - right);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))));
    return sorted[index] ?? 0;
}

/** Peak and RMS of every frame that is not digitally silent. */
function measureSoundingFrames(programAudio: readonly ProgramAudioSource[]): FrameLevels[] {
    const frames: FrameLevels[] = [];
    for (const buffer of programAudio) {
        const mono = monoChannelAverage(buffer);
        for (let offset = 0; offset + FRAME_WINDOW <= mono.length; offset += FRAME_HOP) {
            let framePeak = 0;
            let frameSumSquares = 0;
            for (const value of mono.subarray(offset, offset + FRAME_WINDOW)) {
                const sample = Math.abs(value);
                if (sample > framePeak) {
                    framePeak = sample;
                }
                frameSumSquares += sample * sample;
            }
            if (framePeak <= RENDER_SILENCE_LINEAR) {
                continue;
            }
            frames.push({
                peakDb: 20 * Math.log10(framePeak),
                rmsDb: 20 * Math.log10(Math.max(Math.sqrt(frameSumSquares / FRAME_WINDOW), RENDER_SILENCE_LINEAR)),
            });
        }
    }
    return frames;
}

/**
 * The frames the dynamic range percentiles read. Gaps would otherwise decide the low one: EBU Tech 3342
 * likewise leaves levels under its -70 LUFS absolute gate out of a loudness range. Its relative gate is
 * omitted because on frames this short it would drop the quiet passages of a track with no gaps.
 */
function framesToRead(soundingFrames: readonly FrameLevels[]): readonly FrameLevels[] {
    const audibleFrames = soundingFrames.filter((frame) => frame.rmsDb >= SILENCE_FRAME_DBFS);
    if (audibleFrames.length > 0) {
        return audibleFrames;
    }
    // A section faint throughout keeps a figure, since a missing one refuses a whole-mix run.
    return soundingFrames;
}

/**
 * The frame-percentile dynamic range of the supplied program audio, or `null`
 * when no frame sounds.
 */
export function measureDynamicRange(programAudio: readonly ProgramAudioSource[]): number | null {
    const frames = framesToRead(measureSoundingFrames(programAudio));
    if (frames.length === 0) {
        return null;
    }
    const peaksDb = frames.map((frame) => frame.peakDb);
    const levelsDb = frames.map((frame) => frame.rmsDb);
    // No upper limit: room noise in a vocal's gaps puts real ranges above 40 dB, where a cap would
    // read the same before and after compression.
    return Math.max(0, percentile(peaksDb, 0.95) - percentile(levelsDb, 0.1));
}
