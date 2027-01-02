import { type QuarantinedPlugin, type ScannedPlugin } from '../../../models/ScannedPlugin';
import { getDefaultPluginPaths } from '../../../repositories/pluginBridge/getDefaultPluginPaths';
import { getPluginFolderGrants } from '../../../repositories/pluginBridge/getPluginFolderGrants';
import { isScanPathAuthorized } from '../../../repositories/pluginBridge/isScanPathAuthorized';
import { type PluginScanAttempt, scanPlugins } from '../../../repositories/pluginBridge/scanPlugins';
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

function invokeScanChunk(allPaths: string[], retryQuarantined: boolean, offset: number): Promise<PluginScanAttempt> {
    if (offset > 0) {
        return scanPlugins(allPaths, retryQuarantined, offset);
    }
    if (retryQuarantined) {
        return scanPlugins(allPaths, true);
    }
    return scanPlugins(allPaths);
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

type RunChunkedScanParams = {
    allPaths: string[];
    retryQuarantined: boolean;
    availableGrantPaths: readonly string[];
    cancellation: ScanCancellationToken;
    accumulated: ChunkAccumulation;
};

function filterOutRemovedFolders(
    plugins: readonly ScannedPlugin[],
    removedFolders: readonly string[]
): ScannedPlugin[] {
    return plugins.filter((plugin) => !removedFolders.some((folder) => isWithinFolder(plugin.path, folder)));
}

function publishChunkProgress(
    result: ScanResult,
    nextOffset: number,
    availableGrantPaths: readonly string[],
    accumulated: ChunkAccumulation
): void {
    const scanned = result.scanned_candidates ?? nextOffset;
    const total = result.total_candidates ?? nextOffset;
    pluginScanStore.update((current) => {
        const currentState = current ?? getState();
        const stillGranted = new Set(currentState.grantedFolders.map((folder) => folder.path));
        const removedFolders = availableGrantPaths.filter((folder) => !stillGranted.has(folder));
        const merged = mergeScanChunksIntoList(
            currentState.scannedPlugins,
            accumulated.plugins,
            accumulated.reachedPaths,
            false
        );
        return {
            ...currentState,
            scanProgress: { scanned, total },
            quarantined: accumulated.quarantined,
            scannedPlugins: filterOutRemovedFolders(merged, removedFolders),
        };
    });
}

async function runChunkedScan(params: RunChunkedScanParams): Promise<void> {
    const { allPaths, retryQuarantined, availableGrantPaths, cancellation, accumulated } = params;
    let offset = 0;

    while (!cancellation.isCancelled()) {
        const attempt = await invokeScanChunk(allPaths, retryQuarantined, offset);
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

        let nextOffset: number | null = null;
        if (!result.complete && typeof result.next_offset === 'number' && result.next_offset > offset) {
            nextOffset = result.next_offset;
        }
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

        publishChunkProgress(result, nextOffset, availableGrantPaths, accumulated);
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
    const scanPaths: string[] = [];
    for (const scan_path of new Set([...currentState.scanPaths, ...defaultPaths])) {
        if (!removedScanPaths.has(scan_path)) {
            scanPaths.push(scan_path);
        }
    }
    const stillGranted = new Set(currentState.grantedFolders.map((folder) => folder.path));
    const removedFolders = availableGrantPaths.filter((folder) => !stillGranted.has(folder));
    const scanComplete = !cancelled && accumulated.lastResult?.complete === true;
    const notices = [...refusedPathNotice, ...accumulated.notices];
    if (cancelled) {
        notices.push(CANCELLED_NOTICE);
    }

    let quarantined = currentState.quarantined;
    let lastScanTime = currentState.lastScanTime;
    if (accumulated.lastResult !== null) {
        quarantined = accumulated.quarantined;
        lastScanTime = Date.now();
    }

    const merged = mergeScanChunksIntoList(
        currentState.scannedPlugins,
        accumulated.plugins,
        accumulated.reachedPaths,
        scanComplete
    );

    return {
        ...currentState,
        scanPaths,
        isScanning: false,
        scanProgress: null,
        errors: accumulated.errors,
        notices,
        quarantined,
        scannedPlugins: filterOutRemovedFolders(merged, removedFolders),
        lastScanTime,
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

type ScanSettlementContext = {
    scanPathsBeforeScan: string[];
    defaultPaths: string[];
    availableGrantPaths: string[];
    refusedPathNotice: string[];
    accumulated: ChunkAccumulation;
};

function commitSettledScan(ctx: ScanSettlementContext, cancelled: boolean): void {
    pluginScanStore.update((current) =>
        applySettledScanToStore({
            currentState: current ?? getState(),
            ...ctx,
            cancelled,
        })
    );
}

function commitAbortError(errorMessage: string): void {
    pluginScanStore.update((current) => {
        const currentState = current ?? getState();
        return {
            ...currentState,
            isScanning: false,
            scanProgress: null,
            errors: [errorMessage],
            notices: [],
        };
    });
}

async function resolveScanRoots(ctx: ScanSettlementContext): Promise<string[]> {
    ctx.defaultPaths = await getDefaultPluginPaths();
    ctx.scanPathsBeforeScan = getState().scanPaths;
    const authorizations = await Promise.all(
        ctx.scanPathsBeforeScan.map(async (scan_path) => ({
            path: scan_path,
            authorized: await isScanPathAuthorized(scan_path),
        }))
    );
    const refusedPaths = authorizations.filter((item) => !item.authorized).map((item) => item.path);
    const authorizedScanPaths = authorizations.filter((item) => item.authorized).map((item) => item.path);
    if (refusedPaths.length > 0) {
        const pathList = refusedPaths.join(', ');
        ctx.refusedPathNotice = [
            `Skipped ${refusedPaths.length} saved scan path(s) the app is not allowed to scan: ${pathList}`,
        ];
    }
    const grants = await getPluginFolderGrants();
    ctx.availableGrantPaths = grants.filter((grant) => grant.unavailable_reason === null).map((grant) => grant.path);
    pluginScanStore.update((current) => {
        const currentState = current ?? getState();
        return {
            ...currentState,
            grantedFolders: grants.map((grant) => ({ path: grant.path, unavailableReason: grant.unavailable_reason })),
        };
    });
    return [...new Set([...authorizedScanPaths, ...ctx.defaultPaths, ...ctx.availableGrantPaths])];
}

function handleScanError(ctx: ScanSettlementContext, cancellation: ScanCancellationToken, error: unknown): void {
    if (cancellation.isCancelled()) {
        commitSettledScan(ctx, true);
        return;
    }
    let message = String(error);
    if (error instanceof Error) {
        message = error.message;
    }
    if (ctx.accumulated.lastResult !== null) {
        ctx.accumulated.errors.push(message);
        commitSettledScan(ctx, false);
        return;
    }
    commitAbortError(message);
}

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
    const ctx: ScanSettlementContext = {
        scanPathsBeforeScan: [],
        defaultPaths: [],
        availableGrantPaths: [],
        refusedPathNotice: [],
        accumulated: {
            plugins: [],
            identities: new Set(),
            reachedPaths: [],
            errors: [],
            notices: [],
            quarantined: [],
            lastResult: null,
            abortedReason: null,
        },
    };

    try {
        const allPaths = await resolveScanRoots(ctx);
        if (cancellation.isCancelled()) {
            commitSettledScan(ctx, true);
            return;
        }
        if (allPaths.length === 0) {
            commitAbortError('No plugin paths configured');
            return;
        }

        await runChunkedScan({
            allPaths,
            retryQuarantined: options.retryQuarantined === true,
            availableGrantPaths: ctx.availableGrantPaths,
            cancellation,
            accumulated: ctx.accumulated,
        });
        if (cancellation.isCancelled()) {
            commitSettledScan(ctx, true);
            return;
        }

        const abortedReason = ctx.accumulated.abortedReason;
        if (abortedReason !== null && ctx.accumulated.lastResult === null) {
            commitAbortError(abortedReason);
            return;
        }
        if (abortedReason !== null) {
            ctx.accumulated.errors.push(abortedReason);
        }
        commitSettledScan(ctx, false);
    } catch (error) {
        handleScanError(ctx, cancellation, error);
    } finally {
        scanCancellation.end(cancellation);
    }
}
