import {
    DIAGNOSTIC_REPORT_COLLECT_CHANNEL,
    DIAGNOSTIC_REPORT_SAVE_CHANNEL,
    type CrashDumpSummary,
    type CrashDumpsInfo,
    type DiagnosticLogEntry,
    type DiagnosticReportCrashContext,
    type DiagnosticReportSaveResult,
    type DiagnosticReportShellSnapshot,
    type GpuMemoryBudget,
    type SafeStartPluginEntry,
    type SourdawBridge,
} from './channels.js';

import type { RendererIpc } from './bridge.js';

const COLLECT_ERROR = 'diagnosticReport.collect returned an unsupported payload';
const SAVE_ERROR = 'diagnosticReport.save returned an unsupported payload';

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

const readOwnField = (record: Record<string, unknown>, key: string): unknown =>
    Object.hasOwn(record, key) ? record[key] : undefined;

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const isNonNegativeSafeInt = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const asGpuMemoryBudget = (value: unknown): GpuMemoryBudget => {
    if (!isPlainObject(value)) {
        throw new TypeError(COLLECT_ERROR);
    }
    const state: unknown = readOwnField(value, 'state');
    if (state === 'unknown') {
        return { state: 'unknown' };
    }
    if (state === 'known') {
        const bytes: unknown = readOwnField(value, 'bytes');
        if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0) {
            return { state: 'known', bytes };
        }
    }
    throw new TypeError(COLLECT_ERROR);
};

const asPluginEntry = (value: unknown): SafeStartPluginEntry => {
    if (!isPlainObject(value)) {
        throw new TypeError(COLLECT_ERROR);
    }
    const instanceId: unknown = readOwnField(value, 'instanceId');
    const pluginId: unknown = readOwnField(value, 'pluginId');
    const pluginName: unknown = readOwnField(value, 'pluginName');
    if (!isNonEmptyString(instanceId) || !isNonEmptyString(pluginId) || !isNonEmptyString(pluginName)) {
        throw new TypeError(COLLECT_ERROR);
    }
    return { instanceId, pluginId, pluginName };
};

const asVersions = (value: unknown): DiagnosticReportShellSnapshot['versions'] => {
    if (!isPlainObject(value)) {
        throw new TypeError(COLLECT_ERROR);
    }
    const electron: unknown = readOwnField(value, 'electron');
    const chrome: unknown = readOwnField(value, 'chrome');
    const node: unknown = readOwnField(value, 'node');
    const v8: unknown = readOwnField(value, 'v8');
    if (
        !isNonEmptyString(electron) ||
        !isNonEmptyString(chrome) ||
        !isNonEmptyString(node) ||
        !isNonEmptyString(v8)
    ) {
        throw new TypeError(COLLECT_ERROR);
    }
    return { electron, chrome, node, v8 };
};

const asSystemInfo = (value: unknown): DiagnosticReportShellSnapshot['system'] => {
    if (!isPlainObject(value)) {
        throw new TypeError(COLLECT_ERROR);
    }
    const platform: unknown = readOwnField(value, 'platform');
    const release: unknown = readOwnField(value, 'release');
    const arch: unknown = readOwnField(value, 'arch');
    const cpuModel: unknown = readOwnField(value, 'cpuModel');
    const cpuCores: unknown = readOwnField(value, 'cpuCores');
    const totalMemoryBytes: unknown = readOwnField(value, 'totalMemoryBytes');
    const gpuMemoryBudget = asGpuMemoryBudget(readOwnField(value, 'gpuMemoryBudget'));
    if (
        !isNonEmptyString(platform) ||
        !isNonEmptyString(release) ||
        !isNonEmptyString(arch) ||
        !isNonEmptyString(cpuModel) ||
        !isNonNegativeSafeInt(cpuCores) ||
        !isNonNegativeSafeInt(totalMemoryBytes)
    ) {
        throw new TypeError(COLLECT_ERROR);
    }
    return { platform, release, arch, cpuModel, cpuCores, totalMemoryBytes, gpuMemoryBudget };
};

const asCrashContext = (value: unknown): DiagnosticReportCrashContext => {
    if (!isPlainObject(value)) {
        throw new TypeError(COLLECT_ERROR);
    }
    const crashedPreviously: unknown = readOwnField(value, 'crashedPreviously');
    const startedAt: unknown = readOwnField(value, 'startedAt');
    const projectOpen: unknown = readOwnField(value, 'projectOpen');
    const rawPlugins: unknown = readOwnField(value, 'loadingPlugins');
    if (
        typeof crashedPreviously !== 'boolean' ||
        (startedAt !== undefined && !isNonEmptyString(startedAt)) ||
        (projectOpen !== undefined && typeof projectOpen !== 'boolean') ||
        !Array.isArray(rawPlugins)
    ) {
        throw new TypeError(COLLECT_ERROR);
    }
    const loadingPlugins = rawPlugins.map(asPluginEntry);
    const base: {
        crashedPreviously: boolean;
        startedAt?: string;
        projectOpen?: boolean;
        loadingPlugins: readonly SafeStartPluginEntry[];
    } = { crashedPreviously, loadingPlugins };
    if (startedAt !== undefined) {
        base.startedAt = startedAt;
    }
    if (projectOpen !== undefined) {
        base.projectOpen = projectOpen;
    }
    return base;
};

