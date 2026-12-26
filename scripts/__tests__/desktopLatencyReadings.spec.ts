import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it } from 'vitest';

import { notRunningEngineRtDiagnostics } from '../../src/modules/AudioEngine/models/EngineRtDiagnostics.ts';
import {
    computeCounterDeltas,
    computeGaugeReadings,
    decideVerdict,
    describeAudibleFloor,
    findAppPageTarget,
    findQuarantineReason,
    GAUGE_NAMES,
    hasLivePluginOnTrack,
    isAudibleLatencyReading,
    isRunningEngineTitle,
    MONOTONIC_COUNTER_NAMES,
    parseArgs,
    parseEngineTitle,
    parseLatencyMs,
    parseMasterLevelDb,
    readStatusBarInDocument,
} from '../desktopLatencyReadings.ts';

const argv = (...flags: string[]): string[] => ['node', 'scripts/measureDesktopLatency.ts', ...flags];

const APP_URL_PREFIX = 'app://sourdaw/';

describe('parseArgs', () => {
    it('defaults the app path, the leg length and the record path', () => {
        expect(parseArgs(argv())).toEqual({
            appPath: 'release/desktop/mac-arm64/Sourdaw.app',
            seconds: 20,
            jsonPath: null,
        });
    });

    it('reads each flag', () => {
        expect(parseArgs(argv('--app', '/tmp/Other.app', '--seconds', '30', '--json', 'out.json'))).toEqual({
            appPath: '/tmp/Other.app',
            seconds: 30,
            jsonPath: 'out.json',
        });
    });

    it('refuses a leg shorter than the diagnostics poll can populate', () => {
        expect(() => parseArgs(argv('--seconds', '4'))).toThrow('at least 5');
    });

    it('refuses a non-numeric leg length instead of measuring for NaN seconds', () => {
        expect(() => parseArgs(argv('--seconds', 'twenty'))).toThrow('must be a number');
    });

    it('refuses a flag whose value is the next flag', () => {
        expect(() => parseArgs(argv('--json', '--seconds', '10'))).toThrow('--json needs a value');
    });
});

