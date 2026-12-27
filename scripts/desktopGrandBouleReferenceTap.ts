import { spawn, spawnSync, type ChildProcess, type StdioOptions } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';

import { type Page } from 'playwright';

import { compareGrandBouleReferencePair, MAX_REFERENCE_CAPTURE_BYTES } from './desktopGrandBouleReferencePair.ts';
import { readStableRegularFile } from './proveDesktopFermenter.ts';

// Matches ReturnChannelFD in the helper and the fourth stdio slot below.
const RETURN_PIPE_FD = 3;
const PHASE_PIPE_FD = 4;
const REFERENCE_TAP_STDIO: StdioOptions = ['ignore', 'pipe', 'ignore', 'pipe', 'pipe'];
const TOOL_TIMEOUT_MS = 12000;
const STOP_TIMEOUT_MS = 5000;
const INFO = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.sourdaw.nightly-reference-observer</string>
<key>CFBundleName</key><string>Sourdaw Nightly reference observer</string>
<key>NSAudioCaptureUsageDescription</key><string>Measure only the Sourdaw test process's reference playback.</string>
<key>NSMicrophoneUsageDescription</key><string>Measure the BlackHole virtual input in the Sourdaw test.</string>
</dict></plist>`;

export function compileReferenceTap(checkout: string, directory: string): string | null {
    const helper = join(directory, 'sourdaw-reference-tap');
    const info = join(directory, 'Info.plist');
    writeFileSync(info, INFO, { flag: 'wx' });
    const result = spawnSync(
        'xcrun',
        [
            'clang',
            '-O2',
            '-mmacosx-version-min=14.2',
            '-fobjc-arc',
            '-Wall',
            '-Wextra',
            '-Werror',
            '-framework',
            'Foundation',
            '-framework',
            'CoreAudio',
            '-Xlinker',
            '-sectcreate',
            '-Xlinker',
            '__TEXT',
            '-Xlinker',
            '__info_plist',
            '-Xlinker',
            info,
            join(checkout, 'scripts', 'desktopGrandBouleReferenceTap.m'),
            '-o',
            helper,
        ],
        { cwd: checkout, stdio: 'ignore', timeout: TOOL_TIMEOUT_MS }
    );
    return result.status === 0 ? helper : null;
}

async function packagedProcessId(page: Page): Promise<number | null> {
    const browser = page.context().browser();
    const session = await browser?.newBrowserCDPSession();
    if (!session) {
        return null;
    }
    try {
        const { processInfo } = await session.send('SystemInfo.getProcessInfo');
        const owners = processInfo.filter(({ type }) => type === 'browser');
        const pid = owners[0]?.id;
        return owners.length === 1 && typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 ? pid : null;
    } finally {
        await session.detach();
    }
}

async function within<Result>(promise: Promise<Result>, ms: number): Promise<Result | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

// Keep these pre-ready exit codes in sync with TapStartupExit in the native helper.
const STARTUP_FAILURE_BY_EXIT: Partial<Record<number, StartupFailure>> = {
    3: 'process-or-device-validation',
    4: 'process-tap-creation',
    7: 'aggregate-creation',
    8: 'io-proc-start',
};

type StartupFailure =
    'process-or-device-validation' | 'process-tap-creation' | 'aggregate-creation' | 'io-proc-start' | 'child-failure';

// The native helper emits these numbered stages in order.
const STARTUP_STAGES = [
    'process-or-device-validation',
    'process-tap-creation',
    'aggregate-creation',
    'source-io-proc-start',
    'receiver-io-proc-start',
] as const;
type StartupStage = (typeof STARTUP_STAGES)[number];

const TRACE_OPERATIONS = [
    'source-create',
    'source-start',
    'receiver-stop',
    'receiver-destroy',
    'source-stop',
    'source-destroy',
    'aggregate-destroy',
    'tap-destroy',
] as const;
type TraceOperation = (typeof TRACE_OPERATIONS)[number];
type StartupObservation =
    | { operation: TraceOperation; phase: 'entered'; elapsedMs: number }
    | { operation: TraceOperation; phase: 'returned'; elapsedMs: number; status: number };

function parseObservation(line: string): StartupObservation | null {
    const match = /^trace ([a-z-]+) (entered|returned) (0|[1-9]\d*)(?: (-?(?:0|[1-9]\d*)))?$/.exec(line);
    if (!match) {
        return null;
    }
    const operation = TRACE_OPERATIONS.find((candidate) => candidate === match[1]);
    const elapsedMs = Number(match[3]);
    if (!operation || !Number.isSafeInteger(elapsedMs)) {
        return null;
    }
    if (match[2] === 'entered' && match[4] === undefined) {
        return { operation, phase: 'entered', elapsedMs };
    }
    if (match[2] !== 'returned' || match[4] === undefined) {
        return null;
    }
    const status = Number(match[4]);
    if (!Number.isInteger(status) || status < -2147483648 || status > 2147483647) {
        return null;
    }
    return { operation, phase: 'returned', elapsedMs, status };
}

const NATIVE_CHANNEL_FAULTS = [
    'unavailable',
    'nonblocking-failure',
    'signal-safety-failure',
    'entry-dropped',
    'return-dropped',
] as const;
type NativeChannelFault = (typeof NATIVE_CHANNEL_FAULTS)[number];

function readStartup(stdout: Readable | null) {
    const ready = Promise.withResolvers<'ready'>();
    let pending = '';
    let discarding = false;
    let stageCount = 0;
    const startupTrace: StartupObservation[] = [];
    const channelFaults: NativeChannelFault[] = [];
    function acceptLine(line: string) {
        const fault = NATIVE_CHANNEL_FAULTS.find((candidate) => line === `return-channel ${candidate}`);
        if (fault && !channelFaults.includes(fault)) {
            channelFaults.push(fault);
            return;
        }
        if (line === `stage ${stageCount + 1}` && stageCount < STARTUP_STAGES.length) {
            stageCount += 1;
            return;
        }
        if (line === 'ready') {
            ready.resolve('ready');
            return;
        }
        const observation = parseObservation(line);
        if (observation && startupTrace.length < 32) {
            startupTrace.push(observation);
        }
    }
    stdout?.setEncoding('utf8');
    stdout?.on('data', (part: string) => {
        for (const character of part) {
            if (character === '\n') {
                if (!discarding) {
                    acceptLine(pending);
                }
                pending = '';
                discarding = false;
                continue;
            }
            if (discarding) {
                continue;
            }
            pending += character;
            if (pending.length > 128) {
                pending = '';
                discarding = true;
            }
        }
    });
    return {
        ready: ready.promise,
        snapshot: () => ({
            lastStartupStage: STARTUP_STAGES[stageCount - 1] ?? null,
            trace: startupTrace.slice(),
            channelFaults: channelFaults.slice(),
        }),
    };
}

type ChannelState = 'open' | 'closed' | 'unavailable' | 'malformed' | 'read-error';
type IndependentEvidence = {
    sourceCreateEntry: 'observed' | 'unknown';
    sourceCreateReturn: 'observed' | 'unknown';
    channelState: ChannelState;
    nativeChannelFaults: NativeChannelFault[];
    exitObservedBeforeDeadline: boolean;
    sourceCreatePhase?: {
        phase: 'not-entered' | 'entering' | 'returned-success' | 'returned-error';
        elapsedMs: number;
    };
};

// Must match PhaseDelayNs in desktopGrandBoulePhaseChannel.h.
const PHASE_SAMPLE_MIN_ELAPSED_MS = 6000;

function readPhaseSample(stream: Readable | null, deadline: number) {
    let pending = '';
    let invalid = false;
    let sample: IndependentEvidence['sourceCreatePhase'];
    stream?.setEncoding('utf8');
    stream?.on('data', (part: string) => {
        if (performance.now() > deadline || invalid) {
            return;
        }
        if (part.length > 128 - pending.length) {
            invalid = true;
            sample = undefined;
            return;
        }
        pending += part;
        if (!pending.includes('\n')) {
            return;
        }
        const match = /^phase (not-entered|entering|returned-success|returned-error) (0|[1-9]\d*)\n$/.exec(pending);
        const elapsedMs = Number(match?.[2]);
        if (!match || !Number.isSafeInteger(elapsedMs) || elapsedMs < PHASE_SAMPLE_MIN_ELAPSED_MS) {
            invalid = true;
            sample = undefined;
            return;
        }
        const phase = match[1];
        if (
            phase === 'not-entered' ||
            phase === 'entering' ||
            phase === 'returned-success' ||
            phase === 'returned-error'
        ) {
            sample = { phase, elapsedMs };
        }
    });
    stream?.on('error', () => {
        stream.destroy();
    });
    return () => {
        stream?.destroy();
        return invalid ? undefined : sample;
    };
}

function watchPhaseSample(child: ChildProcess, deadline: number) {
    const stream = child.stdio[PHASE_PIPE_FD] instanceof Readable ? child.stdio[PHASE_PIPE_FD] : null;
    const freeze = readPhaseSample(stream, deadline);
    let fragment: Pick<IndependentEvidence, 'sourceCreatePhase'> = {};
    let frozen = false;
    const release = () => {
        if (!frozen) {
            frozen = true;
            const phase = freeze();
            if (phase) {
                fragment = { sourceCreatePhase: phase };
            }
        }
        return fragment;
    };
    child.once('exit', release);
    child.once('error', release);
    return release;
}

type IndependentChannelSnapshot = Pick<
    IndependentEvidence,
    'sourceCreateEntry' | 'sourceCreateReturn' | 'channelState'
>;

function readIndependentReturn(stream: Readable | null, deadline: number): () => IndependentChannelSnapshot {
    const expected = 'entered\nreturned\n';
    let matched = 0;
    let channelState: ChannelState = stream ? 'open' : 'unavailable';
    stream?.setEncoding('utf8');
    stream?.on('data', (part: string) => {
        if (performance.now() > deadline || channelState !== 'open') {
            return;
        }
        for (const character of part) {
            if (matched >= expected.length || character !== expected[matched]) {
                channelState = 'malformed';
                break;
            }
            matched += 1;
        }
    });
    stream?.on('error', () => {
        if (performance.now() <= deadline) {
            channelState = 'read-error';
        }
    });
    stream?.on('end', () => {
        if (performance.now() <= deadline && channelState === 'open') {
            channelState =
                matched === 0 || matched === 'entered\n'.length || matched === expected.length ? 'closed' : 'malformed';
        }
    });
    return () => ({
        sourceCreateEntry: matched >= 'entered\n'.length ? ('observed' as const) : ('unknown' as const),
        sourceCreateReturn: matched === expected.length ? ('observed' as const) : ('unknown' as const),
        channelState,
    });
}

type CaptureResult =
    | { state: 'measured'; pair: ReturnType<typeof compareGrandBouleReferencePair> }
    | {
          state: 'unavailable';
          reason: 'tap-admission';
          startupFailure: StartupFailure;
          startupTrace: StartupObservation[];
          independentEvidence?: IndependentEvidence;
      }
    | {
          state: 'unavailable';
          reason: 'tap-admission';
          startupFailure: 'timeout';
          lastStartupStage: StartupStage | null;
          startupTrace: StartupObservation[];
          independentEvidence: IndependentEvidence;
      }
    | { state: 'unavailable'; reason: 'process-id' | 'tap-ended-early' | 'tap-exit' | 'capture-files' };

export async function captureReferencePair(
    page: Page,
    binary: string,
    helper: string,
    directory: string,
    observe: () => Promise<void>
): Promise<CaptureResult> {
    const pid = await packagedProcessId(page).catch(() => null);
    if (!pid) {
        return { state: 'unavailable', reason: 'process-id' };
    }
    const source = join(directory, 'source.bin');
    const input = join(directory, 'input.bin');
    const child = spawn(helper, [String(pid), realpathSync(binary), source, input], { stdio: REFERENCE_TAP_STDIO });
    const exited = Promise.withResolvers<{ code: number | null }>();
    child.once('error', () => exited.resolve({ code: null }));
    child.once('close', (code) => exited.resolve({ code }));
    const observationDeadline = performance.now() + TOOL_TIMEOUT_MS;
    let exitObserved = false;
    child.once('exit', () => {
        exitObserved = performance.now() <= observationDeadline;
    });
    const independentReturn = readIndependentReturn(
        child.stdio[RETURN_PIPE_FD] instanceof Readable ? child.stdio[RETURN_PIPE_FD] : null,
        observationDeadline
    );
    const releasePhase = watchPhaseSample(child, observationDeadline);
    const reader = readStartup(child.stdout);
    const startup = await within(Promise.race([reader.ready, exited.promise]), TOOL_TIMEOUT_MS);
    const phaseEvidence = releasePhase();
    const { lastStartupStage, trace, channelFaults } = reader.snapshot();
    const independentEvidence: IndependentEvidence = {
        ...independentReturn(),
        nativeChannelFaults: channelFaults,
        exitObservedBeforeDeadline: exitObserved,
        ...phaseEvidence,
    };
    let endedEarly = false;
    let exit: { code: number | null } | null;
    try {
        if (startup === 'ready') {
            await observe();
            endedEarly = child.exitCode !== null || child.signalCode !== null;
        }
    } finally {
        child.kill('SIGTERM');
        exit = await within(exited.promise, STOP_TIMEOUT_MS);
        if (!exit) {
            child.kill('SIGKILL');
            await within(exited.promise, STOP_TIMEOUT_MS);
        }
    }
    if (startup === null) {
        return {
            state: 'unavailable',
            reason: 'tap-admission',
            startupFailure: 'timeout',
            lastStartupStage,
            startupTrace: trace,
            independentEvidence,
        };
    }
    if (startup !== 'ready') {
        const failure = STARTUP_FAILURE_BY_EXIT[startup.code ?? 0] ?? 'child-failure';
        const result: Extract<CaptureResult, { startupFailure: StartupFailure }> = {
            state: 'unavailable',
            reason: 'tap-admission',
            startupFailure: failure,
            startupTrace: trace,
        };
        if (
            independentEvidence.sourceCreatePhase !== undefined ||
            independentEvidence.sourceCreateEntry === 'observed' ||
            (independentEvidence.channelState !== 'open' && independentEvidence.channelState !== 'closed') ||
            channelFaults.length > 0
        ) {
            result.independentEvidence = independentEvidence;
        }
        return result;
    }
    if (endedEarly) {
        return { state: 'unavailable', reason: 'tap-ended-early' };
    }
    if (exit?.code !== 0) {
        return { state: 'unavailable', reason: 'tap-exit' };
    }
    try {
        const limit = { maxBytes: MAX_REFERENCE_CAPTURE_BYTES };
        return {
            state: 'measured',
            pair: compareGrandBouleReferencePair(
                readStableRegularFile(source, limit),
                readStableRegularFile(input, limit)
            ),
        };
    } catch {
        return { state: 'unavailable', reason: 'capture-files' };
    }
}
