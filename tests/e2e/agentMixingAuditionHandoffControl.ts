import { type Page } from '@playwright/test';

type TrackedSource = {
    source: AudioBufferSourceNode;
    side: 'baseline' | 'preview';
    stopCalls: number;
    ended: boolean;
};

export async function installAuditionHandoffControl(page: Page) {
    return page.evaluateHandle(async () => {
        const audio: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const probe = window.__sourdawAuditionProbeRuntime;
        if (probe === undefined) {
            throw new Error('Missing retained measured audition buffers.');
        }
        const baseline = probe.sideBuffer('baseline');
        const preview = probe.sideBuffer('preview');
        const context = audio.readAudioEngine().context;
        const originalFactory = context.createBufferSource;
        const sources: TrackedSource[] = [];

        context.createBufferSource = new Proxy(originalFactory, {
            apply(factory, receiver: unknown, factoryArgs: Parameters<typeof originalFactory>): AudioBufferSourceNode {
                const source = Reflect.apply(factory, receiver, factoryArgs) as AudioBufferSourceNode;
                source.start = new Proxy(source.start, {
                    apply(
                        start,
                        node: unknown,
                        startArgs: Parameters<AudioBufferSourceNode['start']>
                    ): undefined {
                        let side: 'baseline' | 'preview' | null = null;
                        if (source.buffer === baseline) {
                            side = 'baseline';
                        } else if (source.buffer === preview) {
                            side = 'preview';
                        }
                        if (side === null) {
                            Reflect.apply(start, node, startArgs);
                            return undefined;
                        }
                        if (startArgs[2] !== undefined) {
                            throw new Error('The handoff control requires an undelimited retained source.');
                        }
                        // Only the exact retained sources loop, so unmount cannot race their natural end.
                        source.loop = true;
                        const record: TrackedSource = { source, side, stopCalls: 0, ended: false };
                        source.addEventListener('ended', () => {
                            record.ended = true;
                        });
                        source.stop = new Proxy(source.stop, {
                            apply(
                                stop,
                                stopReceiver: unknown,
                                stopArgs: Parameters<AudioBufferSourceNode['stop']>
                            ): undefined {
                                Reflect.apply(stop, stopReceiver, stopArgs);
                                record.stopCalls += 1;
                                return undefined;
                            },
                        });
                        Reflect.apply(start, node, startArgs);
                        sources.push(record);
                        return undefined;
                    },
                });
                return source;
            },
        });

        return {
            snapshot: () => sources.map(({ side, stopCalls, ended }, id) => ({ id, side, stopCalls, ended })),
            close: () => {
                context.createBufferSource = originalFactory;
                for (const { source, ended } of sources) {
                    if (!ended) {
                        source.stop();
                    }
                    source.disconnect();
                }
            },
        };
    });
}
