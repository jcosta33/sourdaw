import { type RefObject, useEffect, useRef } from 'react';

import {
    collectAudioDeadlineEvidence,
    getEngineDiagnostics,
    getEngineHealth,
    getEngineState,
    getMasterPeakLevel,
    readNativeEngineStatus,
    readNativeOutputLatency,
    refreshEngineRtDiagnostics,
} from '#/modules/AudioEngine/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { createCpuAlert } from '../helpers/createCpuAlert';
import { createEngineWordHold } from '../helpers/createEngineWordHold';
import { describeEngineIndicator } from '../helpers/describeEngineIndicator';
import { getEngineLampClassName } from '../helpers/getEngineLampClassName';
import { writeCpuMeter, writeEngineWords, writeMemory, writeReadout } from '../helpers/statusBarWriters';
import { updateTextNode } from '../helpers/updateTextNode';

/**
 * Refs for DOM elements that StatusBar updates at animation-frame rate via direct mutation.
 * The hook registers an animation tick that writes to these refs every frame. The `card*` refs, the CPU
 * meter and the memory row live in the Audio status card and are null while it is closed.
 */
export type StatusBarMetricRefs = {
    cpuBar: RefObject<HTMLDivElement | null>;
    cpuText: RefObject<HTMLSpanElement | null>;
    cpuAlert: RefObject<HTMLSpanElement | null>;
    memContainer: RefObject<HTMLDivElement | null>;
    memText: RefObject<HTMLSpanElement | null>;
    sampleRate: RefObject<HTMLSpanElement | null>;
    cardSampleRate: RefObject<HTMLSpanElement | null>;
    latency: RefObject<HTMLSpanElement | null>;
    cardLatency: RefObject<HTMLSpanElement | null>;
    masterLevelBar: RefObject<HTMLDivElement | null>;
    masterLevelText: RefObject<HTMLSpanElement | null>;
    /** The audio key, which carries the engine tooltip. */
    engineState: RefObject<HTMLButtonElement | null>;
    engineLamp: RefObject<HTMLSpanElement | null>;
    engineWord: RefObject<HTMLSpanElement | null>;
    cardEngineWord: RefObject<HTMLSpanElement | null>;
    cardEngineHelp: RefObject<HTMLParagraphElement | null>;
};

/** Read by the tick as it stands: a subscription would render the footer on every transport change. */
const readIsPlaying = (): boolean => transportStore.value?.isPlaying === true;

type PaintEngineInput = Omit<Parameters<typeof describeEngineIndicator>[0], 'isPlaying'> & {
    refs: StatusBarMetricRefs;
    hold: ReturnType<typeof createEngineWordHold>;
    now: number;
};

/** The lamp, the word and the card's sentence, held back where a state passes on its own, and the tooltip. */
function paintEngine({ refs, hold, now, ...facts }: PaintEngineInput): void {
    const { nativeStatus, engineInfo } = facts;
    const isPlaying = readIsPlaying();
    const indicator = describeEngineIndicator({ ...facts, isPlaying });
    const native = nativeStatus.audibleCarrier ? { running: nativeStatus.diagnostics?.running ?? null } : null;
    const shown = hold({ indicator, native, webAudioState: engineInfo.state, isPlaying }, now);

    const lamp = refs.engineLamp.current;
    const lampClassName = getEngineLampClassName(shown.tone);
    if (lamp && lamp.className !== lampClassName) {
        lamp.className = lampClassName;
    }
    writeEngineWords([refs.engineWord.current, refs.cardEngineWord.current], refs.cardEngineHelp.current, shown);
    if (refs.engineState.current && refs.engineState.current.title !== indicator.title) {
        refs.engineState.current.title = indicator.title;
    }
}

type DescribeDropoutsInput = {
    playback: ReturnType<typeof getEngineDiagnostics>['playback'];
    health: ReturnType<typeof getEngineHealth>;
};

