import { type RecentErrorLogEntry } from '#/infra/logger/recentErrorLog';

import { redactDiagnosticText } from './redactDiagnosticText';

export type DiagnosticAudioDeviceKindCounts = {
    readonly inputs: number;
    readonly outputs: number;
};

export type DiagnosticWebAudioInfo = {
    readonly context: {
        readonly state: string;
        readonly sampleRate: number;
        readonly baseLatency: number;
        readonly outputLatency: number;
        readonly latencyProfile: string | null;
        readonly latencyHint: string | null;
    };
};

export type DiagnosticNativeEngineEvent = {
    readonly type: string;
    readonly side: string;
    readonly kind: string;
};

export type DiagnosticNativeEngineRtReading = {
    readonly running: boolean;
    readonly schedulerEventBufferOverflows: number;
    readonly arpeggiatorActiveNoteExhaustions: number;
    readonly effectIdCollisions: number;
    readonly unsupportedEffectAdditions: number;
    readonly unmappedSetParamCalls: number;
    readonly captureConsumerRefusals: number;
    readonly captureBlocksDropped: number;
    readonly captureInputUnderruns: number;
    readonly inputLatencyFrames: number;
    readonly sampleRate: number;
    readonly outputBufferFrames: number;
    readonly outputPathFrames: number;
    readonly outputStreamFault: string | null;
};

export type DiagnosticQuarantinedPlugin = {
    readonly path: string;
    readonly reason: string;
    readonly quarantined_at_ms: number;
};

export type DiagnosticPluginInUse = {
    readonly name: string;
    readonly vendor: string;
    readonly format: string;
    readonly version: string;
    readonly pluginId: string;
    readonly status: string;
    readonly statusMessage?: string;
};

export type DiagnosticWebRuntimeInfo = {
    readonly userAgent: string;
    readonly platform: string;
    readonly hardwareConcurrency: number | null;
};

export type DiagnosticReportInput = {
    readonly collectedAt: string;
    readonly shellSnapshot: SourdawDiagnosticReportShellSnapshot | null;
    readonly webRuntime: DiagnosticWebRuntimeInfo;
    readonly fallbackCrashContext: SourdawDiagnosticReportCrashContext;
    readonly audioLatencyProfile: string;
    readonly webAudioDiagnostics: DiagnosticWebAudioInfo | null;
    readonly audioDeviceCounts: DiagnosticAudioDeviceKindCounts | null;
    readonly nativeRtDiagnostics: DiagnosticNativeEngineRtReading | null;
    readonly nativeRtEvents: readonly DiagnosticNativeEngineEvent[];
    readonly pluginsInUse: readonly DiagnosticPluginInUse[];
    readonly quarantinedPlugins: readonly DiagnosticQuarantinedPlugin[];
    readonly recentRendererErrors: readonly RecentErrorLogEntry[];
};

const BYTES_PER_GIB = 1024 * 1024 * 1024;
const BYTES_PER_MIB = 1024 * 1024;
const BYTES_PER_KIB = 1024;

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) {
        return 'unknown';
    }
    if (bytes >= BYTES_PER_GIB) {
        return `${(bytes / BYTES_PER_GIB).toFixed(2)} GiB (${String(bytes)} bytes)`;
    }
    if (bytes >= BYTES_PER_MIB) {
        return `${(bytes / BYTES_PER_MIB).toFixed(2)} MiB (${String(bytes)} bytes)`;
    }
    if (bytes >= BYTES_PER_KIB) {
        return `${(bytes / BYTES_PER_KIB).toFixed(1)} KiB (${String(bytes)} bytes)`;
    }
    return `${String(bytes)} bytes`;
}

