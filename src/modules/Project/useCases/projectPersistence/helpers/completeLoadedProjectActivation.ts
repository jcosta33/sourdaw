import { executeAppAction } from '#/modules/Command/useCases';
import { persistCrdtProject, startCrdtAutoSave } from '#/modules/CrdtDocument/useCases';
import { readLegacyChordTrackMigration } from '#/modules/MIDI/useCases';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { getDurableProjectOwnerId } from '../../getDurableProjectOwnerId';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';
import { readProjectIdentityTransitionDependencies } from '../readProjectIdentityTransitionDependencies';

import { setAutoSaveHandle } from './autoSaveHandle';
import { stopActiveAutoSave } from './stopActiveAutoSave';

async function runLegacyChordTrackMigration(
    rootDoc: { chordTrack?: unknown } | undefined,
    isCurrent: () => boolean
): Promise<boolean> {
    if (!rootDoc || Object.hasOwn(rootDoc, 'chordTrack')) {
        return true;
    }
    const migration = readLegacyChordTrackMigration();
    if (!migration) {
        return true;
    }
    await executeAppAction(migration.action, {
        shouldExecute: isCurrent,
        skipMacroRecording: true,
        skipUndo: true,
    });
    if (!isCurrent()) {
        return false;
    }
    await persistCrdtProject();
    if (!isCurrent()) {
        return false;
    }
    migration.remove();
    return true;
}

function resolveMediaActivationDirectory(
    activeDirectory: PreparedProjectDirectoryRead | undefined,
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined
): PreparedProjectDirectoryRead | undefined {
    if (activeDirectory) {
        return activeDirectory;
    }
    if (browserFallbackDirectory && browserFallbackDirectory.media.size > 0) {
        return browserFallbackDirectory;
    }
    return undefined;
}

async function activateLoadedOriginalMedia(
    activeDirectory: PreparedProjectDirectoryRead | undefined,
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined,
    isTransactionCurrent: () => boolean
): Promise<boolean> {
    const mediaDir = resolveMediaActivationDirectory(activeDirectory, browserFallbackDirectory);
    if (!mediaDir) {
        return true;
    }
    await projectOriginalMediaPort.activate(mediaDir.projectId, [...mediaDir.media.keys()], isTransactionCurrent);
    return isTransactionCurrent();
}

async function finalizeMigrationAndAutoSave(
    activeDirectory: PreparedProjectDirectoryRead | undefined,
    directoryDurable: boolean,
    rootDoc: { chordTrack?: unknown } | undefined,
    isTransactionCurrent: () => boolean
): Promise<boolean> {
    // Legacy chord migration writes to CRDT persistence, and autosave
    // begins incremental persistence; both wait until a directory load has
    // finalized its replacement durability.
    if (activeDirectory && !directoryDurable) {
        return true;
    }
    if (!(await runLegacyChordTrackMigration(rootDoc, isTransactionCurrent))) {
        return false;
    }
    stopActiveAutoSave();
    setAutoSaveHandle(startCrdtAutoSave());
    return true;
}

/** Resume durable asset handoffs, activate media, migrate chord track, start autosave, and clear load failure. */
export async function completeLoadedProjectActivation({
    activeDirectory,
    browserFallbackDirectory,
    directoryDurable,
    rootDoc,
    signal,
    isTransactionCurrent,
}: {
    activeDirectory: PreparedProjectDirectoryRead | undefined;
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined;
    directoryDurable: boolean;
    rootDoc: { chordTrack?: unknown } | undefined;
    signal: AbortSignal;
    isTransactionCurrent: () => boolean;
}): Promise<boolean> {
    const durableOwnerId = getDurableProjectOwnerId();
    if (!isTransactionCurrent() || (!durableOwnerId && (!activeDirectory || directoryDurable))) {
        return false;
    }
    if (durableOwnerId) {
        const { resumeDurableAssetOwnerHandoffsAfterProjectLoad } = readProjectIdentityTransitionDependencies();
        await resumeDurableAssetOwnerHandoffsAfterProjectLoad?.({
            ownerId: durableOwnerId,
            isCurrent: () => isTransactionCurrent() && getDurableProjectOwnerId() === durableOwnerId,
            signal,
        });
        if (!isTransactionCurrent()) {
            return false;
        }
    }
    if (!(await activateLoadedOriginalMedia(activeDirectory, browserFallbackDirectory, isTransactionCurrent))) {
        return false;
    }
    if (!(await finalizeMigrationAndAutoSave(activeDirectory, directoryDurable, rootDoc, isTransactionCurrent))) {
        return false;
    }
    if (projectLoadFailureStore.value !== null) {
        projectLoadFailureStore.set(null);
    }
    return true;
}
