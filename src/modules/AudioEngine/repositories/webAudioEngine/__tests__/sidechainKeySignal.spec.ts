import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';

import type { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';
import type { BuiltinDeviceNode, TrackChannelStrip } from '../../../models/AudioEngineState';
import type { createOfflineSidechainCompressor } from '../../devices/dynamics/createOfflineSidechainCompressor';
import type { prepareOfflineSidechainCompressor } from '../../devices/dynamics/prepareOfflineSidechainCompressor';
import type { connectOfflineSidechainRoutes } from '../../offlineRouting/connectOfflineSidechainRoutes';
import type { createSidechainRouting } from '../createSidechainRouting';

type SignalApi = {
    createSidechainRouting: typeof createSidechainRouting;
    createOfflineSidechainCompressor: typeof createOfflineSidechainCompressor;
    prepareOfflineSidechainCompressor: typeof prepareOfflineSidechainCompressor;
    connectOfflineSidechainRoutes: typeof connectOfflineSidechainRoutes;
    offlineDeterministicSum: typeof offlineDeterministicSum;
};

let browser: Browser | undefined;
let context: BrowserContext | undefined;
let page: Page | undefined;
let server: Server | undefined;
let browserAbsent = '';

async function bundleSignalApi(): Promise<string> {
    const exports = [
        ['createSidechainRouting', 'src/modules/AudioEngine/repositories/webAudioEngine/createSidechainRouting.ts'],
        [
            'createOfflineSidechainCompressor',
            'src/modules/AudioEngine/repositories/devices/dynamics/createOfflineSidechainCompressor.ts',
        ],
        [
            'prepareOfflineSidechainCompressor',
            'src/modules/AudioEngine/repositories/devices/dynamics/prepareOfflineSidechainCompressor.ts',
        ],
        [
            'connectOfflineSidechainRoutes',
            'src/modules/AudioEngine/repositories/offlineRouting/connectOfflineSidechainRoutes.ts',
        ],
        ['offlineDeterministicSum', 'src/utils/offlineDeterministicSum.ts'],
    ] as const;
    const contents = exports
        .map(([name, path]) => `export { ${name} } from ${JSON.stringify(resolve(path))};`)
        .join('\n');
    const script = `
        const { build } = await import('esbuild');
        const [contents, aliasRoot] = process.argv.slice(1);
        const result = await build({
            stdin: { contents, resolveDir: aliasRoot, loader: 'ts' },
            bundle: true, write: false, format: 'iife', globalName: '__sidechainSignal',
            platform: 'browser', alias: { '#': aliasRoot }, logLevel: 'silent',
        });
        process.stdout.write(JSON.stringify(result.outputFiles[0].text));
    `;
    const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--input-type=module', '--eval', script, contents, resolve('src')],
        { timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 1_048_576 }
    );
    const bundle: unknown = JSON.parse(stdout);
    if (typeof bundle !== 'string') {
        throw new TypeError('Sidechain signal bundle must be a string');
    }
    return bundle;
}

beforeAll(async () => {
    for (const channel of [undefined, 'chrome'] as const) {
        try {
            browser = await chromium.launch({ channel, timeout: 15_000 });
            break;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!/Executable doesn't exist at|Chromium distribution 'chrome' is not found/.test(message)) {
                throw error;
            }
            browserAbsent = message;
        }
    }
    if (!browser) {
        return;
    }

    const worklet = await readFile(resolve('public/audio/worklets/sidechain-compressor-processor.js'));
    const html = Buffer.from('<!doctype html><title>Sidechain signal</title>');
    const activeServer = createServer((req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Not found');
            return;
        }
        if (req.url === '/') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': html.byteLength });
            res.end(req.method === 'HEAD' ? undefined : html);
            return;
        }
        if (req.url === '/audio/worklets/sidechain-compressor-processor.js') {
            res.writeHead(200, {
                'content-type': 'application/javascript; charset=utf-8',
                'content-length': worklet.byteLength,
            });
            res.end(req.method === 'HEAD' ? undefined : worklet);
            return;
        }
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not found');
    });
    server = activeServer;
    await new Promise<void>((resolve, reject) => {
        activeServer.once('error', reject);
        activeServer.listen(0, '127.0.0.1', () => {
            activeServer.off('error', reject);
            resolve();
        });
    });
    const address = activeServer.address();
    if (!address || typeof address === 'string') {
        throw new Error('Sidechain signal server did not bind a loopback TCP port');
    }
    const origin = `http://127.0.0.1:${String(address.port)}`;

    context = await browser.newContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(`${origin}/`, { timeout: 10_000 });
    await page.addScriptTag({ content: await bundleSignalApi() });
}, 120_000);

