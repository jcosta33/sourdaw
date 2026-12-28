import { readFileSync } from 'node:fs';

import { expect, test } from './e2eTest';

type Note = readonly [frame: number, type: 'keyOn' | 'keyOff', channel: number, pitch: number, velocity: number];
const sampleRate = 48_000;
const quantum = 128;
const mainLength = 192_000;
const requests: readonly Note[] = [
    [137, 'keyOn', 5, 69, 127],
    [137, 'keyOn', 7, 72, 100],
    [24_007, 'keyOff', 5, 69, 0],
    [72_007, 'keyOff', 7, 72, 0],
];
const intended: readonly Note[] = [
    [256, 'keyOn', 5, 69, 127],
    [256, 'keyOn', 7, 72, 100],
    [24_064, 'keyOff', 5, 69, 0],
    [72_064, 'keyOff', 7, 72, 0],
];
const shortLength = 305;
const edgeRequests: readonly Note[] = [
    [0, 'keyOn', 5, 69, 127],
    [1, 'keyOff', 5, 69, 0],
    [128, 'keyOn', 5, 69, 127],
    [256, 'keyOff', 5, 69, 0],
    [257, 'keyOn', 7, 72, 100],
];
const edgeIntended: readonly Note[] = [
    [0, 'keyOn', 5, 69, 127],
    [128, 'keyOff', 5, 69, 0],
    [128, 'keyOn', 5, 69, 127],
    [256, 'keyOff', 5, 69, 0],
];

