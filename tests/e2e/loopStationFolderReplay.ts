import { expect } from './e2eTest';

import type { DependencyToken } from '#/infra/di/DependencyToken';
import type { Page } from '@playwright/test';

type Launch = { frame: number; offset: number; buffer: AudioBuffer };
type ReplayWindow = Window & {
    __folderLoopStarts?: Launch[];
    __folderLoopMonitor?: { pcm: Float32Array; stamps: Int32Array };
};

export async function observeFolderLoopStarts(page: Page): Promise<void> {
    await page.evaluate(() => {
        const launches: Launch[] = [];
        (window as ReplayWindow).__folderLoopStarts = launches;
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args): void {
            Reflect.apply(start, this, args);
            const [when, offset = 0] = args;
            if (this.loop && this.buffer && when !== undefined) {
                launches.push({ frame: Math.round(when * this.context.sampleRate), offset, buffer: this.buffer });
            }
        };
    });
}

export async function observeFolderLoopMonitor(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const { getAudioContext }: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const { Container }: typeof import('../../src/infra/di/Container') = await import('/src/infra/di/Container.ts');
        const {
            AudioEngineInternalsToken,
        }: { AudioEngineInternalsToken: DependencyToken<{ readonly monitorDimNode: GainNode }> } =
            await import('/src/modules/AudioEngine/repositories/createWebAudioEngine.ts');
        const audioEngineInternals = Container.get(AudioEngineInternalsToken);
        const context = getAudioContext();
        const capacity = 2 ** 18;
        const monitor = {
            pcm: new Float32Array(new SharedArrayBuffer(capacity * 2 * Float32Array.BYTES_PER_ELEMENT)),
            stamps: new Int32Array(new SharedArrayBuffer((capacity + 1) * Int32Array.BYTES_PER_ELEMENT)),
        };
        const url = URL.createObjectURL(
            new Blob(
                [
                    `
            class FolderLoopMonitor extends AudioWorkletProcessor {
                constructor({ processorOptions }) {
                    super();
                    this.monitor = processorOptions;
                }
                process([input], [[silence]]) {
                    const { pcm, stamps } = this.monitor;
                    const capacity = stamps.length - 1;
                    for (let index = 0; index < silence.length; index++) {
                        const frame = currentFrame + index;
                        const slot = frame % capacity;
                        pcm[slot * 2] = input[0]?.[index] ?? 0;
                        pcm[slot * 2 + 1] = input[1]?.[index] ?? 0;
                        Atomics.store(stamps, slot + 1, frame + 1);
                    }
                    Atomics.store(stamps, 0, currentFrame + silence.length);
                    return true;
                }
            }
            registerProcessor('folder-loop-monitor', FolderLoopMonitor);
            `,
                ],
                { type: 'text/javascript' }
            )
        );
        try {
            await context.audioWorklet.addModule(url);
        } finally {
            URL.revokeObjectURL(url);
        }
        const tap = new AudioWorkletNode(context, 'folder-loop-monitor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            channelCount: 2,
            channelCountMode: 'explicit',
            processorOptions: monitor,
        });
        const silence = context.createGain();
        silence.gain.value = 0;
        audioEngineInternals.monitorDimNode.connect(tap);
        tap.connect(silence).connect(context.destination);
        (window as ReplayWindow).__folderLoopMonitor = monitor;
    });
}

export function countFolderLoopStarts(page: Page): Promise<number> {
    return page.evaluate(() => (window as ReplayWindow).__folderLoopStarts?.length ?? -1);
}

export async function readFolderLoopReplay(page: Page, launchIndex: number, bufferId: string) {
    await expect
        .poll(
            () =>
                page.evaluate((index) => {
                    const probe = window as ReplayWindow;
                    const launch = probe.__folderLoopStarts?.at(index);
                    const stamps = probe.__folderLoopMonitor?.stamps;
                    return !!launch && !!stamps && Atomics.load(stamps, 0) >= launch.frame + 2 * launch.buffer.length;
                }, launchIndex),
            { timeout: 10_000, message: 'Monitor rendered two complete periods of the clicked loop' }
        )
        .toBe(true);

    return page.evaluate(
        async ({ index, bufferId }) => {
            const probe = window as ReplayWindow;
            const launch = probe.__folderLoopStarts?.at(index);
            const monitor = probe.__folderLoopMonitor;
            if (!launch || !monitor) {
                throw new Error('Missing stopped-loop replay observation');
            }
            const { getCachedAudioBuffer }: typeof import('../../src/modules/AudioEngine/useCases') =
                await import('/src/modules/AudioEngine/useCases/index.ts');
            const { pcm, stamps } = monitor;
            const { buffer } = launch;
            const { length, sampleRate, numberOfChannels } = buffer;
            const passes = [launch.frame, launch.frame + length].map((startFrame) =>
                Array.from({ length: numberOfChannels }, (_, channel) => {
                    const expected = buffer.getChannelData(channel);
                    let referenceEnergy = 0;
                    let measuredEnergy = 0;
                    let product = 0;
                    let peak = 0;
                    for (let offset = 0; offset < length; offset++) {
                        const frame = startFrame + offset;
                        const slot = frame % (stamps.length - 1);
                        if (Atomics.load(stamps, slot + 1) !== frame + 1) {
                            throw new Error(`Missing monitor frame ${frame} in channel ${channel}`);
                        }
                        const reference = expected[offset];
                        const measured = pcm[slot * 2 + channel];
                        referenceEnergy += reference * reference;
                        measuredEnergy += measured * measured;
                        product += reference * measured;
                        peak = Math.max(peak, Math.abs(measured));
                    }
                    const gain = product / referenceEnergy;
                    return {
                        frames: length,
                        startFrame,
                        gain,
                        peak,
                        relativeError: Math.max(0, measuredEnergy - product * gain) / measuredEnergy,
                    };
                })
            );
            return {
                matchesCachedOwner: buffer === getCachedAudioBuffer({ bufferId }),
                offset: launch.offset,
                frames: length,
                sampleRate,
                numberOfChannels,
                passes,
            };
        },
        { index: launchIndex, bufferId }
    );
}