const asCrashDumpSummary = (value: unknown): CrashDumpSummary => {
    if (!isPlainObject(value)) {
        throw new TypeError(COLLECT_ERROR);
    }
    const fileName: unknown = readOwnField(value, 'fileName');
    const sizeBytes: unknown = readOwnField(value, 'sizeBytes');
    const modifiedAt: unknown = readOwnField(value, 'modifiedAt');
    if (!isNonEmptyString(fileName) || !isNonNegativeSafeInt(sizeBytes) || !isNonEmptyString(modifiedAt)) {
        throw new TypeError(COLLECT_ERROR);
    }
    return { fileName, sizeBytes, modifiedAt };
};

const asCrashDumpsInfo = (value: unknown): CrashDumpsInfo => {
    if (!isPlainObject(value)) {
        throw new TypeError(COLLECT_ERROR);
    }
    const enabled: unknown = readOwnField(value, 'enabled');
    const excludedByDefaultReason: unknown = readOwnField(value, 'excludedByDefaultReason');
    const rawDumps: unknown = readOwnField(value, 'dumps');
    if (
        typeof enabled !== 'boolean' ||
        !isNonEmptyString(excludedByDefaultReason) ||
        !Array.isArray(rawDumps)
    ) {
        throw new TypeError(COLLECT_ERROR);
    }
    return {
        enabled,
        excludedByDefaultReason,
        dumps: rawDumps.map(asCrashDumpSummary),
    };
};

const asLogEntry = (value: unknown): DiagnosticLogEntry => {
    if (!isPlainObject(value)) {
        throw new TypeError(COLLECT_ERROR);
    }
    const timestamp: unknown = readOwnField(value, 'timestamp');
    const level: unknown = readOwnField(value, 'level');
    const message: unknown = readOwnField(value, 'message');
    if (
        !isNonEmptyString(timestamp) ||
        (level !== 'warn' && level !== 'error') ||
        typeof message !== 'string'
    ) {
        throw new TypeError(COLLECT_ERROR);
    }
    return { timestamp, level, message };
};

const asShellSnapshot = (value: unknown): DiagnosticReportShellSnapshot => {
    if (!isPlainObject(value)) {
        throw new TypeError(COLLECT_ERROR);
    }
    const collectedAt: unknown = readOwnField(value, 'collectedAt');
    const appVersion: unknown = readOwnField(value, 'appVersion');
    const rawErrors: unknown = readOwnField(value, 'recentMainErrors');
    if (!isNonEmptyString(collectedAt) || !isNonEmptyString(appVersion) || !Array.isArray(rawErrors)) {
        throw new TypeError(COLLECT_ERROR);
    }
    return {
        collectedAt,
        appVersion,
        versions: asVersions(readOwnField(value, 'versions')),
        system: asSystemInfo(readOwnField(value, 'system')),
        crashContext: asCrashContext(readOwnField(value, 'crashContext')),
        crashDumps: asCrashDumpsInfo(readOwnField(value, 'crashDumps')),
        recentMainErrors: rawErrors.map(asLogEntry),
    };
};

const asSaveResult = (value: unknown): DiagnosticReportSaveResult => {
    if (!isPlainObject(value)) {
        throw new TypeError(SAVE_ERROR);
    }
    const status: unknown = readOwnField(value, 'status');
    if (status === 'cancelled') {
        return { status: 'cancelled' };
    }
    if (status === 'saved') {
        const fileName: unknown = readOwnField(value, 'fileName');
        if (isNonEmptyString(fileName)) {
            return { status: 'saved', fileName };
        }
    }
    throw new TypeError(SAVE_ERROR);
};

export const createDiagnosticReportBridge = (ipc: RendererIpc): SourdawBridge['diagnosticReport'] => ({
    collect: async () => asShellSnapshot(await ipc.invoke(DIAGNOSTIC_REPORT_COLLECT_CHANNEL)),
    save: async (content, defaultFileName) =>
        asSaveResult(await ipc.invoke(DIAGNOSTIC_REPORT_SAVE_CHANNEL, content, defaultFileName)),
});
