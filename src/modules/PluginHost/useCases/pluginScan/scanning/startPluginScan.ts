import { type ScannedPlugin } from '../../../models/ScannedPlugin';
import { getDefaultPluginPaths } from '../../../repositories/pluginBridge/getDefaultPluginPaths';
import { getPluginFolderGrants } from '../../../repositories/pluginBridge/getPluginFolderGrants';
import { isScanPathAuthorized } from '../../../repositories/pluginBridge/isScanPathAuthorized';
import { scanPlugins } from '../../../repositories/pluginBridge/scanPlugins';
import { type ScanResult } from '../../../repositories/pluginBridge/types';
import { pluginScanStore } from '../../../stores/pluginScanStore';

import { getState } from './helpers';
import { isWithinFolder } from './isWithinFolder';

/** A plugin's format-scoped identity, the key the native list is unique on. */
function pluginIdentity(plugin: ScannedPlugin): string {
    // NUL cannot appear in either field, so no two pairs can collide by
    // concatenation — the separator the native bundle keys use, for the reason.
    return `${plugin.format}\u0000${plugin.descriptor_id}`;
}

/**
 * The rows the browser holds once this result is applied.
 *
 * A complete walk enumerated everything installed, so it replaces the list.
 *
 * An incomplete one is authoritative only for the candidates it reached, so a
 * previous row survives it — the retention the native registry applies to its
 * own rows, which is what keeps the browser and the registry from disagreeing
 * about an installed plugin. Two things end that survival. The walk reached
 * the row's path, so this result restated it. Or a fresh row claims the row's
 * format-scoped identity, which is the same plugin found under another root:
 * the native list never carries two rows for one identity, and consumers rely
 * on that — a descriptor- or name-addressed load resolves the first row of an
 * identity, and the agent device manifest refuses two records for one factory
 * identity. Fresh rows win either way.
 *
 * An empty descriptor id is never an identity: an absent id is no evidence
 * that two files are the same plugin.
 */