function formatVersionsAndSystemSection(input: DiagnosticReportInput): string[] {
    const lines = ['## Versions & System'];
    const snap = input.shellSnapshot;
    if (snap !== null) {
        const gpuLabel =
            snap.system.gpuMemoryBudget.state === 'known' ? formatBytes(snap.system.gpuMemoryBudget.bytes) : 'unknown';
        lines.push(
            `App version: ${snap.appVersion}`,
            `Runtime: Electron ${snap.versions.electron}, Chrome ${snap.versions.chrome}, Node ${snap.versions.node}, V8 ${snap.versions.v8}`,
            `OS: ${snap.system.platform} ${snap.system.release} (${snap.system.arch})`,
            `CPU: ${snap.system.cpuModel} (${String(snap.system.cpuCores)} cores)`,
            `Physical memory: ${formatBytes(snap.system.totalMemoryBytes)}`,
            `GPU memory budget: ${gpuLabel}`
        );
        return lines;
    }

    const cores = input.webRuntime.hardwareConcurrency;
    lines.push(
        `Runtime: Web (${input.webRuntime.userAgent})`,
        `Platform: ${input.webRuntime.platform}`,
        `CPU cores: ${cores !== null ? String(cores) : 'unknown'}`
    );
    return lines;
}

function formatProjectOpenState(projectOpen: boolean | undefined): string {
    if (projectOpen === undefined) {
        return 'unknown';
    }
    return projectOpen ? 'yes' : 'no';
}

function formatCrashDumpsLines(crashDumps: SourdawDiagnosticReportShellSnapshot['crashDumps'] | undefined): string[] {
    if (crashDumps === undefined) {
        return [
            'Crash dumps policy: Crash dump files (.dmp) contain raw process memory and may include sensitive data, so they are excluded by default.',
        ];
    }

    const reporterMode = crashDumps.enabled ? 'enabled (uploadToServer: false)' : 'disabled';
    const lines = [
        `Local crash reporter: ${reporterMode}`,
        `Crash dumps policy: ${crashDumps.excludedByDefaultReason}`,
    ];
    if (crashDumps.dumps.length === 0) {
        lines.push('Local crash dumps: none');
        return lines;
    }

    lines.push('Local crash dumps (metadata only):');
    for (const dump of crashDumps.dumps) {
        lines.push(`  - ${dump.fileName} (${formatBytes(dump.sizeBytes)}, ${dump.modifiedAt})`);
    }
    return lines;
}

function formatCrashContextSection(input: DiagnosticReportInput): string[] {
    const lines = ['## Crash Context'];
    const crash = input.shellSnapshot?.crashContext ?? input.fallbackCrashContext;
    lines.push(`Started after crash: ${crash.crashedPreviously ? 'yes' : 'no'}`);

    if (crash.crashedPreviously) {
        lines.push(
            `Previous session started: ${crash.startedAt ?? 'unknown'}`,
            `Project was open: ${formatProjectOpenState(crash.projectOpen)}`
        );
        if (crash.loadingPlugins.length > 0) {
            lines.push('Plug-ins loading/running in crash:');
            for (const plugin of crash.loadingPlugins) {
                lines.push(`  - ${plugin.pluginName} (${plugin.pluginId})`);
            }
        } else {
            lines.push('Plug-ins loading/running in crash: none recorded');
        }
    }

    lines.push(...formatCrashDumpsLines(input.shellSnapshot?.crashDumps));

    return lines;
}

function formatNativeRtLines(
    rt: DiagnosticNativeEngineRtReading,
    events: readonly DiagnosticNativeEngineEvent[]
): string[] {
    const lines = [
        `Native engine running: ${rt.running ? 'yes' : 'no'}`,
        `Native sample rate: ${String(rt.sampleRate)} Hz`,
        `Output buffer frames: ${String(rt.outputBufferFrames)}`,
        `Output path frames: ${String(rt.outputPathFrames)}`,
        `Input latency frames: ${String(rt.inputLatencyFrames)}`,
        `Output stream fault: ${rt.outputStreamFault ?? 'none'}`,
        `RT fault counters: schedulerEventBufferOverflows=${String(rt.schedulerEventBufferOverflows)}, arpeggiatorActiveNoteExhaustions=${String(rt.arpeggiatorActiveNoteExhaustions)}, effectIdCollisions=${String(rt.effectIdCollisions)}, unsupportedEffectAdditions=${String(rt.unsupportedEffectAdditions)}, unmappedSetParamCalls=${String(rt.unmappedSetParamCalls)}, captureConsumerRefusals=${String(rt.captureConsumerRefusals)}, captureBlocksDropped=${String(rt.captureBlocksDropped)}, captureInputUnderruns=${String(rt.captureInputUnderruns)}`,
    ];
    if (events.length === 0) {
        lines.push('Recent native engine events: none');
    } else {
        lines.push(`Recent native engine events (${String(events.length)}):`);
        for (const event of events) {
            lines.push(`  - ${event.type} (${event.side}): ${event.kind}`);
        }
    }
    return lines;
}

