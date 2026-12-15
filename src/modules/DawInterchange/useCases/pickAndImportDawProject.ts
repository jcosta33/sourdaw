import { logger } from '#/infra/logger/appLogger';
import { projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import {
    pendingProjectReplacements,
    pickFiles,
    runProjectLoadTransaction,
    saveProjectBeforeReplacement,
} from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { importDawProject } from './importDawProject';

let latestPickIntent = 0;

type ProjectLoadTransaction = ReturnType<typeof runProjectLoadTransaction>;

async function readDawProjectFileBuffer(
    file: File,
    transaction: ProjectLoadTransaction,
    shouldContinue: () => boolean
): Promise<ArrayBuffer | null> {
    try {
        return await file.arrayBuffer();
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        const stillCurrent = shouldContinue();
        transaction.abandon();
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
    const transaction = runProjectLoadTransaction();
    // Choosing the open project's Recent entry from here on withdraws the import.
    const isStillChosen = pendingProjectReplacements.capture();
    function isPickStillIntended(): boolean {
        return pickIntent === latestPickIntent && isStillChosen();
    }
    function shouldContinue(): boolean {
        return transaction.canActivate() && isPickStillIntended();
    }
    // The import replaces the open project: pre-save it first (audit #568 F2).
    // A failed save, or one that resolved with the project still dirty (a
    // plugin capture rejected before commit keeps that edit uncaptured), asks
    // whether to leave without saving; Cancel keeps the project open.
    const outgoingProject = await saveProjectBeforeReplacement();
    if (outgoingProject === 'stay' || !shouldContinue()) {
        transaction.abandon();
        return false;
    }
    const buffer = await readDawProjectFileBuffer(file, transaction, shouldContinue);
    if (buffer === null) {
        return false;
    }
    if (!shouldContinue()) {
        transaction.abandon();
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
}
