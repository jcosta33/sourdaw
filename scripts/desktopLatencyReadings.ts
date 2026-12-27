/**
 * The pure half of `scripts/measureDesktopLatency.ts`: reading the packaged
 * app's own status-bar text back into numbers, and judging the run from them.
 *
 * Separate from the driver because these are the only parts a unit test can
 * reach. The driver launches a packaged Electron app and speaks the Chrome
 * DevTools Protocol to it; importing it into Vitest would drag Playwright in to
 * test string parsing. Everything here is a total function of its argument, so
 * the spec beside it can pin each readout the product actually writes.
 *
 * Every parser refuses text it does not recognise rather than returning a
 * plausible number. A harness that answers `0` for a readout it could not read
 * publishes a measurement of nothing.
 */

/** `electron-builder.yml` output for this machine's only packaged target. */
export const DEFAULT_APP_PATH = 'release/desktop/mac-arm64/Sourdaw.app';
const DEFAULT_SECONDS = 20;

/**
 * Fewer seconds than this cannot show a counter moving at all: the app polls
 * `engine_rt_diagnostics` once a second, so a shorter leg is a single reading
 * with a duration printed next to it.
 */
const MINIMUM_SECONDS = 5;

/**
 * The floor a signal has to clear to count as "the plugin reached the master".
 * A 440 Hz sine at any usable level sits far above it; digital silence and
 * meter noise sit far below. It is a sanity gate on the run rather than a mix
 * judgement, so it is deliberately generous.
 */
const AUDIBLE_FLOOR_DBFS = -40;

export type DesktopLatencyArgs = {
    appPath: string;
    seconds: number;
    jsonPath: string | null;
};

function readFlag(argv: readonly string[], flag: string): string | null {
    const index = argv.indexOf(flag);
    if (index === -1) {
        return null;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
        throw new Error(`${flag} needs a value`);
    }
    return value;
}

export function parseArgs(argv: readonly string[]): DesktopLatencyArgs {
    const seconds = readFlag(argv, '--seconds');
    if (seconds !== null && !/^\d+(?:\.\d+)?$/.test(seconds)) {
        throw new Error(`--seconds must be a number, got ${seconds}`);
    }
    const parsedSeconds = seconds === null ? DEFAULT_SECONDS : Number(seconds);
    if (parsedSeconds < MINIMUM_SECONDS) {
        throw new Error(`--seconds must be at least ${MINIMUM_SECONDS}, got ${parsedSeconds}`);
    }
    return {
        appPath: readFlag(argv, '--app') ?? DEFAULT_APP_PATH,
        seconds: parsedSeconds,
        jsonPath: readFlag(argv, '--json'),
    };
}

export type StatusBarReading = {
    sampleRateText: string;
    latencyText: string;
    latencyTitle: string;
    engineTitle: string;
    masterLevelText: string;
};

/**
 * Reads the status bar by structure rather than by class name: a readout is the
 * second of exactly two sibling spans whose first one is the label. Class names
 * on these elements are styling and change without notice; the label beside the
 * value is what the product means.
 *
 * `desktopLatencyConnect.ts`'s `readStatusBar` hands this exact function to
 * `page.evaluate`, which serialises it by its own source text
 * (`Function.prototype.toString()`) and runs that text inside the page — a
 * realm carrying none of this module's imports, module-level constants, or
 * sibling functions. This function must therefore be entirely self-contained:
 * every identifier it touches beyond its own parameter has to be a name the
 * target realm provides on its own — `document`, `window`, `Error` — never an
 * import, a `const` declared elsewhere in this module, or a call to another
 * function here. That is also why the missing-readout wording below is built
 * inline with a template literal instead of formatted from a shared constant:
 * there is nowhere outside this function's own body a shared value could
 * safely live and still survive the trip into the page. One function evaluated
 * in place cannot drift from a copy, because there is none.
 */