function mergeScanResultIntoList(previous: ScannedPlugin[], result: ScanResult): ScannedPlugin[] {
    if (result.complete) {
        return result.plugins;
    }
    const reachedPaths = new Set(result.scanned_paths);
    const freshIdentities = new Set(result.plugins.filter((plugin) => plugin.descriptor_id !== '').map(pluginIdentity));
    const survivors = previous.filter(
        (plugin) => !reachedPaths.has(plugin.path) && !freshIdentities.has(pluginIdentity(plugin))
    );
    return [...survivors, ...result.plugins];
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
    pluginScanStore.set({ ...state, isScanning: true, scanSucceeded: false, errors: [], notices: [] });

    try {
        const defaultPaths = await getDefaultPluginPaths();
        const scanPathsBeforeScan = getState().scanPaths;
        // Saved paths the policy refuses are left out of the request rather
        // than sent to fail: a path saved before the add was policy-gated
        // comes back from the native scan as an unauthorized error on every
        // run — red, destructive, and never fixable from the scan itself.
        // They are named once, on the notice channel, and stay in settings
        // for the user to remove. A query that fails aborts the scan: the
        // partition decides what gets scanned, and guessing either way would
        // silently skip or silently send a path.
        const authorizations = await Promise.all(
            scanPathsBeforeScan.map(async (scan_path) => ({
                path: scan_path,
                authorized: await isScanPathAuthorized(scan_path),
            }))
        );
        const refusedPaths = authorizations
            .filter((authorization) => !authorization.authorized)
            .map((authorization) => authorization.path);
        const authorizedScanPaths = authorizations
            .filter((authorization) => authorization.authorized)
            .map((authorization) => authorization.path);
        // Granted folders join the request only while the native side reports
        // them available: an unavailable one (a removed drive) would come back
        // as a scan error every run, and its reason is already listed in
        // settings beside the folder. A failed query aborts, like the
        // authorization query above.
        const grants = await getPluginFolderGrants();
        const availableGrantPaths = grants
            .filter((grant) => grant.unavailable_reason === null)
            .map((grant) => grant.path);
        // The store mirrors this answer so that, when the result lands, a
        // folder missing from it was removed while the scan ran.
        pluginScanStore.update((current) => ({
            ...(current ?? getState()),
            grantedFolders: grants.map((grant) => ({ path: grant.path, unavailableReason: grant.unavailable_reason })),
        }));
        const allPaths = [...new Set([...authorizedScanPaths, ...defaultPaths, ...availableGrantPaths])];

        if (allPaths.length === 0) {
            pluginScanStore.update((current) => ({
                ...(current ?? getState()),
                isScanning: false,
                errors: ['No plugin paths configured'],
                notices: [],
            }));
            return;
        }

        // Called with one argument by default, matching every call site
        // before this flag existed — existing assertions on the request
        // pin an exact argument list, and a call arity that never changes
        // for an ordinary scan is what keeps that pin meaningful.
        const attempt =
            options.retryQuarantined === true ? await scanPlugins(allPaths, true) : await scanPlugins(allPaths);
        if (!attempt.ran) {
            // No scan ran, so there is no result to apply: everything a scan
            // restates — the plugin list, the paths it merged, the time it
            // finished — stays as it is, and the reason reaches the error
            // channel the scan UI already renders.
            pluginScanStore.update((current) => ({
                ...(current ?? getState()),
                isScanning: false,
                errors: [attempt.reason],
                notices: [],
            }));
            return;
        }
        const { result } = attempt;
        const refusedPathNotice =
            refusedPaths.length > 0
                ? [
                      `Skipped ${refusedPaths.length} saved scan path(s) the app is not allowed to scan: ${refusedPaths.join(', ')}`,
                  ]
                : [];
        pluginScanStore.update((current) => {
            const currentState = current ?? getState();
            const removedScanPaths = new Set(
                scanPathsBeforeScan.filter((scan_path) => !currentState.scanPaths.includes(scan_path))
            );
            const scanPaths = [...new Set([...currentState.scanPaths, ...defaultPaths])].filter(
                (scan_path) => !removedScanPaths.has(scan_path)
            );
            const stillGranted = new Set(currentState.grantedFolders.map((folder) => folder.path));
            const removedFolders = availableGrantPaths.filter((folder) => !stillGranted.has(folder));

            return {
                ...currentState,
                scanPaths,
                isScanning: false,
                errors: result.errors,
                notices: [...refusedPathNotice, ...result.notices],
                // Registry state, not this run's own output: the native side
                // is authoritative for what is quarantined right now, whether
                // this scan reported errors or not.
                quarantined: result.quarantined,
                // A complete result is authoritative for everything installed
                // and replaces the list. An incomplete one is authoritative
                // only for the paths it reached, so a row under a path it
                // never got to survives — exactly the row the native registry
                // keeps, and the registry activation reads from is already
                // rebuilt on that rule. A candidate that failed is reported
                // beside the list, never in front of it — withholding the list
                // over one error hid every other plugin the scan found (#3497).
                // A scan that did not run or threw leaves the list alone, above
                // and below. `lastScanTime` dates the list the store holds, so
                // it advances with this write.
                // A folder removed while the scan ran already dropped its
                // rows, and the loader no longer accepts them; this result
                // must not put them back.
                scannedPlugins: mergeScanResultIntoList(currentState.scannedPlugins, result).filter(
                    (plugin) => !removedFolders.some((folder) => isWithinFolder(plugin.path, folder))
                ),
                lastScanTime: Date.now(),
                scanComplete: result.complete,
                scanSucceeded: result.complete && result.errors.length === 0 && result.quarantined.length === 0,
            };
        });
    } catch (error) {
        pluginScanStore.update((current) => ({
            ...(current ?? getState()),
            isScanning: false,
            errors: [error instanceof Error ? error.message : String(error)],
            // The scan produced no result, so it has nothing to say beyond the
            // failure. Carrying the previous run's notices forward would
            // attribute them to a scan that never reported anything.
            notices: [],
        }));
    }
}
