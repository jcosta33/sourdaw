import { type QuarantinedPlugin, type ScannedPlugin } from '../../../models/ScannedPlugin';
import { getDefaultPluginPaths } from '../../../repositories/pluginBridge/getDefaultPluginPaths';
import { getPluginFolderGrants } from '../../../repositories/pluginBridge/getPluginFolderGrants';
import { isScanPathAuthorized } from '../../../repositories/pluginBridge/isScanPathAuthorized';
import { scanPlugins } from '../../../repositories/pluginBridge/scanPlugins';
import { type ScanResult } from '../../../repositories/pluginBridge/types';
import { type PluginScanState, pluginScanStore } from '../../../stores/pluginScanStore';

import { getState } from './helpers';
import { isWithinFolder } from './isWithinFolder';
import { scanCancellation, type ScanCancellationToken } from './scanCancellation';

const TIME_LIMIT_EXCEEDED_ERROR = 'Plugin scan time limit exceeded';
const CANCELLED_NOTICE = 'Plugin scan cancelled';

/** A plugin's format-scoped identity, the key the native list is unique on. */
function pluginIdentity(plugin: ScannedPlugin): string {
    // NUL cannot appear in either field, so no two pairs can collide by
    // concatenation — the separator the native bundle keys use, for the reason.
    return `${plugin.format}\u0000${plugin.descriptor_id}`;
}

/**
 * The rows the browser holds once accumulated scan chunks are applied.
 *
 * A complete walk enumerated everything installed, so it replaces the list.
 * An incomplete one is authoritative only for `reachedPaths` and claimed
 * format-scoped identities, preserving every unreached row.
 */
function mergeScanChunksIntoList(
    previous: ScannedPlugin[],
    accumulatedPlugins: ScannedPlugin[],
    reachedPaths: readonly string[],
    complete: boolean
): ScannedPlugin[] {
    if (complete) {
        return accumulatedPlugins;
    }
    const reachedSet = new Set(reachedPaths);
    const freshIdentities = new Set(
        accumulatedPlugins.filter((plugin) => plugin.descriptor_id !== '').map(pluginIdentity)
    );
    const survivors = previous.filter(
        (plugin) => !reachedSet.has(plugin.path) && !freshIdentities.has(pluginIdentity(plugin))
    );
    return [...survivors, ...accumulatedPlugins];
}

function appendUniquePlugins(
    accumulatedPlugins: ScannedPlugin[],
    accumulatedIdentities: Set<string>,
    incoming: readonly ScannedPlugin[]
): void {
    for (const plugin of incoming) {
        if (plugin.descriptor_id === '') {
            accumulatedPlugins.push(plugin);
            continue;
        }
        const identity = pluginIdentity(plugin);
        if (!accumulatedIdentities.has(identity)) {
            accumulatedIdentities.add(identity);
            accumulatedPlugins.push(plugin);
        }
    }
}

function appendUniqueStrings(target: string[], incoming: readonly string[]): void {
    for (const item of incoming) {
        if (!target.includes(item)) {
            target.push(item);
        }
    }
}

type ChunkAccumulation = {
    plugins: ScannedPlugin[];
    identities: Set<string>;
    reachedPaths: string[];
    errors: string[];
    notices: string[];
    quarantined: QuarantinedPlugin[];
    lastResult: ScanResult | null;
    abortedReason: string | null;
};