export function readStatusBarInDocument(input: { selector: string }): StatusBarReading {
    const footer = document.querySelector(input.selector);
    if (footer === null) {
        throw new Error('the status bar is not in the document');
    }
    const valueSpan = (label: string): HTMLElement => {
        for (const row of footer.querySelectorAll('div')) {
            const spans = row.querySelectorAll(':scope > span');
            const first = spans[0];
            const second = spans[1];
            if (spans.length === 2 && first?.textContent?.trim() === label && second instanceof HTMLElement) {
                return second;
            }
        }
        const hasMoreTrigger = footer.querySelector('button[aria-label="More application status"]') !== null;
        throw new Error(
            hasMoreTrigger
                ? `the status bar is in its compact layout at ${window.innerWidth} px; the "${label}" readout sits behind "More application status"`
                : `the status bar has no readout labelled "${label}"`
        );
    };
    const engineDot = footer.querySelector('[title^="Engine: "]');
    if (engineDot === null) {
        throw new Error('the status bar has no engine dot');
    }
    const latency = valueSpan('Latency');
    const latencyTitle = latency.querySelector('span[title]')?.getAttribute('title');
    if (latencyTitle === undefined || latencyTitle === null) {
        throw new Error('the Latency readout carries no title');
    }
    return {
        sampleRateText: valueSpan('Rate').textContent ?? '',
        latencyText: latency.textContent ?? '',
        latencyTitle,
        engineTitle: engineDot.getAttribute('title') ?? '',
        masterLevelText: valueSpan('Out').textContent ?? '',
    };
}

export type AppPageTarget = { url: string; title: string };

/**
 * The packaged Chromium's `/json/list` reports every DevTools target — pages,
 * workers, worklets — the instant each one is created, before its document has
 * necessarily parsed. A `page` target still carries `title: ""` until then, so
 * an empty title is not a malformed reading but the app's own signal that the
 * target is not ready yet. A worker or worklet can share the app's url (a
 * capture-context worklet, a scan-store worker) without ever being the page, so
 * `type` is checked first and rules those out before their `url` is read at
 * all.
 */
export function findAppPageTarget(list: unknown, urlPrefix: string): AppPageTarget | null {
    if (!Array.isArray(list)) {
        return null;
    }
    for (const entry of list) {
        if (typeof entry !== 'object' || entry === null) {
            continue;
        }
        const type: unknown = Reflect.get(entry, 'type');
        const url: unknown = Reflect.get(entry, 'url');
        const title: unknown = Reflect.get(entry, 'title');
        if (
            type === 'page' &&
            typeof url === 'string' &&
            url.startsWith(urlPrefix) &&
            typeof title === 'string' &&
            title.length > 0
        ) {
            return { url, title };
        }
    }
    return null;
}

/** `useStatusBarMetrics.ts`'s `describeOutputLatency` tick writes `${ms.toFixed(1)}ms`. Shared with `isAudibleLatencyReading`. */
const LATENCY_MS_PATTERN = /^(-?\d+(?:\.\d+)?)ms$/;

export function parseLatencyMs(text: string): number {
    const match = LATENCY_MS_PATTERN.exec(text.trim());
    if (match === null) {
        throw new Error(`the Latency readout said "${text}", which is not a "<n>ms" reading`);
    }
    return Number(match[1]);
}

export type EngineTitleReading = {
    state: string;
    /** Null when the app reports `unavailable` — there was no `playbackStats` to sample. */
    missedRenderDeadlines: { count: number; ms: number } | null;
    /** Null when the segment is absent, as it is on every tick before the app's first one-second diagnostics build. */
    engineDetectedDropouts: number | null;
};

/**
 * `useStatusBarMetrics.ts:59-67,262` composes the engine dot's title.
 *
 * `unavailable` deadlines are absent, never zero: the app prints that word when
 * there is no live `AudioContext.playbackStats` to sample, and reading it as
 * zero would report a clean audio thread nobody looked at.
 */
export function parseEngineTitle(title: string): EngineTitleReading {
    const state = /^Engine: ([^·]+)/.exec(title);
    if (state === null) {
        throw new Error(`the engine dot's title said "${title}", which does not start with "Engine: "`);
    }
    const missed = /· missed render deadlines: (\d+) \((-?\d+(?:\.\d+)?) ms\)/.exec(title);
    const dropouts = /· engine-detected dropouts: (\d+)/.exec(title);
    return {
        state: (state[1] ?? '').trim(),
        missedRenderDeadlines: missed === null ? null : { count: Number(missed[1]), ms: Number(missed[2]) },
        engineDetectedDropouts: dropouts === null ? null : Number(dropouts[1]),
    };
}