describe('findAppPageTarget', () => {
    it('returns the page target /json/list lists', () => {
        const list = [{ type: 'page', url: 'app://sourdaw/', title: 'Sourdaw' }];

        expect(findAppPageTarget(list, APP_URL_PREFIX)).toEqual({ url: 'app://sourdaw/', title: 'Sourdaw' });
    });

    it('refuses a page target whose document has not parsed yet', () => {
        const list = [{ type: 'page', url: 'app://sourdaw/', title: '' }];

        expect(findAppPageTarget(list, APP_URL_PREFIX)).toBeNull();
    });

    it('refuses a worker whose url happens to match the app, because it is not a page', () => {
        const list = [{ type: 'worker', url: 'app://sourdaw/assets/crdtWorker.js', title: 'crdtWorker.js' }];

        expect(findAppPageTarget(list, APP_URL_PREFIX)).toBeNull();
    });

    it('refuses a list that is not an array, and a list of non-object entries', () => {
        expect(findAppPageTarget('app://sourdaw/', APP_URL_PREFIX)).toBeNull();
        expect(findAppPageTarget([1, 'two', null], APP_URL_PREFIX)).toBeNull();
    });

    it('finds the page target in a mixed list where it is not first', () => {
        const list = [
            { type: 'worker', url: 'app://sourdaw/assets/crdtWorker.js', title: 'crdtWorker.js' },
            { type: 'page', url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools' },
            { type: 'page', url: 'app://sourdaw/', title: 'Sourdaw' },
        ];

        expect(findAppPageTarget(list, APP_URL_PREFIX)).toEqual({ url: 'app://sourdaw/', title: 'Sourdaw' });
    });
});

describe('parseLatencyMs', () => {
    it('reads the status bar reading the product writes', () => {
        expect(parseLatencyMs('12.3 ms')).toBe(12.3);
    });

    it('refuses anything that is not a millisecond reading', () => {
        expect(() => parseLatencyMs('12.3ms')).toThrow('not a "<n> ms" reading');
        expect(() => parseLatencyMs('n/a')).toThrow('not a "<n> ms" reading');
    });
});

describe('parseEngineTitle', () => {
    const running =
        'Engine: running · audio track strips: 1 · bus strips: 0 · missed render deadlines: 4 (12.5 ms)' +
        ' · engine-detected dropouts: 2';

    it('reads the state, the missed deadlines and the detected dropouts', () => {
        expect(parseEngineTitle(running)).toEqual({
            state: 'running',
            missedRenderDeadlines: { count: 4, ms: 12.5 },
            engineDetectedDropouts: 2,
        });
    });

    it('reports unavailable deadlines as absent rather than as zero missed deadlines', () => {
        const unavailable = 'Engine: running · missed render deadlines: unavailable · engine-detected dropouts: 0';

        expect(parseEngineTitle(unavailable).missedRenderDeadlines).toBeNull();
    });

    it('reports an absent diagnostics segment as absent, which the first tick has', () => {
        expect(parseEngineTitle('Engine: suspended')).toEqual({
            state: 'suspended',
            missedRenderDeadlines: null,
            engineDetectedDropouts: null,
        });
    });

    it('refuses a title that is not the engine dot', () => {
        expect(() => parseEngineTitle('Output latency 11.0 ms')).toThrow('does not start with "Engine: "');
    });
});

describe('isRunningEngineTitle', () => {
    // `useStatusBarMetrics.ts`'s `describeEngineIndicator` (#3706) names the
    // engine the dot describes; these are the exact titles it composes.
    it('accepts a healthy running native carrier', () => {
        expect(
            isRunningEngineTitle('Engine: native running · Web Audio: running · missed render deadlines: 0 (0.0 ms)')
        ).toBe(true);
    });

    it('accepts a running Web Audio carrier', () => {
        expect(isRunningEngineTitle('Engine: Web Audio running · missed render deadlines: 0 (0.0 ms)')).toBe(true);
    });

    it('refuses a running native carrier with an output stream fault', () => {
        expect(
            isRunningEngineTitle(
                'Engine: native running · native output stream fault: deviceDisconnected · Web Audio: running'
            )
        ).toBe(false);
    });

    it('refuses a native carrier with no diagnostics reading yet', () => {
        expect(isRunningEngineTitle('Engine: native (no reading yet) · Web Audio: running')).toBe(false);
    });

    it('refuses a stopped native carrier', () => {
        expect(isRunningEngineTitle('Engine: native stopped · Web Audio: running')).toBe(false);
    });

    it('refuses the pre-#3706 single-carrier vocabulary, which no current build writes', () => {
        expect(isRunningEngineTitle('Engine: running · missed render deadlines: 0 (0.0 ms)')).toBe(false);
    });
});

describe('isAudibleLatencyReading', () => {
    const nativeRunning = 'Engine: native running · Web Audio: running · missed render deadlines: 0 (0.0 ms)';
    const webAudioRunning = 'Engine: Web Audio running · missed render deadlines: 0 (0.0 ms)';
    const nativeTitle =
        'Output latency 10.7 ms = native engine buffer 10.7 ms + device 0.0 ms. ' +
        'Hardware output path only — excludes plug-in delay compensation.';
    const webAudioTitle =
        'Output latency 16.3 ms = context 5.3 ms + device 11.0 ms. ' +
        'Hardware output path only — excludes plug-in delay compensation.';

    it('refuses "n/a" under a native engine — the #4275 readout before the native figure lands', () => {
        expect(
            isAudibleLatencyReading({
                latencyText: 'n/a',
                latencyTitle:
                    'Native engine is the audible output; its output latency has not been published.' +
                    ' Web Audio figures would describe a path nobody hears.',
                engineTitle: nativeRunning,
            })
        ).toBe(false);
    });

    it('accepts a native-buffer figure under a native engine', () => {
        expect(
            isAudibleLatencyReading({ latencyText: '10.7 ms', latencyTitle: nativeTitle, engineTitle: nativeRunning })
        ).toBe(true);
    });

    it('refuses a Web Audio context figure under a native engine — the path nobody hears', () => {
        expect(
            isAudibleLatencyReading({ latencyText: '16.3 ms', latencyTitle: webAudioTitle, engineTitle: nativeRunning })
        ).toBe(false);
    });

    it('accepts the same Web Audio figure once Web Audio is the audible engine', () => {
        expect(
            isAudibleLatencyReading({
                latencyText: '16.3 ms',
                latencyTitle: webAudioTitle,
                engineTitle: webAudioRunning,
            })
        ).toBe(true);
    });
});

describe('parseMasterLevelDb', () => {
    it('reads a level', () => {
        expect(parseMasterLevelDb('-12.3 dB')).toBe(-12.3);
    });

    it('reads digital silence as negative infinity', () => {
        expect(parseMasterLevelDb('-∞ dB')).toBe(Number.NEGATIVE_INFINITY);
    });

    it('reads the true minus sign the meters write', () => {
        expect(parseMasterLevelDb('−12.3 dB')).toBe(-12.3);
        expect(parseMasterLevelDb('−∞ dB')).toBe(Number.NEGATIVE_INFINITY);
    });

    it('reads a missing meter tap as no reading at all, not as silence', () => {
        expect(parseMasterLevelDb('n/a')).toBeNull();
    });

    it('refuses text that is neither', () => {
        expect(() => parseMasterLevelDb('-12.3')).toThrow('not a level');
    });
});

describe('hasLivePluginOnTrack', () => {
    // #8234 projects a fresh project's Master strip live before any track is
    // added, so the harness's one plugin track makes the engine census report
    // two audio track strips with only the plugin's device instance ready.
    const freshProjectWithPlugin =
        'Engine: running · audio track strips: 2 · bus strips: 0 · sends: 0 · sidechains: 0' +
        ' · ready device instances: 1 (clap: 1) · pending device instances: 0';

    it("returns true when the fresh project's Master strip and plugin track are exactly two strips with one ready device", () => {
        expect(hasLivePluginOnTrack(freshProjectWithPlugin)).toBe(true);
    });

    it('returns false for the old one-strip title, because a fresh project now has its Master strip live', () => {
        expect(
            hasLivePluginOnTrack(
                'Engine: running · audio track strips: 1 · bus strips: 0 · sends: 0 · sidechains: 0' +
                    ' · ready device instances: 1 (clap: 1) · pending device instances: 0'
            )
        ).toBe(false);
    });

    it('returns false when no device instance is ready', () => {
        expect(hasLivePluginOnTrack('Engine: running · audio track strips: 2 · ready device instances: 0')).toBe(false);
    });

    it('does not read ten ready device instances as a match for one', () => {
        expect(hasLivePluginOnTrack('Engine: running · audio track strips: 2 · ready device instances: 10')).toBe(
            false
        );
    });

    it('does not read three audio track strips as a match for two', () => {
        expect(hasLivePluginOnTrack('Engine: running · audio track strips: 3 · ready device instances: 1')).toBe(false);
    });

    it('does not read twenty audio track strips as a match for two', () => {
        expect(hasLivePluginOnTrack('Engine: running · audio track strips: 20 · ready device instances: 1')).toBe(
            false
        );
    });

    it('returns false for an empty title', () => {
        expect(hasLivePluginOnTrack('')).toBe(false);
    });
});

const zeroedCounterDeltas = Object.fromEntries(MONOTONIC_COUNTER_NAMES.map((name) => [name, 0]));

describe('computeCounterDeltas', () => {
    it('subtracts the first reading from the last for every named monotonic counter', () => {
        expect(
            computeCounterDeltas(
                { captureBlocksDropped: 3, captureInputUnderruns: 1 },
                { captureBlocksDropped: 9, captureInputUnderruns: 1 }
            )
        ).toEqual({ ...zeroedCounterDeltas, captureBlocksDropped: 6, captureInputUnderruns: 0 });
    });

    it('treats a named counter absent from a reading as having started or ended at zero', () => {
        expect(computeCounterDeltas({}, { captureConsumerRefusals: 5 })).toEqual({
            ...zeroedCounterDeltas,
            captureConsumerRefusals: 5,
        });
    });

    it('ignores a key outside the named monotonic set, such as the inputLatencyFrames gauge', () => {
        expect(computeCounterDeltas({ inputLatencyFrames: 128 }, { inputLatencyFrames: 256 })).toEqual(
            zeroedCounterDeltas
        );
    });
});

const zeroedGaugeReadings = Object.fromEntries(GAUGE_NAMES.map((name) => [name, { first: 0, last: 0 }]));

describe('computeGaugeReadings', () => {
    it('records a gauge as its first and last reading rather than a difference', () => {
        expect(computeGaugeReadings({ inputLatencyFrames: 128 }, { inputLatencyFrames: 256 })).toEqual({
            ...zeroedGaugeReadings,
            inputLatencyFrames: { first: 128, last: 256 },
        });
    });

    it('treats a gauge absent from a reading as zero at that end', () => {
        expect(computeGaugeReadings({}, { inputLatencyFrames: 64 })).toEqual({
            ...zeroedGaugeReadings,
            inputLatencyFrames: { first: 0, last: 64 },
        });
    });

    it('records the output-device gauges as first/last readings alongside the capture gauge', () => {
        expect(
            computeGaugeReadings(
                { sampleRate: 48_000, outputBufferFrames: 512, outputPathFrames: 71 },
                { sampleRate: 48_000, outputBufferFrames: 256, outputPathFrames: 71 }
            )
        ).toEqual({
            ...zeroedGaugeReadings,
            sampleRate: { first: 48_000, last: 48_000 },
            outputBufferFrames: { first: 512, last: 256 },
            outputPathFrames: { first: 71, last: 71 },
        });
    });
});

describe('describeAudibleFloor', () => {
    it('names the floor decideVerdict judges against', () => {
        expect(describeAudibleFloor()).toBe('-40 dBFS');
    });
});

describe('MONOTONIC_COUNTER_NAMES and GAUGE_NAMES', () => {
    it('together name every numeric field engine_rt_diagnostics reports, so a field added later cannot fall through uncovered', () => {
        const { running, events, outputStreamFault, ...numericFields } = notRunningEngineRtDiagnostics;
        expect(running).toBe(false);
        expect(events).toEqual([]);
        expect(outputStreamFault).toBeNull();
        expect(new Set([...MONOTONIC_COUNTER_NAMES, ...GAUGE_NAMES])).toEqual(new Set(Object.keys(numericFields)));
    });
});

describe('decideVerdict', () => {
    const leg = (...levels: (number | null)[]) => ({
        samples: levels.map((masterLevelDb) => ({ masterLevelDb })),
    });

    it('measures when the plugin cleared the audible floor in either leg', () => {
        expect(decideVerdict([leg(-80, -70), leg(-80, -12.4)])).toBe('measured');
    });

    it('fails when a level sat exactly on the floor and never above it', () => {
        expect(decideVerdict([leg(-60, -40)])).toBe('failed');
    });

    it('fails when the meter was never tapped, because n/a is not an audible level', () => {
        expect(decideVerdict([leg(null, null), leg(null)])).toBe('failed');
    });

    it('fails on digital silence', () => {
        expect(decideVerdict([leg(Number.NEGATIVE_INFINITY)])).toBe('failed');
    });

    it('fails when no leg carries a sample', () => {
        expect(decideVerdict([])).toBe('failed');
    });
});

describe('findQuarantineReason', () => {
    const harnessPath = '/Users/musician/Library/Audio/Plug-Ins/CLAP/Sourdaw Harness/Sourdaw Harness Tone.clap';

    it('returns the reason for the entry whose path matches', () => {
        const entries = [
            { path: '/other/plugin.clap', reason: 'helper crashed' },
            { path: harnessPath, reason: 'scan timed out' },
        ];

        expect(findQuarantineReason(entries, harnessPath)).toBe('scan timed out');
    });

    it('returns null when no entry matches the target path', () => {
        expect(
            findQuarantineReason([{ path: '/other/plugin.clap', reason: 'helper crashed' }], harnessPath)
        ).toBeNull();
    });

    it('returns null for an empty entry list', () => {
        expect(findQuarantineReason([], harnessPath)).toBeNull();
    });
});

describe('readStatusBarInDocument', () => {
    const SELECTOR = 'footer[aria-label="Application status"]';

    // Mirrors `StatusBar.tsx`'s real DOM shape: the audio key carries the engine title, rate and latency
    // and the output level are bare figures named by test id.
    const FOOTER_HTML = `
        <footer aria-label="Application status">
            <button title="Engine: running">Audio running</button>
            <span data-testid="status-sample-rate">48 kHz</span>
            <span data-testid="status-latency" title="128 frames @ 48000Hz (native engine buffer)">2.7 ms</span>
            <div><span>Output</span><span data-testid="status-level">-12.4 dB</span></div>
        </footer>
    `;

    const NO_OUT_FOOTER_HTML = `
        <footer aria-label="Application status">
            <button title="Engine: running">Audio running</button>
            <span data-testid="status-sample-rate">48 kHz</span>
            <span data-testid="status-latency" title="128 frames @ 48000Hz (native engine buffer)">2.7 ms</span>
        </footer>
    `;

    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('reads the rate, the latency and the output level from the footer', () => {
        document.body.innerHTML = FOOTER_HTML;
        window.innerWidth = 1440;

        expect(readStatusBarInDocument({ selector: SELECTOR })).toEqual({
            sampleRateText: '48 kHz',
            latencyText: '2.7 ms',
            latencyTitle: '128 frames @ 48000Hz (native engine buffer)',
            engineTitle: 'Engine: running',
            masterLevelText: '-12.4 dB',
        });
    });

    it('names the readout a footer lacks', () => {
        document.body.innerHTML = NO_OUT_FOOTER_HTML;
        window.innerWidth = 1024;

        expect(() => readStatusBarInDocument({ selector: SELECTOR })).toThrow(
            'the status bar has no "status-level" readout'
        );
    });

    it('reads the level from the transport meter when the footer has none', () => {
        document.body.innerHTML = `
            <div role="group" aria-label="Output peak level">
                <div><span>Output</span><span>−6.8 dB</span></div>
                <div></div>
            </div>
            ${NO_OUT_FOOTER_HTML}
        `;

        expect(readStatusBarInDocument({ selector: SELECTOR }).masterLevelText).toBe('−6.8 dB');
    });

    it('refuses when the status bar is not in the document', () => {
        document.body.innerHTML = '';

        expect(() => readStatusBarInDocument({ selector: SELECTOR })).toThrow('the status bar is not in the document');
    });

    // The whole reason this function exists as one function rather than a
    // tested reference plus a hand-kept in-page copy: `desktopLatencyConnect.ts`
    // hands the function itself to `page.evaluate`, which serialises it by
    // `Function.prototype.toString()` and runs that text in a realm carrying
    // none of this module's imports, module-level constants, or sibling
    // functions. Running the serialised text here, in a `vm` context given
    // only `document`, `window`, `Error` and `HTMLElement` — the exact
    // identifiers the function's own doc comment claims are the whole
    // allowance — is what proves the function actually survives that trip
    // rather than merely reading as if it would.
    it("survives being serialised by source text and run in a context with none of this module's bindings", () => {
        document.body.innerHTML = FOOTER_HTML;
        window.innerWidth = 1440;

        const serialised = runInNewContext(`(${readStatusBarInDocument.toString()})`, {
            document,
            window,
            Error,
            HTMLElement,
        }) as typeof readStatusBarInDocument;

        expect(serialised({ selector: SELECTOR })).toEqual(readStatusBarInDocument({ selector: SELECTOR }));
    });

    // The success path above never reaches the missing-readout wording, so it
    // alone cannot catch a leak that only that branch takes — such as moving
    // the message into a `const` declared outside the function and referencing
    // it from inside: the reference resolves fine in this module (ordinary
    // closure), and the returned reading above never touches it. Running a
    // fixture that lacks a readout through the same serialised function forces
    // that branch to execute in the stripped realm.
    it('throws the identical missing-readout message whether serialised or called in this module', () => {
        document.body.innerHTML = NO_OUT_FOOTER_HTML;
        window.innerWidth = 1024;

        const serialised = runInNewContext(`(${readStatusBarInDocument.toString()})`, {
            document,
            window,
            Error,
            // A missing figure is refused with a TypeError, which the check below reads against this realm.
            TypeError,
            HTMLElement,
        }) as typeof readStatusBarInDocument;

        let direct: unknown;
        try {
            readStatusBarInDocument({ selector: SELECTOR });
        } catch (error) {
            direct = error;
        }
        let fromVm: unknown;
        try {
            serialised({ selector: SELECTOR });
        } catch (error) {
            fromVm = error;
        }

        expect(direct).toBeInstanceOf(Error);
        expect(fromVm).toBeInstanceOf(Error);
        expect((fromVm as Error).message).toBe((direct as Error).message);
    });
});