function formatAudioSection(input: DiagnosticReportInput): string[] {
    const lines = ['## Audio Device & Settings', `Audio latency profile: ${input.audioLatencyProfile}`];
    const webAudio = input.webAudioDiagnostics;
    if (webAudio === null) {
        lines.push('Web AudioContext: unavailable');
    } else {
        const ctx = webAudio.context;
        lines.push(
            `Web AudioContext: state=${ctx.state}, sampleRate=${String(ctx.sampleRate)} Hz, baseLatency=${String(ctx.baseLatency)}s, outputLatency=${String(ctx.outputLatency)}s, latencyProfile=${ctx.latencyProfile ?? 'none'}, latencyHint=${ctx.latencyHint ?? 'none'}`
        );
    }

    const counts = input.audioDeviceCounts;
    const deviceLine =
        counts === null
            ? 'Audio devices (counts by kind only): unavailable'
            : `Audio devices (counts by kind only): ${String(counts.inputs)} inputs, ${String(counts.outputs)} outputs`;
    lines.push(deviceLine);

    if (input.nativeRtDiagnostics === null) {
        lines.push('Native engine RT diagnostics: unavailable');
    } else {
        lines.push(...formatNativeRtLines(input.nativeRtDiagnostics, input.nativeRtEvents));
    }

    return lines;
}

function formatPluginsSection(input: DiagnosticReportInput): string[] {
    const lines = ['## Plug-ins in Use'];
    if (input.pluginsInUse.length === 0) {
        lines.push('External plug-ins in project: none');
    } else {
        lines.push(`External plug-ins in project (${String(input.pluginsInUse.length)}):`);
        for (const plugin of input.pluginsInUse) {
            const detail = plugin.statusMessage ? ` (${plugin.statusMessage})` : '';
            lines.push(
                `  - ${plugin.name} | vendor=${plugin.vendor} | format=${plugin.format} | version=${plugin.version} | id=${plugin.pluginId} | status=${plugin.status}${detail}`
            );
        }
    }

    if (input.quarantinedPlugins.length === 0) {
        lines.push('Quarantined plug-ins: none');
    } else {
        lines.push(`Quarantined plug-ins (${String(input.quarantinedPlugins.length)}):`);
        for (const entry of input.quarantinedPlugins) {
            let when = 'unknown';
            if (Number.isFinite(entry.quarantined_at_ms)) {
                when = new Date(entry.quarantined_at_ms).toISOString();
            }
            lines.push(`  - ${entry.path} | reason=${entry.reason} | quarantinedAt=${when}`);
        }
    }
    return lines;
}

function formatErrorLogEntries(
    heading: string,
    entries: readonly { readonly timestamp: string; readonly level: 'warn' | 'error'; readonly message: string }[]
): string[] {
    if (entries.length === 0) {
        return [`${heading}: none`];
    }
    const lines = [`${heading} (${String(entries.length)}):`];
    for (const entry of entries) {
        lines.push(`  [${entry.timestamp}] [${entry.level.toUpperCase()}] ${entry.message}`);
    }
    return lines;
}

function formatLogSection(input: DiagnosticReportInput): string[] {
    const mainErrors = input.shellSnapshot?.recentMainErrors ?? [];
    return [
        '## Recent Error Log (bounded to 200 lines per process)',
        ...formatErrorLogEntries('Main process errors/warnings', mainErrors),
        ...formatErrorLogEntries('Renderer errors/warnings', input.recentRendererErrors),
    ];
}

export function formatDiagnosticReport(input: DiagnosticReportInput): string {
    const sections = [
        [
            'Sourdaw Diagnostic Report',
            `Generated: ${input.collectedAt}`,
            'Privacy: Nothing is sent automatically. Review this report before saving or sharing.',
        ],
        formatVersionsAndSystemSection(input),
        formatCrashContextSection(input),
        formatAudioSection(input),
        formatPluginsSection(input),
        formatLogSection(input),
    ];

    const rawReport = sections.map((section) => section.join('\n')).join('\n\n');
    return redactDiagnosticText(rawReport);
}