/**
 * The engine's two dropout signals, rendered into the engine-status tooltip.
 *
 * Both were computed and thrown away before this: `getEngineDiagnostics()` has
 * sampled `AudioContext.playbackStats` on every tick since it was written and
 * the tooltip only ever read `.graph`, and `getHealth()` had no production
 * reader at all. A dropout counter nobody can see is worth about as much as no
 * counter, so the pair is surfaced here.
 *
 * They count different things and must not be added together:
 *
 * - **Missed render deadlines** come from `AudioContext.playbackStats`. The
 *   output sink asked for frames the render thread had not produced, whatever
 *   the cause — DSP overrun, GC pause, a stalled worker. This is the broad
 *   signal, and `scripts/measureRenderDeadline.ts` is the harness that proves
 *   it actually fires. It reads `unavailable` in fallback mode, where there is
 *   no live `AudioContext` to sample.
 * - **Engine-detected dropouts** come from the worklet-side counters in
 *   `engine/dropoutCounter.ts`. Narrow by construction: today the only detector
 *   is Grand Boule's ring-buffer starvation, and it needs `SharedArrayBuffer`
 *   (so cross-origin isolation) to report anything at all. Non-zero is always a
 *   real problem; zero is not a clean bill of health.
 */
function describeDropouts({ playback, health }: DescribeDropoutsInput): string {
    if (!playback) {
        return ` · missed render deadlines: unavailable · engine-detected dropouts: ${String(health.dropouts.detectedUnderrunBlocks)}`;
    }
    const underrunMs = (playback.underrunDuration * 1000).toFixed(1);
    return (
        ` · missed render deadlines: ${String(playback.underrunEvents)} (${underrunMs} ms)` +
        ` · engine-detected dropouts: ${String(health.dropouts.detectedUnderrunBlocks)}`
    );
}

/**
 * The meter admits +Infinity samples, so a blown-up output reads as an infinite
 * peak. It prints as "+∞", the sibling of the "-∞" silence notation, because
 * "Infinity" overflows the readout box.
 */
function formatMasterLevelDb(level: number): string {
    if (Number.isNaN(level) || level <= 0) {
        return '-∞';
    }
    if (!Number.isFinite(level)) {
        return '+∞';
    }
    return (20 * Math.log10(level)).toFixed(1);
}

type DeadlineEvidence = ReturnType<typeof collectAudioDeadlineEvidence>;

/**
 * Readable labels for the four deadline-evidence categories, in the order
 * `AudioDeadlineEvidence` declares them.
 */
const DEADLINE_CATEGORY_LABELS: Array<{
    key: 'engineUnderruns' | 'nativeStreamFaults' | 'mainThreadLongTasks' | 'loopbackDiscontinuities';
    label: string;
}> = [
    { key: 'engineUnderruns', label: 'engine underruns' },
    { key: 'nativeStreamFaults', label: 'native stream faults' },
    { key: 'mainThreadLongTasks', label: 'main-thread long tasks' },
    { key: 'loopbackDiscontinuities', label: 'external loopback' },
];

/**
 * How many of the four deadline-evidence categories actually have a live
 * observer behind them right now, appended after the dropout counters.
 *
 * `collectAudioDeadlineEvidence()` reports each category as `unavailable`
 * rather than a synthetic zero when its platform has no observer for it —
 * a missing observer and a clean bill of health are different facts, and
 * folding the former into a count would erase that difference. This segment
 * preserves it: it names how much of the evidence is real coverage, and
 * lists which categories are not, instead of collapsing everything into one
 * number that would read as fully healthy either way.
 */
function describeDeadlineCoverage(evidence: DeadlineEvidence): string {
    const uncovered = DEADLINE_CATEGORY_LABELS.filter(({ key }) => evidence[key].coverage === 'unavailable');
    const observedCount = DEADLINE_CATEGORY_LABELS.length - uncovered.length;
    const summary = ` · deadline coverage: ${String(observedCount)}/${String(DEADLINE_CATEGORY_LABELS.length)} observed`;
    if (uncovered.length === 0) {
        return summary;
    }
    return `${summary}, uncovered: ${uncovered.map(({ label }) => label).join(', ')}`;
}

