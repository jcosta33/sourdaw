import { type Page } from '@playwright/test';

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
        const sources: {
            source: AudioBufferSourceNode;
            side: 'baseline' | 'preview';
            stopCalls: number;
            ended: boolean;
        }[] = [];

        context.createBufferSource = new Proxy(originalFactory, {
            apply(factory, receiver, args) {
                const source = Reflect.apply(factory, receiver, args) as AudioBufferSourceNode;
                source.start = new Proxy(source.start, {
                    apply(start, node, args) {
                        let side: 'baseline' | 'preview';
                        if (source.buffer === baseline) {
                            side = 'baseline';
                        } else if (source.buffer === preview) {
                            side = 'preview';
                        } else {
                            return Reflect.apply(start, node, args);
                        }
                        if (args[2] !== undefined) {
                            throw new Error('The handoff control requires an undelimited retained source.');
                        }

                        // Only the exact retained sources loop, so unmount cannot race their natural end.
                        source.loop = true;
                        const record = { source, side, stopCalls: 0, ended: false };
                        source.addEventListener('ended', () => {
                            record.ended = true;
                        });
                        source.stop = new Proxy(source.stop, {
                            apply(stop, receiver, args) {
                                const result = Reflect.apply(stop, receiver, args);
                                record.stopCalls++;
                                return result;
                            },
                        });
                        const result = Reflect.apply(start, node, args);
                        sources.push(record);
                        return result;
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
