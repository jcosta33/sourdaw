import { step } from './packagedAppSession.ts';

import type { AuditionOperationFailure, AuditionTrial } from './desktopGrandBouleAuditionEvidence.ts';
import type { Page } from 'playwright';

const SAMPLE_INTERVAL_MS = 50;
const MAX_SAMPLES = 160;
const MAX_ARM_MS = 12_000;
const MAX_XRUNS = 32;

type NativeClock = {
    epoch: number;
    streamEpoch: number;
    sampleRate: number;
    presentationSeconds: number;
    quality: 'estimated' | 'degraded';
    uncertaintySeconds: number | null;
};
type NativeQuery = { epoch: number; enteredSeconds: number; leavingSeconds: number };
type Peak = number | 'Infinity' | null;

type NativeReading = {
    before: { frame: number; rendererMs: number };
    after: { frame: number; rendererMs: number };
    transport: {
        playheadFrame: number;
        running: boolean;
        playing: boolean;
        batchesApplied: number;
        engineId?: string;
        engineIncarnation?: string | null;
        captureClock: NativeClock | null;
        captureClockQuery: NativeQuery | null;
        // Held peaks belong to separate snapshots from the transport.
        heldPeaks: { master: Peak; reference: Peak };
    };
};

type ClockRead = NativeReading | 'unavailable' | 'invalid';

export type GrandBouleNativeTiming = {
    kind: AuditionTrial['kind'];
    status: 'stopped' | 'bounded' | 'busy' | 'unavailable' | 'invalid' | 'failed';
    startedNodeMs: number;
    stoppedNodeMs: number | null;
    pendingAtStop: boolean;
    samples: (NativeReading & { sentNodeMs: number; receivedNodeMs: number })[];
    // Console delivery is timed in the observer process, not on the native callback.
    // Only warnings delivered while the arm is active can be counted.
    consoleDelivery: { outputXrunNodeMs: number[]; truncated: boolean };
};

// This callback runs in the renderer through a Playwright handle.
export async function readGrandBouleNativeTiming(
    receiver: { frame: () => number },
    referenceTrackId: string
): Promise<ClockRead> {
    const object = (value: unknown): Record<string, unknown> | null =>
        typeof value === 'object' && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : null;
    const finite = (value: unknown): value is number =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0;
    const count = (value: unknown): value is number => finite(value) && Number.isSafeInteger(value);
    const decimalId = (value: unknown): value is string =>
        typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/u.test(value);
    const incarnation = (value: unknown): value is string =>
        typeof value === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:(0|[1-9][0-9]{0,19})$/u.test(value);
    const epoch = (value: unknown): value is number => count(value) && value > 0;
    const peak = (value: unknown): Peak => (value === 'Infinity' || finite(value) ? value : null);

    function readCaptureClock(value: unknown): NativeClock | null | 'invalid' {
        const clock = object(value);
        if (!clock) {
            return value === null || value === undefined ? null : 'invalid';
        }
        const { epoch: clockEpoch, streamEpoch, sampleRate, presentationSeconds, quality, uncertaintySeconds } = clock;
        if (
            !epoch(clockEpoch) ||
            !epoch(streamEpoch) ||
            !finite(sampleRate) ||
            sampleRate === 0 ||
            !finite(presentationSeconds) ||
            (quality !== 'estimated' && quality !== 'degraded') ||
            (uncertaintySeconds !== null && !finite(uncertaintySeconds))
        ) {
            return 'invalid';
        }
        return { epoch: clockEpoch, streamEpoch, sampleRate, presentationSeconds, quality, uncertaintySeconds };
    }

    function readCaptureQuery(value: unknown): NativeQuery | null | 'invalid' {
        const query = object(value);
        if (!query) {
            return value === null || value === undefined ? null : 'invalid';
        }
        const { epoch: clockEpoch, enteredSeconds, leavingSeconds } = query;
        if (
            !epoch(clockEpoch) ||
            !finite(enteredSeconds) ||
            !finite(leavingSeconds) ||
            leavingSeconds < enteredSeconds
        ) {
            return 'invalid';
        }
        return { epoch: clockEpoch, enteredSeconds, leavingSeconds };
    }

    const bridge = object(Reflect.get(window, 'sourdaw'));
    const invoke = bridge?.invoke;
    if (typeof invoke !== 'function') {
        return 'unavailable';
    }

    const before = { frame: receiver.frame(), rendererMs: performance.now() };
    const raw: unknown = await Reflect.apply(invoke, bridge, ['engine_transport_position', []]);
    const after = { frame: receiver.frame(), rendererMs: performance.now() };
    const position = object(raw);
    if (!position || !count(before.frame) || !count(after.frame) || after.frame < before.frame) {
        return 'invalid';
    }
    const { playheadFrame, batchesApplied, running, playing, engineId, engineIncarnation } = position;
    if (
        !count(playheadFrame) ||
        !count(batchesApplied) ||
        typeof running !== 'boolean' ||
        typeof playing !== 'boolean' ||
        (engineId !== undefined && !decimalId(engineId)) ||
        (engineIncarnation !== undefined && engineIncarnation !== null && !incarnation(engineIncarnation))
    ) {
        return 'invalid';
    }

    const captureClock = readCaptureClock(position.captureClock);
    const captureClockQuery = readCaptureQuery(position.captureClockQuery);
    if (captureClock === 'invalid' || captureClockQuery === 'invalid') {
        return 'invalid';
    }

    return {
        before,
        after,
        transport: {
            playheadFrame,
            running,
            playing,
            batchesApplied,
            engineId,
            engineIncarnation,
            captureClock,
            captureClockQuery,
            heldPeaks: {
                master: peak(position.masterPeak),
                reference: peak(object(position.stripPeaks)?.[referenceTrackId]),
            },
        },
    };
}

