import { logger } from '#/infra/logger/appLogger';
import {
    captureDurableDocumentWitness,
    durableDocumentMatchesLiveIgnoringSaveWrites,
} from '#/modules/CrdtDocument/useCases';

import { lastSavedProjectWitnessStore } from '../../../repositories/project/lastSavedProjectWitnessStore';

function captureCleanProjectWitness(): string | null {
    const witness = typeof captureDurableDocumentWitness === 'function' ? captureDurableDocumentWitness() : '';
    return typeof witness === 'string' && witness.length > 0 ? witness : null;
}

async function recordCleanProjectWitness(
    projectId: string | undefined,
    capturedWitness?: string | null
): Promise<void> {
    const witness = capturedWitness !== undefined ? capturedWitness : captureCleanProjectWitness();
    if (!projectId || !witness) {
        return;
    }
    try {
        await lastSavedProjectWitnessStore.write(projectId, witness);
    } catch (error) {
        logger.warn('[savedProjectWitness] Failed to record clean project witness:', error);
    }
}

async function checkUnsavedChangesAgainstCleanWitness(
    projectId: string | undefined
): Promise<'dirty' | 'clean' | 'absent'> {
    if (!projectId) {
        return 'absent';
    }
    let storedWitness: string | null = null;
    try {
        storedWitness = await lastSavedProjectWitnessStore.read(projectId);
    } catch (error) {
        logger.warn('[savedProjectWitness] Failed to read clean project witness:', error);
        return 'absent';
    }
    if (!storedWitness) {
        return 'absent';
    }
    if (typeof durableDocumentMatchesLiveIgnoringSaveWrites !== 'function') {
        return 'clean';
    }
    return durableDocumentMatchesLiveIgnoringSaveWrites(storedWitness) ? 'clean' : 'dirty';
}

async function resolveLoadedDirtyState(input: {
    projectId: string | undefined;
    hasDirectorySource: boolean;
    initialMarkDirtyAfterLoad: boolean;
    isCurrent: () => boolean;
}): Promise<{ aborted: true } | { aborted: false; markDirtyAfterLoad: boolean }> {
    let markDirtyAfterLoad = input.initialMarkDirtyAfterLoad;
    if (!input.hasDirectorySource) {
        const witnessStatus = await checkUnsavedChangesAgainstCleanWitness(input.projectId);
        if (!input.isCurrent()) {
            return { aborted: true };
        }
        if (witnessStatus === 'dirty') {
            markDirtyAfterLoad = true;
        } else if (witnessStatus === 'absent') {
            await recordCleanProjectWitness(input.projectId);
            if (!input.isCurrent()) {
                return { aborted: true };
            }
        }
    } else if (!markDirtyAfterLoad) {
        await recordCleanProjectWitness(input.projectId);
        if (!input.isCurrent()) {
            return { aborted: true };
        }
    }
    return { aborted: false, markDirtyAfterLoad };
}

export const savedProjectWitness = {
    captureCleanProjectWitness,
    recordCleanProjectWitness,
    checkUnsavedChangesAgainstCleanWitness,
    resolveLoadedDirtyState,
};
