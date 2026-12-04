import { execFile } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';

import { chromium, type Browser, type Page } from 'playwright';
import { beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { dbToGain, gainToDb } from '#/utils/audioLevelLaw';

// The mono-bass control high-passes the widener's side signal. Its contract is
// a Linkwitz-Riley crossover: −6 dB at the crossover, 24 dB/oct below it, and
// never a gain above 1. A mock graph cannot observe any of that, so these
// specs bundle the production factory with esbuild and render it in a real
// Chromium OfflineAudioContext, as the de-esser render specs do.

const SAMPLE_RATE = 48_000;
const FRAMES = SAMPLE_RATE;
/** Skip the first half of the render: the biquads have settled by then. */
const SETTLE_FRAMES = FRAMES / 2;
const SIDE_AMPLITUDE = 0.5;
const SETUP_BUDGET_MS = 90_000;
const RENDER_BUDGET_MS = 30_000;
/** Measurement tolerance on a steady-state single-bin read, in linear gain. */
const GAIN_TOLERANCE = 0.02;
const CROSSOVER_HZ = 110;

type PageWidener = {
    createStereoWidener: (ctx: BaseAudioContext) => { inputNode: AudioNode; outputNode: AudioNode };
    applyStereoWidenerParams: (device: object, params: Record<string, number>) => void;
    migrateStoredDeviceParameterValues: (deviceType: string, params: Record<string, number>) => Record<string, number>;
};

type ToneRender = { left: number[]; right: number[] };

type StereoPhase = 'side' | 'mid';

let pagePromise: Promise<Page | null> | null = null;
let launchFailure: string | null = null;

/** Playwright's own wording for a browser that is not installed here. */
const BROWSER_ABSENT = /Executable doesn't exist at|Chromium distribution 'chrome' is not found/;

function bundleCommand(): { file: string; args: string[] } {
    // Vitest runs from the repository root (`pnpm test:run`).
    const fromRoot = (...segments: string[]): string => resolvePath(process.cwd(), ...segments);
    const modulationRoot = ['src', 'modules', 'AudioEngine', 'repositories', 'devices', 'modulation'];
    const factoryEntry = fromRoot(...modulationRoot, 'createStereoWidener.ts');
    const paramsEntry = fromRoot(...modulationRoot, 'applyStereoWidenerParams.ts');
    const migrationEntry = fromRoot('src', 'modules', 'Arrangement', 'models', 'StoredDeviceParameterMigration.ts');
    const srcRoot = fromRoot('src');
    const script = `
        const { build } = await import('esbuild');
        const [factoryEntry, paramsEntry, migrationEntry, aliasRoot] = process.argv.slice(1);
        const bundled = await build({
            stdin: {
                contents:
                    'export { createStereoWidener } from ' + JSON.stringify(factoryEntry) + ';\\n' +
                    'export { applyStereoWidenerParams } from ' + JSON.stringify(paramsEntry) + ';\\n' +
                    'export { migrateStoredDeviceParameterValues } from ' + JSON.stringify(migrationEntry) + ';',
                resolveDir: aliasRoot,
                loader: 'ts',
            },
            bundle: true,
            write: false,
            format: 'iife',
            globalName: '__sourdawStereoWidener',
            alias: { '#': aliasRoot },
            platform: 'browser',
            logLevel: 'silent',
        });
        process.stdout.write(JSON.stringify(bundled.outputFiles[0].text));
    `;
    return {
        file: process.execPath,
        args: ['--input-type=module', '--eval', script, factoryEntry, paramsEntry, migrationEntry, srcRoot],
    };
}

/** Bundle in a child process: in-process esbuild refuses to run under vitest. */
function bundleWidenerSources(): Promise<string> {
    const command = bundleCommand();
    return new Promise((resolve, reject) => {
        execFile(
            command.file,
            command.args,
            { cwd: process.cwd(), encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' },
            (error, stdout) => {
                if (error) {
                    reject(new Error(`stereo widener bundle failed: ${error.message}`));
                    return;
                }
                const script: unknown = JSON.parse(stdout);
                if (typeof script !== 'string') {
                    reject(new Error('stereo widener bundle did not print a JSON-encoded script'));
                    return;
                }
                resolve(script);
            }
        );
    });
}

async function launchBrowser(): Promise<Browser | null> {
    const absent: string[] = [];
    for (const channel of [undefined, 'chrome'] as const) {
        try {
            return await (channel ? chromium.launch({ channel }) : chromium.launch());
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!BROWSER_ABSENT.test(message)) {
                throw error;
            }
            absent.push(message);
        }
    }
    launchFailure = absent.join(' | ');
    return null;
}

/** One page per file, prepared once; `null` carries the skip. */
function pageOnce(): Promise<Page | null> {
    pagePromise ??= (async () => {
        const browser = await launchBrowser();
        if (!browser) {
            return null;
        }
        const page = await browser.newPage();
        await page.goto('about:blank');
        await page.addScriptTag({ content: await bundleWidenerSources() });
        return page;
    })();
    return pagePromise;
}

/**
 * Render the real widener for a stereo tone: a side tone is L = +s, R = −s,
 * a mid tone is L = R = s. `stored` reads the params as a saved project's record,
 * through the same migration the track store applies, before the device is handed them.
 */
async function renderWidener(
    phase: StereoPhase,
    toneHz: number,
    params: Record<string, number>,
    stored = false
): Promise<ToneRender> {
    const page = await pageOnce();
    if (!page) {
        throw new Error(launchFailure ?? 'Chromium page unavailable');
    }
    return page.evaluate(
        async ({ phase, toneHz, params, stored, amplitude, sampleRate, frames }) => {
            const widener = (globalThis as unknown as { __sourdawStereoWidener: PageWidener }).__sourdawStereoWidener;
            const ctx = new OfflineAudioContext(2, frames, sampleRate);
            const device = widener.createStereoWidener(ctx);
            widener.applyStereoWidenerParams(
                device,
                stored ? widener.migrateStoredDeviceParameterValues('builtin-stereo-widener', params) : params
            );
            const source = ctx.createOscillator();
            source.type = 'sine';
            source.frequency.value = toneHz;
            const merger = ctx.createChannelMerger(2);
            const leftGain = ctx.createGain();
            leftGain.gain.value = amplitude;
            const rightGain = ctx.createGain();
            rightGain.gain.value = phase === 'side' ? -amplitude : amplitude;
            source.connect(leftGain);
            source.connect(rightGain);
            leftGain.connect(merger, 0, 0);
            rightGain.connect(merger, 0, 1);
            merger.connect(device.inputNode);
            device.outputNode.connect(ctx.destination);
            source.start(0);
            const rendered = await ctx.startRendering();
            return {
                left: Array.from(rendered.getChannelData(0)),
                right: Array.from(rendered.getChannelData(1)),
            };
        },
        { phase, toneHz, params, stored, amplitude: SIDE_AMPLITUDE, sampleRate: SAMPLE_RATE, frames: FRAMES }
    );
}

/** Single-bin DFT magnitude over the settled half; the factor 2 restores a sine's peak amplitude. */
function binMagnitude(signal: readonly number[], frequency: number): number {
    let real = 0;
    let imaginary = 0;
    for (let index = SETTLE_FRAMES; index < signal.length; index++) {
        const angle = (2 * Math.PI * frequency * index) / SAMPLE_RATE;
        real += signal[index]! * Math.cos(angle);
        imaginary -= signal[index]! * Math.sin(angle);
    }
    const count = signal.length - SETTLE_FRAMES;
    return (2 * Math.hypot(real, imaginary)) / count;
}

function sideOf(render: ToneRender): number[] {
    return render.left.map((left, index) => (left - render.right[index]!) / 2);
}

function midOf(render: ToneRender): number[] {
    return render.left.map((left, index) => (left + render.right[index]!) / 2);
}

/** Output side level relative to the input side amplitude, as a linear gain. */
async function sideGainAt(toneHz: number, params: Record<string, number>, stored = false): Promise<number> {
    const render = await renderWidener('side', toneHz, params, stored);
    return binMagnitude(sideOf(render), toneHz) / SIDE_AMPLITUDE;
}

function skipWithoutRender(ctx: TestContext): void {
    ctx.skip(true, `no Chromium for the real-render proof (playwright: ${launchFailure ?? 'unavailable'})`);
}

describe('createStereoWidener mono-bass crossover on a real render (#7555)', () => {
    beforeAll(async () => {
        await pageOnce();
    }, SETUP_BUDGET_MS);

    // Width 1, side 0 dB, mid 0 dB, mono-bass at the crossover, Steep Mono Bass on as a new device starts.
    const baseParams = {
        'width-mono-bass-steep': 1,
        'width-amount': 1,
        'width-mid': 0,
        'width-side': 0,
        'width-mono-bass': CROSSOVER_HZ,
    };

    it(
        'cuts a side tone at the crossover to half amplitude and never boosts it',
        async (ctx) => {
            if (!(await pageOnce())) {
                skipWithoutRender(ctx);
            }
            const gain = await sideGainAt(CROSSOVER_HZ, baseParams);
            // Both bounds: a muted side (gain 0) would pass an upper bound alone.
            expect(gain).toBeGreaterThanOrEqual(0.5 - GAIN_TOLERANCE);
            expect(gain).toBeLessThanOrEqual(0.5 + GAIN_TOLERANCE);
        },
        RENDER_BUDGET_MS
    );

    it(
        'attenuates a side tone one octave below the crossover by at least 20 dB',
        async (ctx) => {
            if (!(await pageOnce())) {
                skipWithoutRender(ctx);
            }
            const gain = await sideGainAt(CROSSOVER_HZ / 2, baseParams);
            expect(gainToDb(gain)).toBeLessThanOrEqual(-20);
        },
        RENDER_BUDGET_MS
    );

    it(
        'passes a side tone two octaves above the crossover within 0.5 dB of the width-scaled level',
        async (ctx) => {
            if (!(await pageOnce())) {
                skipWithoutRender(ctx);
            }
            const gain = await sideGainAt(CROSSOVER_HZ * 4, baseParams);
            expect(Math.abs(gainToDb(gain))).toBeLessThanOrEqual(0.5);
            const wide = await sideGainAt(CROSSOVER_HZ * 4, { ...baseParams, 'width-amount': 1.35 });
            expect(Math.abs(gainToDb(wide) - gainToDb(1.35))).toBeLessThanOrEqual(0.5);
        },
        RENDER_BUDGET_MS
    );

    it(
        'lowers side energy at 110 Hz at width 1.35 with mono-bass 120 Hz instead of raising it',
        async (ctx) => {
            if (!(await pageOnce())) {
                skipWithoutRender(ctx);
            }
            const gain = await sideGainAt(110, { ...baseParams, 'width-amount': 1.35, 'width-mono-bass': 120 });
            expect(gain).toBeLessThan(1);
        },
        RENDER_BUDGET_MS
    );

    // A saved widener has no Steep Mono Bass key: the track store reads it as off, the filter main always had.
    const storedParams = {
        'width-amount': 1,
        'width-mid': 0,
        'width-side': 0,
        'width-mono-bass': CROSSOVER_HZ,
    };

    it(
        'renders a saved widener without the switch as main did: 1.122 at the crossover',
        async (ctx) => {
            if (!(await pageOnce())) {
                skipWithoutRender(ctx);
            }
            const gain = await sideGainAt(CROSSOVER_HZ, storedParams, true);
            expect(gain).toBeCloseTo(1.122, 2);
        },
        RENDER_BUDGET_MS
    );

    it(
        'renders a saved widener without the switch as main did: -10.86 dB an octave below',
        async (ctx) => {
            if (!(await pageOnce())) {
                skipWithoutRender(ctx);
            }
            const gain = await sideGainAt(CROSSOVER_HZ / 2, storedParams, true);
            expect(Math.abs(gainToDb(gain) - -10.86)).toBeLessThanOrEqual(0.1);
        },
        RENDER_BUDGET_MS
    );

    it(
        'renders the legacy sound again when the switch is written off, and the steep one when written on',
        async (ctx) => {
            if (!(await pageOnce())) {
                skipWithoutRender(ctx);
            }
            const legacy = await sideGainAt(CROSSOVER_HZ, { ...baseParams, 'width-mono-bass-steep': 0 });
            const steep = await sideGainAt(CROSSOVER_HZ, baseParams);
            expect(legacy).toBeCloseTo(1.122, 2);
            expect(steep).toBeGreaterThanOrEqual(0.5 - GAIN_TOLERANCE);
            expect(steep).toBeLessThanOrEqual(0.5 + GAIN_TOLERANCE);
        },
        RENDER_BUDGET_MS
    );

    // `it.for` hands the test context as the second argument; `it.each` would pass none.
    it.for([60, 110, 1000, 8000])(
        'passes a %i Hz mid tone unchanged at width 1',
        { timeout: RENDER_BUDGET_MS },
        async (toneHz, ctx) => {
            if (!(await pageOnce())) {
                skipWithoutRender(ctx);
            }
            const render = await renderWidener('mid', toneHz, baseParams);
            expect(binMagnitude(midOf(render), toneHz) / SIDE_AMPLITUDE).toBeCloseTo(dbToGain(0), 2);
            expect(binMagnitude(sideOf(render), toneHz)).toBeLessThan(1e-4);
        }
    );
});