type ConsoleListener = (message: { text: () => string }) => void;
type ConsoleSource = {
    on: (event: 'console', listener: ConsoleListener) => unknown;
    off: (event: 'console', listener: ConsoleListener) => unknown;
};

export function grandBouleNativeTiming(page: ConsoleSource, read: () => Promise<ClockRead>) {
    let inFlight = false;
    return (kind: AuditionTrial['kind'], reports: GrandBouleNativeTiming[]) => {
        const report: GrandBouleNativeTiming = {
            kind,
            status: 'stopped',
            startedNodeMs: performance.now(),
            stoppedNodeMs: null,
            pendingAtStop: false,
            samples: [],
            consoleDelivery: { outputXrunNodeMs: [], truncated: false },
        };
        reports.push(report);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let pending = false;
        const onConsole = (message: { text: () => string }): void => {
            if (!message.text().includes('[AudioEngine] native engine streamError on the output stream: xrun')) {
                return;
            }
            const { outputXrunNodeMs } = report.consoleDelivery;
            if (outputXrunNodeMs.length === MAX_XRUNS) {
                report.consoleDelivery.truncated = true;
                return;
            }
            outputXrunNodeMs.push(performance.now());
        };
        const stop = (): void => {
            if (report.stoppedNodeMs !== null) {
                return;
            }
            report.stoppedNodeMs = performance.now();
            report.pendingAtStop = pending;
            clearTimeout(timer);
            clearTimeout(deadline);
            page.off('console', onConsole);
        };
        const deadline = setTimeout(() => {
            if (report.status === 'stopped') {
                report.status = 'bounded';
            }
            stop();
        }, MAX_ARM_MS);
        const sample = async (): Promise<void> => {
            if (inFlight) {
                report.status = 'busy';
                timer = setTimeout(() => {
                    void sample();
                }, SAMPLE_INTERVAL_MS);
                return;
            }
            report.status = 'stopped';
            inFlight = true;
            pending = true;
            try {
                const sentNodeMs = performance.now();
                const reading = await read();
                if (report.stoppedNodeMs !== null) {
                    return;
                }
                if (typeof reading === 'string') {
                    report.status = reading;
                    return;
                }
                report.samples.push({ ...reading, sentNodeMs, receivedNodeMs: performance.now() });
                if (report.samples.length === MAX_SAMPLES) {
                    report.status = 'bounded';
                    return;
                }
                timer = setTimeout(() => {
                    void sample();
                }, SAMPLE_INTERVAL_MS);
            } catch {
                if (report.stoppedNodeMs === null) {
                    report.status = 'failed';
                }
            } finally {
                pending = false;
                inFlight = false;
            }
        };
        page.on('console', onConsole);
        void sample();
        return stop;
    };
}

export async function readRestartClock(page: Page): Promise<AuditionOperationFailure['restartClock']> {
    const read = () =>
        page.evaluate(async () => {
            const bridge: unknown = Reflect.get(window, 'sourdaw');
            if (typeof bridge !== 'object' || bridge === null) {
                return null;
            }
            const invoke: unknown = Reflect.get(bridge, 'invoke');
            if (typeof invoke !== 'function') {
                return null;
            }
            const readPosition = invoke as (command: 'engine_transport_position', args: []) => Promise<unknown>;
            const result = await readPosition('engine_transport_position', []);
            if (typeof result !== 'object' || result === null) {
                return null;
            }
            const { running, playing, playheadFrame } = result as Record<string, unknown>;
            if (
                typeof running !== 'boolean' ||
                typeof playing !== 'boolean' ||
                typeof playheadFrame !== 'number' ||
                !Number.isSafeInteger(playheadFrame) ||
                playheadFrame < 0
            ) {
                return null;
            }
            return { running, playing, playheadFrame };
        });
    try {
        return await step(
            'classify native audition restart',
            async () => {
                let previous = await read();
                for (let attempt = 0; attempt < 4; attempt += 1) {
                    if (!previous) {
                        return 'unavailable';
                    }
                    await new Promise((resolve) => setTimeout(resolve, 50));
                    const next = await read();
                    if (!next) {
                        return 'unavailable';
                    }
                    if (!next.running) {
                        return 'engine-not-rendering';
                    }
                    if (!next.playing) {
                        return 'transport-stopped';
                    }
                    if (previous.running && previous.playing && next.playheadFrame > previous.playheadFrame) {
                        return 'advancing';
                    }
                    previous = next;
                }
                return 'playing-motion-unobserved';
            },
            1000
        );
    } catch {
        return 'unavailable';
    }
}
