import { logger } from '#/infra/logger/appLogger';
import { projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import {
    pendingProjectReplacements,
    pickFiles,
    runProjectLoadTransaction,
    settleOutgoingProject,
} from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { importDawProject } from './importDawProject';

let latestPickIntent = 0;

type OutgoingProjectSettlement = Awaited<ReturnType<typeof settleOutgoingProject>>;

async function settleOutgoingProjectBeforeImport(
    abandonTransaction: () => void,
    shouldContinue: () => boolean
): Promise<OutgoingProjectSettlement> {
    try {
        return await settleOutgoingProject({ shouldContinue });
    } catch (error) {
        const stillCurrent = shouldContinue();
        abandonTransaction();
        if (stillCurrent) {
            notifyUser('Failed to save open project before importing DAWproject file', 'error');
        }
        logger.warn('[pickAndImportDawProject] pre-save failure', error);
        return 'stay';
    }
}

async function readDawProjectFileBuffer(
    file: File,
    abandonTransaction: () => void,
    shouldContinue: () => boolean
): Promise<ArrayBuffer | null> {
    try {
        return await file.arrayBuffer();
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        const stillCurrent = shouldContinue();
        abandonTransaction();
        if (stillCurrent) {
            notifyUser(`Failed to read DAWproject file: ${message}`, 'error');
        }
        logger.warn('[pickAndImportDawProject] file read failure', error);
        return null;
    }
}

export async function pickAndImportDawProject(): Promise<boolean> {
    const files = await pickFiles({
        multiple: false,
        filters: [{ name: 'DAWproject', extensions: ['dawproject'] }],
    });
    const file = files?.[0];
    if (!file) {
        return false;
    }
    if (!projectStore.value || projectStore.value.loading || projectLoadFailureStore.value !== null) {
        return false;
    }
    const pickIntent = ++latestPickIntent;
    // Allocate the replacement transaction at user intent time (immediately after
    // the file is chosen), so any replacement chosen during pre-save or File read
    // supersedes this load instead of letting a late-completing read overwrite it.
    const transaction = runProjectLoadTransaction({ trackPrePrepareIntent: true });
    let abandoned = false;
    function abandonTransaction(): void {
        if (!abandoned) {
            abandoned = true;
            transaction.abandon();
        }
    }
    try {
        // Choosing the open project's Recent entry from here on withdraws the import.
        const isStillChosen = pendingProjectReplacements.capture();
        function isPickStillIntended(): boolean {
            return pickIntent === latestPickIntent && isStillChosen();
        }
        function shouldContinue(): boolean {
            return transaction.canActivate() && isPickStillIntended();
        }
        // The import replaces the open project: settle it first (audit #568 F2).
        // A failed save, or one that resolved with the project still dirty (a
        // plugin capture rejected before commit keeps that edit uncaptured), asks
        // whether to leave without saving; Cancel keeps the project open.
        const outgoingProject = await settleOutgoingProjectBeforeImport(abandonTransaction, shouldContinue);
        if (outgoingProject === 'stay' || !shouldContinue()) {
            return false;
        }
        const buffer = await readDawProjectFileBuffer(file, abandonTransaction, shouldContinue);
        if (buffer === null || !shouldContinue()) {
            return false;
        }
        return (
            await importDawProject({
                buffer,
                fileName: file.name,
                outgoingProject,
                shouldProceed: isPickStillIntended,
                transaction,
            })
        ).ok;
    } finally {
        abandonTransaction();
    }
}