/**
 * Whether an engine-dot title describes a carrier that is running and
 * fault-free — the "running meter" the measurement gate waits for.
 *
 * The dot names the engine it describes (`Engine: native running …` while the
 * native session is the audible output, `Engine: Web Audio running …` while
 * Web Audio carries it), so both healthy titles count whichever side is
 * audible. A running native carrier can still carry an
 * `· native output stream fault: …` segment — running but degraded, which is
 * not a meter to measure against — and `stopped` and `(no reading yet)` say
 * so in their own text. The pre-#3706 single `Engine: running` prefix no
 * longer exists on any build this harness can face.
 */
export const isRunningEngineTitle = (title: string): boolean =>
    (title.startsWith('Engine: native running') || title.startsWith('Engine: Web Audio running')) &&
    !title.includes('output stream fault');

/**
 * Whether a status-bar reading's Latency figure is one this harness may
 * sample — not merely present, but describing the engine that is actually
 * audible.
 *
 * `useStatusBarMetrics.ts`'s `describeOutputLatency` follows the audible
 * carrier: while the native engine is audible it reports `n/a` until the
 * native session has published its own figure, refusing to substitute Web
 * Audio's context latency for a path nobody hears; once published, its
 * tooltip is built by `outputLatencyTitle('native engine buffer', …)`, so
 * `latencyTitle` contains "native engine buffer" only for that figure. A
 * `latencyText` that is not a `<n>ms` reading (`n/a` among them) is refused
 * outright. Under a native engine, a `<n>ms` reading is accepted only when
 * its title carries that "native engine buffer" marker — a Web Audio figure
 * describes the wrong engine even though it parses as a number, and sampling
 * it is exactly the #4275 defect this predicate exists to close. Under a Web
 * Audio engine, `describeOutputLatency`'s other branch is the only source of
 * a `<n>ms` reading, so any such reading is accepted.
 */
export function isAudibleLatencyReading(
    reading: Pick<StatusBarReading, 'latencyText' | 'latencyTitle' | 'engineTitle'>
): boolean {
    if (!LATENCY_MS_PATTERN.test(reading.latencyText.trim())) {
        return false;
    }
    if (reading.engineTitle.startsWith('Engine: native')) {
        return reading.latencyTitle.includes('native engine buffer');
    }
    return true;
}

/**
 * `useStatusBarMetrics.ts:275,279-283` writes `n/a`, `-∞ dB`, or `<n> dB`.
 *
 * `n/a` is not silence and must not be read as one: it means the engine has no
 * meter tap at all, so there is no level to compare against anything.
 */
export function parseMasterLevelDb(text: string): number | null {
    const trimmed = text.trim();
    if (trimmed === 'n/a') {
        return null;
    }
    if (trimmed === '-∞ dB') {
        return Number.NEGATIVE_INFINITY;
    }
    const match = /^(-?\d+(?:\.\d+)?) dB$/.exec(trimmed);
    if (match === null) {
        throw new Error(`the master level readout said "${text}", which is not a level`);
    }
    return Number(match[1]);
}

/**
 * `useStatusBarMetrics.ts:125,129` writes both segments into the same engine
 * dot title the "wait for a running meter" gate already reads. That gate
 * alone cannot tell an empty project from one carrying the loaded plugin — a
 * master meter worklet exists regardless — so this checks the exact
 * fresh-project baseline plus harness plugin census: two audio track strips
 * and one ready device instance.
 *
 * A fresh project now projects its Master strip live immediately (#8234), and
 * that strip is an audio track strip: after the harness loads its one plugin
 * track, the engine reports exactly two audio track strips with one ready
 * device instance. The old one-strip count described the pre-#8234 baseline.
 *
 * Matched with a trailing `(?!\d)` rather than a plain substring: "ready
 * device instances: 1" is itself a substring of "ready device instances: 10",
 * and "audio track strips: 2" of "audio track strips: 20"; a plain `includes`
 * would misread those as the fresh-project counts.
 */
export function hasLivePluginOnTrack(engineTitle: string): boolean {
    return /ready device instances: 1(?!\d)/.test(engineTitle) && /audio track strips: 2(?!\d)/.test(engineTitle);
}