test('offline Rhodes applies the admitted note plan at the intended quanta and releases both voices', async ({
    page,
    browser,
}, testInfo) => {
    test.setTimeout(90_000);
    await page.route('/', (route) =>
        route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html>',
            headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
        })
    );
    await page.goto('/');
    const result = await page.evaluate(
        async ({ sampleRate, quantum, mainLength, requests, intended, shortLength, edgeRequests, edgeIntended }) => {
            const { registerBuiltinFaustDSP } =
                await import('/src/modules/PluginHost/useCases/faustEngine/builtinDSP.ts');
            const { getFaustCompiler } = await import('/src/modules/PluginHost/useCases/faustEngine/compilerEngine.ts');
            const { compileFaustDSP } = await import('/src/modules/PluginHost/useCases/faustEngine/compileFaustDSP.ts');
            const { compileEffectFreeFaustPolyDsp } =
                await import('/src/modules/PluginHost/useCases/faustEngine/compileEffectFreeFaustPolyDsp.ts');
            const { createFaustNode } = await import('/src/modules/PluginHost/useCases/faustEngine/createFaustNode.ts');
            const { isFaustInstrumentModule } =
                await import('/src/modules/PluginHost/useCases/faustEngine/isFaustInstrumentModule.ts');
            const { createFaustDevice } = await import('/src/modules/AudioEngine/repositories/faustDeviceFactory.ts');
            const { createFaustStrategy } =
                await import('/src/modules/AudioEngine/repositories/deviceStrategy/FaustDeviceStrategy.ts');
            const { renderInSegments } =
                await import('/src/modules/AudioEngine/useCases/offlineRender/renderInSegments.ts');
            const { default: rhodesDsp } =
                await import('/src/modules/PluginHost/useCases/faustEngine/dsp/rhodes.dsp?raw');

            registerBuiltinFaustDSP();
            const compiler = await getFaustCompiler();
            const compiled = await compileEffectFreeFaustPolyDsp(compiler, 'Rhodes', rhodesDsp, '-I libraries/');
            if (!compiled || compiled.effectFactory) {
                throw new Error('The effect-free Rhodes replay must compile');
            }
            const generator = compiled;

            async function addProcessorObserver(ctx: OfflineAudioContext): Promise<void> {
                const lastBlock = Math.floor((ctx.length - 1) / quantum) * quantum;
                // Observe public vendor calls and plot messages from inside the worklet. The
                // observer never holds a production message or answers a readiness request.
                const url = URL.createObjectURL(
                    new Blob(
                        [
                            `
const register = globalThis.registerProcessor;
globalThis.registerProcessor = (name, Base) => {
    if (typeof Base.prototype.keyOn !== 'function' || name.endsWith('-base')) {
        register(name, Base);
        return;
    }
    register(name, class extends Base {
        constructor(options) {
            super(options);
            this.applied = [];
            this.plotted = [];
            this.blocks = 0;
            this.admission = null;
            this.voices = options.processorOptions.voices;
            this.effect = options.processorOptions.effectFactory != null;
            const post = this.port.postMessage.bind(this.port);
            this.port.postMessage = (message, ...args) => {
                if (message.type === 'ready') {
                    this.admission = { frame: currentFrame, processedBlocks: this.blocks };
                }
                if (message.type === 'plot') {
                    for (const event of message.events ?? []) {
                        if (event.type === 'keyOn' || event.type === 'keyOff') {
                            this.plotted.push([currentFrame, event.type, ...event.data]);
                        }
                    }
                }
                post(message, ...args);
            };
        }
        keyOn(channel, pitch, velocity) {
            this.applied.push([currentFrame, 'keyOn', channel, pitch, velocity]);
            return super.keyOn(channel, pitch, velocity);
        }
        keyOff(channel, pitch, velocity) {
            this.applied.push([currentFrame, 'keyOff', channel, pitch, velocity]);
            return super.keyOff(channel, pitch, velocity);
        }
        process(inputs, outputs, parameters) {
            this.blocks++;
            const active = super.process(inputs, outputs, parameters);
            if (currentFrame === ${lastBlock}) {
                this.port.postMessage({
                    type: 'faust-test-final-block',
                    frames: currentFrame,
                    blockSize: outputs[0][0].length,
                    processedBlocks: this.blocks,
                    admission: this.admission,
                    applied: this.applied,
                    plotted: this.plotted,
                    voices: this.voices,
                    effect: this.effect,
                });
            }
            return active;
        }
    });
};
                `,
                        ],
                        { type: 'text/javascript' }
                    )
                );
                try {
                    await ctx.audioWorklet.addModule(url);
                } finally {
                    URL.revokeObjectURL(url);
                }
            }

            async function render(frames: number, notes: readonly Note[]) {
                const ctx = new OfflineAudioContext(2, frames, sampleRate);
                await addProcessorObserver(ctx);
                const final = Promise.withResolvers<object>();
                const strategy = await createFaustStrategy({
                    ctx,
                    device: {
                        id: 'rhodes-timing',
                        name: 'Rhodes',
                        type: 'faust-rhodes',
                        bypassed: false,
                        parameterValues: {},
                    },
                    createFaustDevice: (input) =>
                        createFaustDevice({
                            ...input,
                            compileFaustDSP,
                            createFaustNode: async (id, target) => {
                                const node = await createFaustNode(id, target);
                                if (!(node instanceof AudioWorkletNode)) {
                                    throw new TypeError(
                                        'The production Faust instrument must be a real AudioWorkletNode'
                                    );
                                }
                                node.port.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
                                    if (
                                        typeof data === 'object' &&
                                        data !== null &&
                                        'type' in data &&
                                        data.type === 'faust-test-final-block'
                                    ) {
                                        final.resolve(data);
                                    }
                                });
                                node.setPlotHandler(() => undefined);
                                return node;
                            },
                        }),
                    isFaustInstrument: isFaustInstrumentModule,
                });
                if (!strategy.acceptsNotes) {
                    throw new Error('The registered Rhodes must accept notes');
                }
                try {
                    strategy.node.outputNode.connect(ctx.destination);
                    for (const [sampleFrame, type, channel, noteOrPad, velocity] of notes) {
                        if (type === 'keyOn') {
                            strategy.noteOn({ sampleFrame, channel, noteOrPad, velocity });
                        } else {
                            strategy.noteOff({ sampleFrame, channel, noteOrPad });
                        }
                    }
                    const runtimeFailures = strategy.runtimeFailure ? [strategy.runtimeFailure] : [];
                    const audio = await renderInSegments({
                        offlineCtx: ctx,
                        durationSeconds: frames / sampleRate,
                        timeoutMs: 20_000,
                        runtimeFailures,
                    });
                    const observation = await final.promise;
                    return { observation, audio };
                } finally {
                    strategy.destroy();
                }
            }

            async function replay(frames: number, recipe: readonly Note[]) {
                const dsp = await generator.createOfflineProcessor(sampleRate, quantum, 8);
                if (dsp.getNumInputs() !== 0 || dsp.getNumOutputs() !== 2) {
                    throw new Error('Expected a stereo instrument with no input');
                }
                const channels = [new Float32Array(frames), new Float32Array(frames)];
                const block = [new Float32Array(quantum), new Float32Array(quantum)];
                dsp.start();
                let next = 0;
                try {
                    for (let frame = 0; frame < frames; frame += quantum) {
                        while (recipe[next]?.[0] === frame) {
                            const [, type, channel, pitch, velocity] = recipe[next++];
                            dsp[type](channel, pitch, velocity);
                        }
                        dsp.compute([], block);
                        for (let channel = 0; channel < channels.length; channel++) {
                            channels[channel].set(block[channel].subarray(0, frames - frame), frame);
                        }
                    }
                    if (next !== recipe.length) {
                        throw new Error('Reference did not consume every expected note');
                    }
                    return channels;
                } finally {
                    dsp.destroy();
                }
            }

            function compare(actual: Float32Array, expected: Float32Array, from = 0, to = actual.length) {
                if (actual.length !== expected.length) {
                    throw new Error('The rendered and replay PCM lengths differ');
                }
                let maxAbs = 0;
                let changed = 0;
                let sumSquares = 0;
                let firstDifferingFrame: number | null = null;
                for (let frame = from; frame < to; frame++) {
                    const delta = Math.abs(actual[frame] - expected[frame]);
                    if (!Number.isFinite(delta)) {
                        throw new TypeError(`Non-finite PCM at frame ${frame}`);
                    }
                    if (delta !== 0) {
                        firstDifferingFrame ??= frame;
                        changed++;
                    }
                    maxAbs = Math.max(maxAbs, delta);
                    sumSquares += delta * delta;
                }
                return { from, to, maxAbs, changed, firstDifferingFrame, rms: Math.sqrt(sumSquares / (to - from)) };
            }

            async function pcmHash(samples: Float32Array): Promise<string> {
                const bytes = await crypto.subtle.digest('SHA-256', new Float32Array(samples));
                return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
            }

            async function measure(frames: number, notes: readonly Note[], expectedNotes: readonly Note[]) {
                const { observation, audio } = await render(frames, notes);
                const reference = await replay(frames, expectedNotes);
                const actual = [audio.getChannelData(0), audio.getChannelData(1)];
                return {
                    observation,
                    shape: { frames: audio.length, sampleRate: audio.sampleRate, channels: audio.numberOfChannels },
                    comparisons: actual.map((samples, channel) => compare(samples, reference[channel])),
                    hashes: {
                        actual: await Promise.all(actual.map(pcmHash)),
                        reference: await Promise.all(reference.map(pcmHash)),
                    },
                };
            }

            const main = await measure(mainLength, requests, intended);
            const edges = await measure(shortLength, edgeRequests, edgeIntended);
            const full = await replay(mainLength, intended);
            const omitted = await replay(mainLength, intended.slice(0, -1));
            const finalRelease = intended.at(-1)?.[0];
            if (finalRelease === undefined) {
                throw new Error('Fixture lacks the final release');
            }
            const settledTail = finalRelease + 33_600;
            const omission = {
                release: full.map((samples, channel) => compare(samples, omitted[channel], finalRelease, settledTail)),
                tail: full.map((samples, channel) => compare(samples, omitted[channel], settledTail)),
            };
            return { compilerVersion: compiler.version(), main, edges, omission };
        },
        { sampleRate, quantum, mainLength, requests, intended, shortLength, edgeRequests, edgeIntended }
    );
    const packageJson: unknown = JSON.parse(readFileSync('node_modules/@grame/faustwasm/package.json', 'utf8'));
    if (
        typeof packageJson !== 'object' ||
        packageJson === null ||
        !('version' in packageJson) ||
        typeof packageJson.version !== 'string'
    ) {
        throw new TypeError('The installed FaustWasm package must declare its version');
    }
    await testInfo.attach('offline-faust-render', {
        body: JSON.stringify({ chromium: browser.version(), faustwasm: packageJson.version, ...result }, null, 2),
        contentType: 'application/json',
    });

    for (const [witness, frames, events] of [
        [result.main, mainLength, intended],
        [result.edges, shortLength, edgeIntended],
    ] as const) {
        expect(witness.shape).toEqual({ frames, sampleRate, channels: 2 });
        expect(witness.observation).toMatchObject({
            admission: { frame: 0, processedBlocks: 0 },
            frames: Math.floor((frames - 1) / quantum) * quantum,
            processedBlocks: Math.ceil(frames / quantum),
            blockSize: quantum,
            voices: 8,
            effect: false,
            applied: events,
            plotted: events,
        });
        expect(witness.comparisons.map((comparison) => comparison.changed)).toEqual([0, 0]);
        expect(witness.hashes.actual).toEqual(witness.hashes.reference);
    }
    for (const channel of [0, 1]) {
        expect(result.omission.release[channel].changed).toBeGreaterThan(0);
        expect(result.omission.tail[channel].changed).toBeGreaterThan(0);
    }
});
