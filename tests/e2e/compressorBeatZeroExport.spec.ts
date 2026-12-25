import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

/**
 * Issue #9131: Web Audio offline exports with an active built-in Compressor or
 * Limiter must not start with Chromium/Blink's DynamicsCompressorKernel::Reset()
 * startup dip at beat 0.
 *
 * At 48 kHz, comparing the first five 1,000-sample blocks (~0–104 ms) against
 * an identical export without the dynamics device proves the -6.6 dB (up to
 * -20 dB at fast attack / slow release) startup dip is eliminated across both
 * full mixdown (`renderOffline`) and stem export (`exportStems`).
 */

const SAMPLE_RATE = 48_000;
const BLOCK_SIZE = 1_000;
const BLOCK_COUNT = 5;
const MAX_BLOCK_DIFF_DB = 0.05;

type RenderRoute = 'mixdown' | 'stems';

type DeviceCase = {
    name: string;
    deviceType: 'builtin-compressor' | 'builtin-limiter';
    parameterValues: Record<string, number>;
    toneAmplitude: number;
};

const CASES: readonly DeviceCase[] = [
    {
        name: 'compressor neutral auto-makeup off (10 ms / 100 ms)',
        deviceType: 'builtin-compressor',
        parameterValues: {
            'comp-threshold': 0,
            'comp-ratio': 1,
            'comp-knee': 0,
            'comp-makeup': 0,
            'comp-attack': 10,
            'comp-release': 100,
            'comp-auto-makeup': 0,
        },
        toneAmplitude: 0.5,
    },
    {
        name: 'compressor neutral auto-makeup on (10 ms / 100 ms)',
        deviceType: 'builtin-compressor',
        parameterValues: {
            'comp-threshold': 0,
            'comp-ratio': 1,
            'comp-knee': 0,
            'comp-makeup': 0,
            'comp-attack': 10,
            'comp-release': 100,
            'comp-auto-makeup': 1,
        },
        toneAmplitude: 0.5,
    },
    {
        name: 'compressor neutral auto-makeup off (0.1 ms / 1000 ms)',
        deviceType: 'builtin-compressor',
        parameterValues: {
            'comp-threshold': 0,
            'comp-ratio': 1,
            'comp-knee': 0,
            'comp-makeup': 0,
            'comp-attack': 0.1,
            'comp-release': 1_000,
            'comp-auto-makeup': 0,
        },
        toneAmplitude: 0.5,
    },
    {
        name: 'compressor neutral auto-makeup on (0.1 ms / 1000 ms)',
        deviceType: 'builtin-compressor',
        parameterValues: {
            'comp-threshold': 0,
            'comp-ratio': 1,
            'comp-knee': 0,
            'comp-makeup': 0,
            'comp-attack': 0.1,
            'comp-release': 1_000,
            'comp-auto-makeup': 1,
        },
        toneAmplitude: 0.5,
    },
    {
        name: 'limiter below threshold auto-makeup off',
        deviceType: 'builtin-limiter',
        parameterValues: {
            'lim-threshold': 0,
            'lim-ceiling': 0,
            'lim-release': 100,
            'lim-auto-makeup': 0,
        },
        toneAmplitude: 0.25,
    },
    {
        name: 'limiter below threshold auto-makeup on',
        deviceType: 'builtin-limiter',
        parameterValues: {
            'lim-threshold': 0,
            'lim-ceiling': 0,
            'lim-release': 100,
            'lim-auto-makeup': 1,
        },
        toneAmplitude: 0.25,
    },
];