afterAll(async () => {
    const activeContext = context;
    const activeBrowser = browser;
    const activeServer = server;
    page = undefined;
    context = undefined;
    browser = undefined;
    server = undefined;

    try {
        await activeContext?.close();
    } finally {
        try {
            await activeBrowser?.close();
        } finally {
            if (activeServer?.listening) {
                activeServer.closeAllConnections();
                await new Promise<void>((resolve, reject) => {
                    activeServer.close((error) => {
                        if (error) {
                            reject(error);
                            return;
                        }
                        resolve();
                    });
                });
            }
        }
    }
});

it('renders stock key ducking, recovery and isolation through live readiness and offline routing', async (test) => {
    if (!page) {
        test.skip(true, `No Chromium for the real sidechain PCM witness: ${browserAbsent}`);
        return;
    }

    const results = await page.evaluate(async () => {
        const api = (globalThis as unknown as { __sidechainSignal: SignalApi }).__sidechainSignal;
        const sampleRate = 48_000;
        const frames = sampleRate * 2;
        const keyDelaySeconds = 0.125;

        function makeStrip(ctx: OfflineAudioContext, trackId: string): TrackChannelStrip {
            return {
                trackId,
                preFaderTap: ctx.createGain(),
                gainNode: ctx.createGain(),
                faderNode: ctx.createGain(),
                vcaGainNode: ctx.createGain(),
                postFaderGain: ctx.createGain(),
                panNode: ctx.createStereoPanner(),
                panLawGain: ctx.createGain(),
                meterNode: null,
                analyserNode: ctx.createAnalyser(),
                carrierGate: ctx.createGain(),
                postFaderSendGate: ctx.createGain(),
                preFaderSendGate: ctx.createGain(),
                muted: false,
                nativeCarried: false,
                directOutputMuted: false,
                soloGated: false,
                soloed: false,
                deviceNodes: [],
                midiFxNodes: [],
                meterBuffer: new Float32Array(0),
            };
        }

        async function render(
            carrier: 'live' | 'offline',
            tap: 'pre-fader' | 'post-fader',
            programAmplitude: number
        ) {
            const ctx = new OfflineAudioContext(1, frames, sampleRate);
            const warnings: string[] = [];
            await api.prepareOfflineSidechainCompressor({
                offlineCtx: ctx,
                onWarning: (warning) => warnings.push(warning),
            });
            const detector = api.createOfflineSidechainCompressor(ctx);
            if (!(detector.inputNode instanceof AudioWorkletNode) || detector.inputNode.numberOfInputs !== 2) {
                throw new Error('Signal proof requires the shipped two-input stock worklet');
            }
            const ratio = detector.inputNode.parameters.get('ratio');
            const attack = detector.inputNode.parameters.get('attack');
            if (!ratio || !attack) {
                throw new Error('Stock worklet is missing its ratio or attack parameter');
            }
            ratio.value = 8;
            attack.value = 0.005;
            const key = makeStrip(ctx, 'key');
            // Zero fader/mute downstream of preFaderTap must not attenuate pre-fader keys,
            // while 0.5 fader must attenuate post-fader keys.
            key.faderNode.gain.value = tap === 'pre-fader' ? 0 : 0.5;
            key.preFaderTap.connect(key.faderNode);
            key.faderNode.connect(key.analyserNode);
            const target = makeStrip(ctx, 'program');
            const route = { sourceTrackId: 'key', targetTrackId: 'program', targetDeviceId: 'stock', tap };

            if (carrier === 'live') {
                const placeholder = ctx.createGain();
                const entry: BuiltinDeviceNode = {
                    deviceId: 'stock',
                    type: 'builtin-sidechain-compressor',
                    nodes: [placeholder],
                    inputNode: placeholder,
                    outputNode: placeholder,
                };
                target.deviceNodes.push(entry);
                const strips = new Map([
                    ['key', key],
                    ['program', target],
                ]);
                const routing = api.createSidechainRouting({
                    readContext: () => ctx,
                    isFallback: () => false,
                    readTrackStrip: (id) => strips.get(id),
                    mutateRuntimeGraph: (mutation) => {
                        mutation();
                    },
                });
                routing.wireRoute('key', 'program', 'stock', tap);
                routing.refreshAlignment(() => keyDelaySeconds);
                target.deviceNodes = [{ ...entry, ...detector }];
                routing.reconnectTrack('program', target);
            } else {
                api.connectOfflineSidechainRoutes({
                    offlineCtx: ctx,
                    connector: api.offlineDeterministicSum(ctx),
                    routes: [route],
                    trackStripsById: new Map([
                        ['key', { preFaderTap: key.preFaderTap, outputNode: key.analyserNode }],
                    ]),
                    deviceEntriesByTrack: new Map([
                        [
                            'program',
                            [{ deviceId: 'stock', deviceType: 'builtin-sidechain-compressor', node: detector }],
                        ],
                    ]),
                    keyDelaySecFor: () => keyDelaySeconds,
                });
            }

            function tone(frequency: number, amplitude: number, startFrame: number, endFrame: number) {
                const source = ctx.createBufferSource();
                const buffer = ctx.createBuffer(1, frames, sampleRate);
                const samples = buffer.getChannelData(0);
                for (let frame = startFrame; frame < endFrame; frame++) {
                    samples[frame] = amplitude * Math.sin((2 * Math.PI * frequency * frame) / sampleRate);
                }
                source.buffer = buffer;
                source.start(0);
                return source;
            }
            tone(110, programAmplitude, 0, frames).connect(detector.inputNode, 0, 0);
            tone(220, 0.8, 24_000, 48_000).connect(key.preFaderTap);
            detector.outputNode.connect(ctx.destination);
            const output = await ctx.startRendering();
            const samples = output.getChannelData(0);
            function rms(from: number, to: number) {
                let sum = 0;
                for (let frame = from; frame < to; frame++) {
                    sum += samples[frame]! ** 2;
                }
                return Math.sqrt(sum / (to - from));
            }
            let peak = 0;
            for (const sample of samples) {
                peak = Math.max(peak, Math.abs(sample));
            }
            return {
                carrier,
                tap,
                warnings,
                before: rms(12_000, 21_600),
                beforeArrival: rms(24_720, 29_520),
                during: rms(36_000, 45_600),
                after: rms(81_600, 91_200),
                peak,
            };
        }

        const results = [];
        for (const carrier of ['live', 'offline'] as const) {
            for (const tap of ['pre-fader', 'post-fader'] as const) {
                results.push({
                    tap,
                    program: await render(carrier, tap, 0.04),
                    keyOnly: await render(carrier, tap, 0),
                });
            }
        }
        return results;
    });

    for (const { tap, program, keyOnly } of results) {
        const diagnostic = JSON.stringify({ browser: browser?.version(), program, keyOnly });
        expect(program.warnings, diagnostic).toEqual([]);
        expect(keyOnly.warnings, diagnostic).toEqual([]);
        expect(program.before, diagnostic).toBeCloseTo(0.04 / Math.SQRT2, 4);
        expect(program.beforeArrival / program.before, diagnostic).toBeCloseTo(1, 3);
        expect(program.during / program.before, diagnostic).toBeLessThan(0.6);
        expect(program.during / program.before, diagnostic).toBeGreaterThan(0.1);
        const keyScale = tap === 'pre-fader' ? 1 : 0.5;
        const expectedGain = (0.1 / ((0.8 * keyScale) / Math.SQRT2)) ** (1 - 1 / 8);
        expect(program.during / program.before, diagnostic).toBeCloseTo(expectedGain, 1);
        expect(program.after / program.before, diagnostic).toBeCloseTo(1, 2);
        expect(keyOnly.peak, diagnostic).toBeLessThan(1e-7);
    }
}, 45_000);