async function runChunkedScan(
    allPaths: string[],
    retryQuarantined: boolean,
    availableGrantPaths: readonly string[],
    cancellation: ScanCancellationToken,
    accumulated: ChunkAccumulation
): Promise<void> {
    let offset = 0;

    while (!cancellation.isCancelled()) {
        const attempt =
            offset === 0
                ? retryQuarantined
                    ? await scanPlugins(allPaths, true)
                    : await scanPlugins(allPaths)
                : await scanPlugins(allPaths, retryQuarantined, offset);
        if (!attempt.ran) {
            accumulated.abortedReason = attempt.reason;
            return;
        }

        const { result } = attempt;
        accumulated.lastResult = result;
        appendUniquePlugins(accumulated.plugins, accumulated.identities, result.plugins);
        accumulated.reachedPaths.push(...result.scanned_paths);
        appendUniqueStrings(accumulated.notices, result.notices);
        accumulated.quarantined = result.quarantined;

        const nextOffset =
            !result.complete && typeof result.next_offset === 'number' && result.next_offset > offset
                ? result.next_offset
                : null;
        if (nextOffset === null) {
            accumulated.errors.push(...result.errors);
            return;
        }

        for (const err of result.errors) {
            if (err !== TIME_LIMIT_EXCEEDED_ERROR) {
                accumulated.errors.push(err);
            }
        }
        if (cancellation.isCancelled()) {
            return;
        }

        const scanned = result.scanned_candidates ?? nextOffset;
        const total = result.total_candidates ?? nextOffset;
        pluginScanStore.update((current) => {
            const currentState = current ?? getState();
            const stillGranted = new Set(currentState.grantedFolders.map((folder) => folder.path));
            const removedFolders = availableGrantPaths.filter((folder) => !stillGranted.has(folder));
            return {
                ...currentState,
                scanProgress: { scanned, total },
                quarantined: accumulated.quarantined,
                scannedPlugins: mergeScanChunksIntoList(
                    currentState.scannedPlugins,
                    accumulated.plugins,
                    accumulated.reachedPaths,
                    false
                ).filter((plugin) => !removedFolders.some((folder) => isWithinFolder(plugin.path, folder))),
            };
        });
        offset = nextOffset;
    }
}

function applySettledScanToStore(params: {
    currentState: PluginScanState;
    scanPathsBeforeScan: readonly string[];
    defaultPaths: readonly string[];
    availableGrantPaths: readonly string[];
    refusedPathNotice: readonly string[];
    accumulated: ChunkAccumulation;
    cancelled: boolean;
}): PluginScanState {
    const {
        currentState,
        scanPathsBeforeScan,
        defaultPaths,
        availableGrantPaths,
        refusedPathNotice,
        accumulated,
        cancelled,
    } = params;
    const removedScanPaths = new Set(
        scanPathsBeforeScan.filter((scan_path) => !currentState.scanPaths.includes(scan_path))
    );
    const scanPaths = [...new Set([...currentState.scanPaths, ...defaultPaths])].filter(
        (scan_path) => !removedScanPaths.has(scan_path)
    );
    const stillGranted = new Set(currentState.grantedFolders.map((folder) => folder.path));
    const removedFolders = availableGrantPaths.filter((folder) => !stillGranted.has(folder));
    const scanComplete = !cancelled && accumulated.lastResult?.complete === true;
    const notices = cancelled
        ? [...refusedPathNotice, ...accumulated.notices, CANCELLED_NOTICE]
        : [...refusedPathNotice, ...accumulated.notices];

    return {
        ...currentState,
        scanPaths,
        isScanning: false,
        scanProgress: null,
        errors: accumulated.errors,
        notices,
        quarantined: accumulated.lastResult !== null ? accumulated.quarantined : currentState.quarantined,
        scannedPlugins: mergeScanChunksIntoList(
            currentState.scannedPlugins,
            accumulated.plugins,
            accumulated.reachedPaths,
            scanComplete
        ).filter((plugin) => !removedFolders.some((folder) => isWithinFolder(plugin.path, folder))),
        lastScanTime: accumulated.lastResult !== null ? Date.now() : currentState.lastScanTime,
        scanComplete,
    };
}

export type StartPluginScanOptions = {
    /**
     * Clear every quarantine record among this run's candidates before the
     * scan helper runs, giving a binary whose helper previously crashed or
     * timed out one more attempt (#2911). Omitted is the default incremental
     * scan, which skips a quarantined candidate without ever clearing its
     * record.
     */
    readonly retryQuarantined?: boolean;
};