type DescribeOutputLatencyInput = {
    native: ReturnType<typeof readNativeOutputLatency>;
    nativeStatus: ReturnType<typeof readNativeEngineStatus>;
    engineInfo: ReturnType<typeof getEngineState>;
};

type OutputLatencyDescription = {
    /** Milliseconds, or `null` when the audible engine has published no figure. */
    outputLatencyMs: number | null;
    title: string;
};

/**
 * The output-latency tooltip's fixed shape: a total, split into the buffer
 * term (labeled per carrier — the native engine's own buffer, or Web Audio's
 * context) and the device term, with the standing caveat that this path
 * excludes plug-in delay compensation.
 */
function outputLatencyTitle(bufferLabel: string, bufferMs: number, deviceMs: number): string {
    const totalMs = bufferMs + deviceMs;
    return (
        `Output latency ${totalMs.toFixed(1)} ms` +
        ` = ${bufferLabel} ${bufferMs.toFixed(1)} ms` +
        ` + device ${deviceMs.toFixed(1)} ms.` +
        ' Hardware output path only — excludes plug-in delay compensation.'
    );
}

/**
 * The output-latency readout and its tooltip breakdown.
 *
 * The readout follows the audible carrier. When Web Audio carries the
 * monitor, its `baseLatency + outputLatency` sum is the delay the listener
 * hears, so it is the readout. When the native session carries the monitor,
 * Web Audio's context figures describe a path nobody is on: they are real
 * numbers about the wrong engine, and showing them while the native figure
 * has not landed would substitute a healthy context's latency for the
 * native engine's absent one — so the readout says n/a instead (#3706).
 */
function describeOutputLatency({
    native,
    nativeStatus,
    engineInfo,
}: DescribeOutputLatencyInput): OutputLatencyDescription {
    if (nativeStatus.audibleCarrier) {
        if (native) {
            const contextMs = native.contextSeconds * 1000;
            const deviceMs = native.deviceSeconds * 1000;
            return {
                outputLatencyMs: contextMs + deviceMs,
                title: outputLatencyTitle('native engine buffer', contextMs, deviceMs),
            };
        }
        return {
            outputLatencyMs: null,
            title:
                'Native engine is the audible output; its output latency has not been published.' +
                ' Web Audio figures would describe a path nobody hears.',
        };
    }
    const baseLatencyMs = engineInfo.baseLatency * 1000;
    const deviceLatencyMs = engineInfo.outputLatency * 1000;
    return {
        outputLatencyMs: baseLatencyMs + deviceLatencyMs,
        title: outputLatencyTitle('context', baseLatencyMs, deviceLatencyMs),
    };
}

/**
 * Drives StatusBar CPU / memory / latency / level meters at animation-frame rate
 * via direct DOM mutations (bypassing React renders for performance).
 */