for (const route of ['mixdown', 'stems'] as const satisfies readonly RenderRoute[]) {
    test(`dynamics devices match unity at beat 0 on ${route} export`, async ({ page }, testInfo) => {
        test.setTimeout(180_000);
        await setupWorkspace(page);
        await launch_new_project(page);

        const results = await page.evaluate(
            async ({ commandUrl, audioUrl, route, sampleRate, blockSize, blockCount, cases }) => {
                const command: typeof import('../../src/modules/Command/useCases') = await import(commandUrl);
                const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(audioUrl);
                if (typeof OfflineAudioContext !== 'function') {
                    throw new TypeError('This test requires real Web Audio OfflineAudioContext');
                }

                await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });

                function blockRmsDb(buffer: AudioBuffer): number[] {
                    const samples = buffer.getChannelData(0);
                    const values: number[] = [];
                    for (let block = 0; block < blockCount; block++) {
                        const start = block * blockSize;
                        let sum = 0;
                        for (let i = start; i < start + blockSize; i++) {
                            const s = samples[i] ?? 0;
                            sum += s * s;
                        }
                        const rms = Math.sqrt(sum / blockSize);
                        values.push(rms > 0 ? 20 * Math.log10(rms) : Number.NEGATIVE_INFINITY);
                    }
                    return values;
                }

                async function renderTrack(trackId: string): Promise<AudioBuffer> {
                    const options = { durationBeats: 2, sampleRate, tailSeconds: 0 };
                    let buffer: AudioBuffer | undefined;
                    if (route === 'mixdown') {
                        buffer = await audio.renderOffline(options);
                    } else {
                        buffer = (await audio.exportStems(options)).get(trackId);
                    }
                    if (!buffer) {
                        throw new Error(`No buffer returned for ${route}`);
                    }
                    return buffer;
                }

                const rows: {
                    name: string;
                    diffsDb: number[];
                    maxAbsDiffDb: number;
                    baselineDb: number[];
                    deviceDb: number[];
                }[] = [];

                for (const deviceCase of cases) {
                    const trackId = crypto.randomUUID();
                    const deviceId = crypto.randomUUID();
                    await command.executeAppAction({
                        type: 'addTrack',
                        payload: { id: trackId, name: deviceCase.name, kind: 'audio' },
                    });

                    const toneLength = sampleRate;
                    const tone = new AudioBuffer({ numberOfChannels: 2, length: toneLength, sampleRate });
                    for (let ch = 0; ch < 2; ch++) {
                        const data = tone.getChannelData(ch);
                        for (let frame = 0; frame < toneLength; frame++) {
                            data[frame] = deviceCase.toneAmplitude * Math.sin((2 * Math.PI * 440 * frame) / sampleRate);
                        }
                    }
                    const audioBufferId = audio.cacheAudioBuffer({ buffer: tone });
                    await command.executeAppAction({
                        type: 'addClip',
                        payload: {
                            trackId,
                            name: '440 Hz tone',
                            startBeat: 0,
                            endBeat: 2,
                            type: 'audio',
                            audioBufferId,
                        },
                    });

                    const baselineDb = blockRmsDb(await renderTrack(trackId));

                    await command.executeAppAction({
                        type: 'addDevice',
                        payload: { trackId, deviceId, deviceType: deviceCase.deviceType },
                    });
                    for (const [paramId, value] of Object.entries(deviceCase.parameterValues)) {
                        await command.executeAppAction({
                            type: 'setDeviceParameter',
                            payload: {
                                deviceId,
                                paramId,
                                value,
                                automationRecordingPolicy: 'suppressed',
                            },
                        });
                    }

                    const deviceDb = blockRmsDb(await renderTrack(trackId));
                    const diffsDb = deviceDb.map((value, i) => value - baselineDb[i]);
                    const maxAbsDiffDb = Math.max(...diffsDb.map((d) => Math.abs(d)));
                    rows.push({ name: deviceCase.name, diffsDb, maxAbsDiffDb, baselineDb, deviceDb });

                    await command.executeAppAction({ type: 'removeTrack', payload: { trackId } });
                }

                return rows;
            },
            {
                commandUrl: '/src/modules/Command/useCases/index.ts',
                audioUrl: '/src/modules/AudioEngine/useCases/index.ts',
                route,
                sampleRate: SAMPLE_RATE,
                blockSize: BLOCK_SIZE,
                blockCount: BLOCK_COUNT,
                cases: CASES,
            }
        );

        await testInfo.attach(`beat-zero-metrics-${route}`, {
            body: JSON.stringify(results, null, 2),
            contentType: 'application/json',
        });

        for (const row of results) {
            expect(row.maxAbsDiffDb, `${route} / ${row.name}: diffsDb=${JSON.stringify(row.diffsDb)}`).toBeLessThan(
                MAX_BLOCK_DIFF_DB
            );
        }
    });
}