export async function startPluginScan(options: StartPluginScanOptions = {}): Promise<void> {
    const state = getState();
    // In-flight guard: a scan already running owns the store. A second start
    // would race the first's awaited completion and overwrite its result
    // (last-writer-wins on scannedPlugins/scanPaths/isScanning).
    if (state.isScanning) {
        return;
    }
    pluginScanStore.set({ ...state, isScanning: true, scanProgress: null, errors: [], notices: [] });
    const cancellation = scanCancellation.begin();
    const accumulated: ChunkAccumulation = {
        plugins: [],
        identities: new Set(),
        reachedPaths: [],
        errors: [],
        notices: [],
        quarantined: [],
        lastResult: null,
        abortedReason: null,
    };
    let scanPathsBeforeScan: string[] = [];
    let defaultPaths: string[] = [];
    let availableGrantPaths: string[] = [];
    let refusedPathNotice: string[] = [];

    try {
        defaultPaths = await getDefaultPluginPaths();
        scanPathsBeforeScan = getState().scanPaths;
        const authorizations = await Promise.all(
            scanPathsBeforeScan.map(async (scan_path) => ({
                path: scan_path,
                authorized: await isScanPathAuthorized(scan_path),
            }))
        );
        const refusedPaths = authorizations.filter((item) => !item.authorized).map((item) => item.path);
        const authorizedScanPaths = authorizations.filter((item) => item.authorized).map((item) => item.path);
        refusedPathNotice =
            refusedPaths.length > 0
                ? [
                      `Skipped ${refusedPaths.length} saved scan path(s) the app is not allowed to scan: ${refusedPaths.join(', ')}`,
                  ]
                : [];
        const grants = await getPluginFolderGrants();
        availableGrantPaths = grants.filter((grant) => grant.unavailable_reason === null).map((grant) => grant.path);
        pluginScanStore.update((current) => ({
            ...(current ?? getState()),
            grantedFolders: grants.map((grant) => ({ path: grant.path, unavailableReason: grant.unavailable_reason })),
        }));
        const allPaths = [...new Set([...authorizedScanPaths, ...defaultPaths, ...availableGrantPaths])];

        if (allPaths.length === 0) {
            pluginScanStore.update((current) => ({
                ...(current ?? getState()),
                isScanning: false,
                scanProgress: null,
                errors: ['No plugin paths configured'],
                notices: [],
            }));
            return;
        }

        await runChunkedScan(
            allPaths,
            options.retryQuarantined === true,
            availableGrantPaths,
            cancellation,
            accumulated
        );

        if (cancellation.isCancelled()) {
            pluginScanStore.update((current) =>
                applySettledScanToStore({
                    currentState: current ?? getState(),
                    scanPathsBeforeScan,
                    defaultPaths,
                    availableGrantPaths,
                    refusedPathNotice,
                    accumulated,
                    cancelled: true,
                })
            );
            return;
        }

        const abortedReason = accumulated.abortedReason;
        if (abortedReason !== null && accumulated.lastResult === null) {
            pluginScanStore.update((current) => ({
                ...(current ?? getState()),
                isScanning: false,
                scanProgress: null,
                errors: [abortedReason],
                notices: [],
            }));
            return;
        }

        if (abortedReason !== null) {
            accumulated.errors.push(abortedReason);
        }

        pluginScanStore.update((current) =>
            applySettledScanToStore({
                currentState: current ?? getState(),
                scanPathsBeforeScan,
                defaultPaths,
                availableGrantPaths,
                refusedPathNotice,
                accumulated,
                cancelled: false,
            })
        );
    } catch (error) {
        if (cancellation.isCancelled()) {
            pluginScanStore.update((current) =>
                applySettledScanToStore({
                    currentState: current ?? getState(),
                    scanPathsBeforeScan,
                    defaultPaths,
                    availableGrantPaths,
                    refusedPathNotice,
                    accumulated,
                    cancelled: true,
                })
            );
            return;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (accumulated.lastResult !== null) {
            accumulated.errors.push(message);
            pluginScanStore.update((current) =>
                applySettledScanToStore({
                    currentState: current ?? getState(),
                    scanPathsBeforeScan,
                    defaultPaths,
                    availableGrantPaths,
                    refusedPathNotice,
                    accumulated,
                    cancelled: false,
                })
            );
            return;
        }
        pluginScanStore.update((current) => ({
            ...(current ?? getState()),
            isScanning: false,
            scanProgress: null,
            errors: [message],
            notices: [],
        }));
    } finally {
        scanCancellation.end(cancellation);
    }
}
