import { auditionProcessorSource } from './agentMixingAuditionProcessors';
import { expect, test } from './e2eTest';

import type { ProbeBlock } from './agentMixingAuditionProbeContract';

test('the audition onset tap reads a sub-sample start at its first sounding frame', async ({ page }) => {
    await page.goto('/');
    const onsets = await page.evaluate(async (processorSource) => {
        const sampleRate = 48_000;
        const startFrame = 1000;
        const coefficient = 5.195439e-5;
        const data = Float32Array.from({ length: 64 }, (_, index) => coefficient * index * index);
        const half = data[1] / 2;
        const negativeFirst = Float32Array.from({ length: 64 }, (_, index) =>
            index < 4 ? -coefficient * index * index : coefficient * index * index
        );
        const riseDipRise = Float32Array.from({ length: 300 }, (_, index) => {
            if (index >= 1 && index <= 10) {
                return coefficient * index * index;
            }
            if (index >= 200 && index <= 210) {
                return coefficient * (index - 199) * (index - 199);
            }
            return 0;
        });
        // Every onset the tap posts, in order; a repeat after the first is a defect.
        const renderOnsets = async (data: Float32Array<ArrayBuffer>, epsilon: number, threshold: number) => {
            const context = new OfflineAudioContext(1, 4096, sampleRate);
            const url = URL.createObjectURL(new Blob([processorSource], { type: 'text/javascript' }));
            try {
                await context.audioWorklet.addModule(url);
            } finally {
                URL.revokeObjectURL(url);
            }
            const buffer = context.createBuffer(1, data.length, sampleRate);
            buffer.copyToChannel(data, 0);
            const source = context.createBufferSource();
            source.buffer = buffer;
            const node = new AudioWorkletNode(context, 'measured-audition-onset', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                processorOptions: { threshold },
            });
            const onsetFrames: number[] = [];
            const flushed = new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('The onset tap never answered the flush.')), 10_000);
                node.port.onmessage = (event: MessageEvent<{ ready?: true; onsetFrame?: number; flushed?: true }>) => {
                    if (event.data.onsetFrame !== undefined) {
                        onsetFrames.push(event.data.onsetFrame);
                    }
                    if (event.data.flushed) {
                        clearTimeout(timer);
                        resolve();
                    }
                };
            });
            source.connect(node);
            node.connect(context.destination);
            source.start((startFrame - epsilon) / sampleRate);
            await context.startRendering();
            node.port.postMessage({ flush: true });
            await flushed;
            return onsetFrames;
        };
        return {
            integer: await renderOnsets(data, 0, half),
            subSampleExactZero: await renderOnsets(data, 1e-6, Number.MIN_VALUE),
            subSampleHalf: await renderOnsets(data, 1e-6, half),
            quarterFrameHalf: await renderOnsets(data, 0.25, half),
            negativeFirstSample: await renderOnsets(negativeFirst, 0, Math.abs(negativeFirst[1]) / 2),
            riseDipRise: await renderOnsets(riseDipRise, 0, riseDipRise[1] / 2),
        };
    }, auditionProcessorSource(page.url()));
    expect(onsets.integer, 'an integer start reads its first sounding frame once').toEqual([1001]);
    expect(
        onsets.subSampleExactZero,
        'control: an exact-zero threshold reads a sub-sample sliver one frame early'
    ).toEqual([1000]);
    expect(
        onsets.subSampleHalf,
        'a sub-sample start under the half threshold reads its first sounding frame once'
    ).toEqual([1001]);
    expect(
        onsets.quarterFrameHalf,
        'a quarter-frame start under the half threshold reads its first sounding frame once'
    ).toEqual([1001]);
    expect(onsets.negativeFirstSample, 'a negative first sounding sample is read by magnitude').toEqual([1001]);
    expect(onsets.riseDipRise, 'a signal that dips below the threshold and rises again reports one onset').toEqual([
        1001,
    ]);
});

test('audition witnesses date repeated worklet frame observations independently', async ({ page }) => {
    await page.goto('/');
    // Shadow the observed frame at separate quanta while Chromium renders the real PCM.
    const injectRepeats = `
        let currentFrame;
        function registerProcessor(name, Processor) {
            const repeatAt = name === 'measured-audition-onset' ? 256 : 384;
            globalThis.registerProcessor(name, class extends Processor {
                previousFrame;
                process(...args) {
                    const frame = globalThis.currentFrame;
                    currentFrame = frame;
                    if (frame === repeatAt) {
                        currentFrame = this.previousFrame;
                        this.port.postMessage({ repeat: [frame, currentFrame] });
                    }
                    this.previousFrame = frame;
                    return super.process(...args);
                }
            });
        }
    `;
    const observed = await page.evaluate(
        async ({ injectRepeats, processorSource }) => {
            const sampleRate = 48_000;
            const context = new OfflineAudioContext(1, 768, sampleRate);
            const url = URL.createObjectURL(new Blob([injectRepeats, processorSource], { type: 'text/javascript' }));
            try {
                await context.audioWorklet.addModule(url);
            } finally {
                URL.revokeObjectURL(url);
            }
            const outputOptions = { numberOfOutputs: 1, outputChannelCount: [1] };
            const onset = new AudioWorkletNode(context, 'measured-audition-onset', {
                ...outputOptions,
                numberOfInputs: 1,
                processorOptions: { threshold: 0.25 },
            });
            const tap = new AudioWorkletNode(context, 'measured-audition-tap', { ...outputOptions, numberOfInputs: 2 });
            const onsetFound = Promise.withResolvers<number>();
            const tapFound = Promise.withResolvers<number>();
            const repeats: number[][] = [];
            onset.port.onmessage = ({ data }: MessageEvent<{ repeat?: number[]; onsetFrame?: number }>) => {
                if (data.repeat !== undefined) {
                    repeats.push(data.repeat);
                }
                if (data.onsetFrame !== undefined) {
                    onsetFound.resolve(data.onsetFrame);
                }
            };
            tap.port.onmessage = ({ data }: MessageEvent<Partial<ProbeBlock> & { repeat?: number[] }>) => {
                if (data.repeat !== undefined) {
                    repeats.push(data.repeat);
                }
                if (data.selected?.[1] === 1 && data.frame !== undefined) {
                    tapFound.resolve(data.frame);
                }
            };
            const source = context.createBufferSource();
            source.buffer = context.createBuffer(1, 256, sampleRate);
            const samples = source.buffer.getChannelData(0);
            samples[1] = 0.5;
            samples[129] = 1;
            source.connect(onset).connect(context.destination);
            source.connect(tap).connect(context.destination);
            source.start(256 / sampleRate);
            await context.startRendering();
            const [onsetFrame, tapFrame] = await Promise.all([onsetFound.promise, tapFound.promise]);
            return { repeats, onsetFrame, tapFrame };
        },
        { injectRepeats, processorSource: auditionProcessorSource(page.url()) }
    );
    expect(observed.repeats).toEqual(
        expect.arrayContaining([
            [256, 128],
            [384, 256],
        ])
    );
    expect(observed.onsetFrame).toBe(257);
    expect(observed.tapFrame).toBe(384);
});