export const useStatusBarMetrics = (refs: StatusBarMetricRefs): void => {
    const lastFrameRef = useRef(0);
    // §162.x — ring buffer for CPU samples. 30-entry Array.shift() on
    // every status-bar tick was O(n); fixed-size Float32Array + head
    // index gives O(1) push.
    const CPU_SAMPLE_WINDOW = 30;
    const cpuSamplesRef = useRef<Float32Array>(new Float32Array(CPU_SAMPLE_WINDOW));
    const cpuHeadRef = useRef(0);
    const cpuFilledRef = useRef(0);
    const idleDeadlineRef = useRef(-1);
    // The display's own cadence, approximated by the smallest recent
    // inter-tick interval; see the load estimate below for why a fixed
    // 60 Hz budget cannot be the reference.
    const FRAME_CADENCE_WINDOW = 30;
    const frameDeltasRef = useRef<Float32Array>(new Float32Array(FRAME_CADENCE_WINDOW));
    const frameDeltasHeadRef = useRef(0);
    const frameDeltasFilledRef = useRef(0);
    // False until the first idle callback proves the idle loop is being
    // serviced; frames observed before that say nothing about busyness.
    const hasSeenIdleSampleRef = useRef(false);
    const lastDiagnosticsAtRef = useRef(Number.NEGATIVE_INFINITY);
    const engineDiagnosticsTitleRef = useRef('');
    const cpuAlertRef = useRef(createCpuAlert());
    const engineHoldRef = useRef(createEngineWordHold());

    useEffect(() => {
        const animationId = `status-${crypto.randomUUID()}`;
        lastFrameRef.current = performance.now();

        // requestIdleCallback loop — measures how much idle time the browser has
        let idleId = 0;
        const scheduleIdle = (): void => {
            if (typeof requestIdleCallback === 'function') {
                idleId = requestIdleCallback((deadline) => {
                    idleDeadlineRef.current = deadline.timeRemaining();
                    scheduleIdle();
                });
            }
        };
        scheduleIdle();

        const tick = (frameTime: DOMHighResTimeStamp): void => {
            const now = performance.now();
            const frameDelta = now - lastFrameRef.current;
            lastFrameRef.current = now;

            const engineInfo = getEngineState();
            const masterLevel = getMasterPeakLevel(frameTime);
            if (now - lastDiagnosticsAtRef.current >= 1_000) {
                // The native engine publishes stream errors into a bounded ring
                // that only this command drains. Two callers share that drain
                // while a native session stands — this tick and the live
                // session's liveness watch (`watchNativeEngineLiveness.ts`) —
                // both through this same use case and into the one store it
                // publishes to, so neither loses events to the other. Without
                // at least one of them running, the ring fills once and every
                // later report is dropped at the push. Fire-and-forget:
                // the tick is synchronous and the payload is read from the
                // store.
                void refreshEngineRtDiagnostics();
                const diagnostics = getEngineDiagnostics();
                const health = getEngineHealth();
                const dropoutSummary = describeDropouts({ playback: diagnostics.playback, health });
                const deadlineCoverageSummary = describeDeadlineCoverage(collectAudioDeadlineEvidence());
                const deviceTypes = Object.entries(diagnostics.graph.deviceInstancesByType)
                    .map(([type, count]) => `${type}: ${String(count)}`)
                    .join(', ');
                const deviceTypeSummary = deviceTypes.length > 0 ? ` (${deviceTypes})` : '';
                engineDiagnosticsTitleRef.current =
                    ` · audio track strips: ${String(diagnostics.graph.trackStrips)}` +
                    ` · bus strips: ${String(diagnostics.graph.busStrips)}` +
                    ` · sends: ${String(diagnostics.graph.sends)}` +
                    ` · sidechains: ${String(diagnostics.graph.sidechains)}` +
                    ` · ready device instances: ${String(diagnostics.graph.deviceInstances)}${deviceTypeSummary}` +
                    ` · pending device instances: ${String(diagnostics.graph.pendingDeviceInstances)}` +
                    ` · failed device instances: ${String(diagnostics.graph.failedDeviceInstances)}` +
                    ` · device audio nodes: ${String(diagnostics.graph.deviceAudioNodes)}` +
                    ` · strip meter worklets: ${String(diagnostics.graph.stripMeterWorklets)}` +
                    ` · master meter worklets: ${String(diagnostics.graph.masterMeterWorklets)}` +
                    ` · adjustment-layer buses: ${String(diagnostics.graph.adjustmentLayerBuses)}` +
                    ` · tracked AudioScheduledSources: ${String(diagnostics.runtime.trackedAudioScheduledSources)}${dropoutSummary}${deadlineCoverageSummary}`;
                lastDiagnosticsAtRef.current = now;
            }

            // ── Main-thread load estimate ───────────────────────────────
            // A busyness estimate for the main thread, from two observables.
            // It is not CPU utilization and says nothing about the audio
            // thread; the engine dot owns audio health.
            //
            // - Idle occupancy. With a page that keeps requesting animation
            //   frames, W3C requestidlecallback bounds an idle period by the
            //   next frame — the 50 ms figure in the spec is a cap for
            //   otherwise unbounded idle periods, not a per-frame budget.
            //   `timeRemaining()` of the sample that landed in a frame,
            //   divided by that frame's own interval, is the idle share; its
            //   complement is the busy share. A frame in which no idle
            //   callback was dispatched had no idle time at all — full
            //   scheduling pressure for that frame. Before the first idle
            //   sample arrives the loop is unproven, and a missing sample
            //   means nothing.
            // - Frame overrun. Against the display's own cadence, not a fixed
            //   60 Hz budget: the smallest recent inter-tick interval
            //   approximates the refresh interval, so time above it is jank
            //   whether the display runs at 30, 60, or 120 Hz. A fixed budget
            //   here classified a normally paced 30 Hz display as fully
            //   loaded, and the old fixed 50 ms idle budget read an
            //   almost-idle 60 Hz UI as ~70% loaded purely from cadence.
            const deltas = frameDeltasRef.current;
            deltas[frameDeltasHeadRef.current] = frameDelta;
            frameDeltasHeadRef.current = (frameDeltasHeadRef.current + 1) % FRAME_CADENCE_WINDOW;
            if (frameDeltasFilledRef.current < FRAME_CADENCE_WINDOW) {
                frameDeltasFilledRef.current++;
            }
            let cadenceMs = frameDelta;
            for (let index = 0; index < frameDeltasFilledRef.current; index++) {
                const sample = deltas[index]!;
                if (sample > 0 && sample < cadenceMs) {
                    cadenceMs = sample;
                }
            }

            const frameOverrunMs = Math.max(0, frameDelta - cadenceMs);
            const overrunLoad = cadenceMs > 0 ? Math.min(100, (frameOverrunMs / cadenceMs) * 100) : 0;

            const deadline = idleDeadlineRef.current;
            idleDeadlineRef.current = -1; // consumed
            let idleLoad = 0;
            if (deadline >= 0) {
                hasSeenIdleSampleRef.current = true;
                const idleWindowMs = Math.max(frameDelta, 1);
                idleLoad = Math.min(100, Math.max(0, (1 - deadline / idleWindowMs) * 100));
            } else if (hasSeenIdleSampleRef.current) {
                idleLoad = 100;
            }

            const load = Math.max(overrunLoad, idleLoad);
            const samples = cpuSamplesRef.current;
            samples[cpuHeadRef.current] = Math.max(0, load);
            cpuHeadRef.current = (cpuHeadRef.current + 1) % CPU_SAMPLE_WINDOW;
            if (cpuFilledRef.current < CPU_SAMPLE_WINDOW) {
                cpuFilledRef.current++;
            }
            const filled = cpuFilledRef.current;
            let sum = 0;
            for (let index = 0; index < filled; index++) {
                sum += samples[index]!;
            }
            const cpuPct = filled > 0 ? Math.round(sum / filled) : 0;

            writeCpuMeter(refs.cpuBar.current, refs.cpuText.current, cpuPct);
            cpuAlertRef.current(refs.cpuAlert.current, cpuPct, now);

            // ── Memory ──────────────────────────────────────────────────
            writeMemory(refs.memContainer.current, refs.memText.current);

            // ── Sample rate ─────────────────────────────────────────────
            // The rate readout names its source. While the native session is
            // the audible carrier, the Web Audio context's rate describes the
            // engine nobody hears — the native output stream's own opened rate
            // is the honest figure, and until the diagnostics publish one the
            // readout says n/a rather than borrowing the context's (#3706).
            const nativeStatus = readNativeEngineStatus();
            const rateTitle = nativeStatus.audibleCarrier
                ? 'Native engine output stream rate'
                : 'Web Audio context sample rate';
            let rateText = `${engineInfo.sampleRate / 1000} kHz`;
            if (nativeStatus.audibleCarrier) {
                const nativeSampleRate = nativeStatus.diagnostics?.sampleRate ?? 0;
                rateText = nativeSampleRate > 0 ? `${nativeSampleRate / 1000} kHz` : 'n/a';
            }
            writeReadout([refs.sampleRate.current, refs.cardSampleRate.current], rateText, rateTitle);

            // ── Output latency ──────────────────────────────────────────
            // Web Audio splits the output path into two *disjoint, successive*
            // segments, and this readout used to show only the first:
            //
            //   baseLatency   — "the number of seconds of processing latency
            //                   incurred by the AudioContext passing the audio
            //                   from the AudioDestinationNode to the audio
            //                   subsystem" (Web Audio API §1.2.2).
            //   outputLatency — "the interval between the time the UA requests
            //                   the host system to play a buffer and the time at
            //                   which the first sample in the buffer is actually
            //                   processed by the audio output device" (ibid.).
            //
            // Latency is additive, so the delay the user actually hears is the
            // sum; baseLatency alone silently drops the whole device buffer,
            // which is usually the larger of the two (256 vs 512 frames at 48 kHz
            // is 5.3 ms reported against 16.0 ms heard). outputLatency is an
            // estimate the spec allows to change while the context runs, so it is
            // read per tick alongside baseLatency rather than cached.
            //
            // This is the hardware output path only. Plug-in delay compensation
            // (getCompensationDelay / getMaxTrackLatency) aligns tracks against
            // each other *inside* the graph, upstream of AudioDestinationNode —
            // it is a different quantity, is not shown here, and adding it would
            // double-count delay this figure already covers downstream.
            //
            // The native session can become the audible carrier (see the
            // carrier law docs on `nativeLiveGraphSessionState.ts`), and once it
            // does, Web Audio's own context and device figures describe a path
            // nobody is hearing — `describeOutputLatency` reads whichever side
            // is actually carrying the monitor.
            const native = readNativeOutputLatency();
            const { outputLatencyMs, title: latencyTitle } = describeOutputLatency({
                native,
                nativeStatus,
                engineInfo,
            });
            // `writeReadout` compares against the live DOM before writing: this tick runs at
            // animation-frame rate and the tooltip only moves when the device buffer does.
            writeReadout(
                [refs.latency.current, refs.cardLatency.current],
                outputLatencyMs === null ? 'n/a' : `${outputLatencyMs.toFixed(1)} ms`,
                latencyTitle
            );

            paintEngine({
                refs,
                hold: engineHoldRef.current,
                now,
                nativeStatus,
                engineInfo,
                diagnosticsSummary: engineDiagnosticsTitleRef.current,
            });

            // ── Master level ────────────────────────────────────────────
            // `null` is not zero. It means the engine has no meter tap at all —
            // initialize() has not finished, its worklet load failed, or the page
            // is missing AudioWorklet/SharedArrayBuffer. Rendering "-∞ dB" there
            // is the readout for a genuinely silent mix, so it tells a user whose
            // audio is playing that the engine is dead. Say "n/a" instead.
            if (masterLevel === null) {
                if (refs.masterLevelBar.current) {
                    refs.masterLevelBar.current.style.width = '0%';
                }
                updateTextNode(refs.masterLevelText.current, 'n/a');
                return;
            }

            const levelDb = formatMasterLevelDb(masterLevel);
            if (refs.masterLevelBar.current) {
                refs.masterLevelBar.current.style.width = `${Math.min(100, masterLevel * 300)}%`;
            }
            updateTextNode(refs.masterLevelText.current, `${levelDb} dB`);
        };

        animationScheduler.register(animationId, tick);
        return () => {
            animationScheduler.unregister(animationId);
            if (typeof cancelIdleCallback === 'function' && idleId) {
                cancelIdleCallback(idleId);
            }
        };
    }, [refs]);
};