export type EngineCounters = Readonly<Record<string, number>>;

/**
 * Every one of `engine_rt_diagnostics`'s cumulative-since-engine-start
 * counters this harness differences across a leg. Confirmed against
 * `EngineRtDiagnostics` in
 * `crates/sourdaw-native/src/commands/engine_diagnostics.rs` and its TS
 * mirror `src/modules/AudioEngine/models/EngineRtDiagnostics.ts` at this
 * head — every numeric field except the gauges named in `GAUGE_NAMES`,
 * which are deliberately excluded: each is a snapshot of current state —
 * fixed at open (`sampleRate`) or free to move with the device or capture
 * path between callbacks — never a running total, so differencing one would
 * read like a counter increment when it is really two unrelated snapshots.
 * `desktopLatencyReadings.spec.ts`'s
 * `MONOTONIC_COUNTER_NAMES ∪ GAUGE_NAMES` spec asserts this set against
 * `notRunningEngineRtDiagnostics`'s own numeric keys, so a field added to
 * either side later cannot fall through uncovered.
 */
export const MONOTONIC_COUNTER_NAMES = [
    'schedulerEventBufferOverflows',
    'arpeggiatorActiveNoteExhaustions',
    'effectIdCollisions',
    'unsupportedEffectAdditions',
    'unmappedSetParamCalls',
    'captureConsumerRefusals',
    'captureBlocksDropped',
    'captureInputUnderruns',
] as const;

/** `engine_rt_diagnostics`'s gauges — see `MONOTONIC_COUNTER_NAMES`. */
export const GAUGE_NAMES = ['inputLatencyFrames', 'sampleRate', 'outputBufferFrames', 'outputPathFrames'] as const;

/**
 * Only the named monotonic counters are differenced, never every numeric key
 * the payload happens to carry: a counter absent from one reading started or
 * ended at zero and is never dropped from the delta, but a gauge among the
 * payload's other keys must never be read as one.
 */
export function computeCounterDeltas(first: EngineCounters, last: EngineCounters): Record<string, number> {
    const deltas: Record<string, number> = {};
    for (const name of MONOTONIC_COUNTER_NAMES) {
        deltas[name] = (last[name] ?? 0) - (first[name] ?? 0);
    }
    return deltas;
}

/** A gauge's first and last reading, recorded rather than differenced — see `GAUGE_NAMES`. */
export function computeGaugeReadings(
    first: EngineCounters,
    last: EngineCounters
): Record<string, { first: number; last: number }> {
    const readings: Record<string, { first: number; last: number }> = {};
    for (const name of GAUGE_NAMES) {
        readings[name] = { first: first[name] ?? 0, last: last[name] ?? 0 };
    }
    return readings;
}

export type VerdictLeg = {
    samples: readonly { masterLevelDb: number | null }[];
};

export type Verdict = 'measured' | 'failed' | 'not-measured';

/**
 * The one outcome that invalidates the whole run: the plugin never reached the
 * master meter, so every other number in it describes a silent app.
 *
 * A `null` level is `n/a` — no meter tap — and can never count as audible. The
 * comparison is strictly above the floor, so a reading sitting exactly on it is
 * not audible either.
 */
export function decideVerdict(legs: readonly VerdictLeg[]): Verdict {
    const audible = legs.some((leg) =>
        leg.samples.some((sample) => sample.masterLevelDb !== null && sample.masterLevelDb > AUDIBLE_FLOOR_DBFS)
    );
    return audible ? 'measured' : 'failed';
}

/** Stated in the failure reason, so the record says what floor the run was judged against. */
export function describeAudibleFloor(): string {
    return `${String(AUDIBLE_FLOOR_DBFS)} dBFS`;
}

/** One row of the Preferences quarantine block: `path` is its text, `reason` its `title`. */
export type QuarantinedEntry = { path: string; reason: string };

/**
 * The quarantine block keys each entry by the scanner's own candidate path,
 * never a display name, so the harness plugin is matched by the same absolute
 * path `installHarnessPlugin.ts` already computes for the install check.
 */
export function findQuarantineReason(entries: readonly QuarantinedEntry[], targetPath: string): string | null {
    return entries.find((entry) => entry.path === targetPath)?.reason ?? null;
}
