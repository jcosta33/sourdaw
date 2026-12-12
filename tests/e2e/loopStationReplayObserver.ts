import { expect } from './e2eTest';

type ReplayPage = {
    evaluate: (read: (index: number) => boolean, index: number) => Promise<boolean>;
};

type ReplayWitnessWindow = Window & {
    __firstPassWitness?: {
        launches: { frame: number; frames: number }[];
        outputFrames: () => number;
    };
};

export async function waitForLoopReplay(page: ReplayPage, launchIndex: number): Promise<void> {
    // Two loop periods take about four seconds, plus worklet message delivery and polling.
    await expect
        .poll(
            () =>
                page.evaluate((index) => {
                    const witness = (window as ReplayWitnessWindow).__firstPassWitness;
                    const launch = witness?.launches[index];
                    return !!launch && witness.outputFrames() >= launch.frame + 2 * launch.frames;
                }, launchIndex),
            { timeout: 10_000 }
        )
        .toBe(true);
}

export type RenderBlock = { frame: number; output: Float32Array[]; input: Float32Array[]; reference: Float32Array[] };
export type Launch = { frame: number; frames: number; channels: number; offset: number };
type FinalizedTake = { frame: number; rate: number; channels: 1 | 2; frames: number; tempFile: string };

export type LoopReplayWitness = {
    launches: Launch[];
    captures: {
        readFrames: () => { frame: number; count: number } | null;
        stoppedSamples: number | null;
    }[];
    finalized: FinalizedTake | null;
    blocks: Map<number, RenderBlock>;
    offsetFrames: number;
    latencySeconds: { input: number; base: number; output: number; track: number };
    rate: number;
    outputFrames: () => number;
};

type ReplaySamplesWindow = Window & { __firstPassWitness?: LoopReplayWitness };

export function readLoopReplay(index: number) {
    const witness = (window as ReplaySamplesWindow).__firstPassWitness;
    const launch = witness?.launches[index];
    const finalized = witness?.finalized;
    if (!witness || !launch || !finalized) {
        throw new Error('Missing production Web Audio or terminal recorder observation');
    }
    const processor = witness.captures.at(0);
    if (!processor) {
        throw new Error('The production recording processor was not observed');
    }
    const capture = processor.readFrames();
    if (!capture || processor.stoppedSamples === null) {
        throw new Error('The recording processor did not acknowledge a final PCM frame count');
    }
    const stoppedSamples = processor.stoppedSamples;
    const expectedFrames = stoppedSamples / finalized.channels;
    // The tap may render before the monitored route is connected.
    let quantum = 0;
    for (const { output } of witness.blocks.values()) {
        quantum = output[0]?.length ?? 0;
        if (quantum) {
            break;
        }
    }
    if (!quantum) {
        throw new Error('Monitor worklet rendered no output');
    }
    const samplesAt = (frame: number, side: 'output' | 'input', channel: number) => {
        const blockFrame = frame - (frame % quantum);
        const sample = witness.blocks.get(blockFrame)?.[side][channel]?.[frame - blockFrame];
        if (sample === undefined) {
            throw new Error(`Missing ${side} channel ${channel} at frame ${frame}`);
        }
        return sample;
    };
    const windowBoundaries = [32_768, 65_536].map((frame) => frame - witness.offsetFrames);
    const sampleRanges = [
        { start: 512, end: 4608 },
        ...windowBoundaries.map((frame) => ({
            start: frame - 64,
            end: Math.min(frame + 64, expectedFrames - witness.offsetFrames - 256),
        })),
    ];
    const matchingOffset = (startFrame: number, channel: number) => {
        // Fit a gain to the ordinary strip/master route. A wrong frame offset still fails on the nonperiodic content.
        const candidates = [-2, -1, 0, 1, 2].map((delta) => {
            let squares = 0;
            let product = 0;
            let heardSquares = 0;
            for (const { start, end } of sampleRanges) {
                for (let frame = start; frame < end; frame++) {
                    const input = samplesAt(capture.frame + witness.offsetFrames + frame, 'input', channel);
                    const output = samplesAt(startFrame + frame + delta, 'output', channel);
                    squares += input * input;
                    product += input * output;
                    heardSquares += output * output;
                }
            }
            const gain = product / squares;
            const error = Math.max(0, heardSquares - product * gain) / heardSquares;
            return { frame: startFrame + delta, gain, error };
        });
        return candidates.reduce((best, candidate) => (candidate.error < best.error ? candidate : best));
    };
    const capturedWhileSilent = [0, 1].map((channel) => {
        let peak = 0;
        for (let frame = capture.frame; frame < capture.frame + 8192; frame++) {
            peak = Math.max(peak, Math.abs(samplesAt(frame, 'output', channel)));
        }
        return peak;
    });
    return {
        finalized,
        capture,
        launch,
        rate: witness.rate,
        stoppedSamples,
        expectedFrames,
        latencySeconds: witness.latencySeconds,
        offsetFrames: witness.offsetFrames,
        sampleRanges,
        passes: [launch.frame, launch.frame + expectedFrames].map((frame) => [
            matchingOffset(frame, 0),
            matchingOffset(frame, 1),
        ]),
        capturedWhileSilent,
    };
}
