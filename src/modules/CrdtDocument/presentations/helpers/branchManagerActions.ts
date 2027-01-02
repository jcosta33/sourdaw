import { logger } from '#/infra/logger/appLogger';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type UnreadableStoredDocument } from '../../models/UnreadableStoredDocument';
import { type BranchRecord } from '../../stores/branchStore';
import { deleteBranch } from '../../useCases/crdtBranching/deleteBranch';
import { forkProjectBranch } from '../../useCases/crdtBranching/forkProjectBranch';
import { getBranchBackingDocId } from '../../useCases/crdtBranching/getBranchBackingDocId';
import { mergeBranch } from '../../useCases/crdtBranching/mergeBranch';
import { switchBranch } from '../../useCases/crdtBranching/switchBranch';

import { formatMergeBranchNotice } from './branchLineageLayout';

export type FailureReporter = (verb: string, branchName: string, error: unknown) => void;

export function formatUnreadableBannerMessage(
    unreadableDocs: readonly UnreadableStoredDocument[],
    branches: readonly BranchRecord[]
): string {
    const listedNames: string[] = [];
    let unlistedCount = 0;
    for (const entry of unreadableDocs) {
        const matched = branches.find(
            (candidate) => candidate.rootDocId === entry.docId || getBranchBackingDocId(candidate) === entry.docId
        );
        if (matched) {
            if (!listedNames.includes(matched.name)) {
                listedNames.push(matched.name);
            }
        } else {
            unlistedCount += 1;
        }
    }
    const quotedNames = listedNames.map((name) => `"${name}"`).join(', ');
    const suffix = 'Damaged data was left untouched in storage until deleted.';
    if (listedNames.length > 0 && unlistedCount > 0) {
        return `Could not read stored data for ${quotedNames} (and ${unlistedCount} unlisted). ${suffix}`;
    }
    if (listedNames.length > 0) {
        return `Could not read stored data for ${quotedNames}. ${suffix}`;
    }
    return `Could not read stored data (${unlistedCount} unlisted). ${suffix}`;
}

export function findBranchName(branches: readonly BranchRecord[], branchId: string): string {
    return branches.find((branch) => branch.branchId === branchId)?.name ?? branchId;
}

export function isBranchUnreadable(
    branch: BranchRecord,
    isActive: boolean,
    unreadableDocIds: ReadonlySet<string>
): boolean {
    if (isActive) {
        return false;
    }
    const backingDocId = getBranchBackingDocId(branch);
    return unreadableDocIds.has(branch.rootDocId) || unreadableDocIds.has(backingDocId);
}

export function reportBranchFailure(
    verb: string,
    branchName: string,
    error: unknown,
    setErrorState: (message: string) => void
): void {
    logger.warn(`Failed to ${verb} branch:`, error);
    const hint = 'try again, or free up storage space if the problem persists.';
    setErrorState(`Could not ${verb} branch "${branchName}" — ${hint}`);
}

export async function runBranchCreate(input: {
    requestedName: string;
    setCreating: (creating: boolean) => void;
    clearError: () => void;
    onCreated: () => void;
    reportFailure: FailureReporter;
}): Promise<void> {
    input.setCreating(true);
    input.clearError();
    try {
        await forkProjectBranch(input.requestedName);
        input.onCreated();
    } catch (error) {
        input.reportFailure('create', input.requestedName, error);
    } finally {
        input.setCreating(false);
    }
}

export async function runBranchSwitch(input: {
    branchId: string;
    branchName: string;
    setSwitchingBranchId: (branchId: string | null) => void;
    clearError: () => void;
    reportFailure: FailureReporter;
}): Promise<void> {
    input.setSwitchingBranchId(input.branchId);
    input.clearError();
    try {
        await switchBranch(input.branchId);
    } catch (error) {
        input.reportFailure('switch to', input.branchName, error);
    } finally {
        input.setSwitchingBranchId(null);
    }
}

export async function runBranchMerge(input: {
    sourceBranchId: string;
    sourceName: string;
    targetName: string;
    setMergingBranchId: (branchId: string | null) => void;
    clearError: () => void;
    reportFailure: FailureReporter;
}): Promise<void> {
    input.setMergingBranchId(input.sourceBranchId);
    input.clearError();
    try {
        const outcome = await mergeBranch(input.sourceBranchId);
        if (outcome) {
            const notice = formatMergeBranchNotice(input.sourceName, input.targetName, outcome);
            notifyUser(notice.message, notice.level);
        }
    } catch (error) {
        input.reportFailure('merge', input.sourceName, error);
    } finally {
        input.setMergingBranchId(null);
    }
}

export async function runBranchDelete(input: {
    branchId: string;
    branchName: string;
    clearError: () => void;
    reportFailure: FailureReporter;
}): Promise<void> {
    const confirmed = await confirmUser({
        title: `Delete the branch “${input.branchName}”?`,
        fate: {
            removes: { what: 'This version of the song', detail: 'The other branches stay as they are' },
            undo: 'Not possible',
        },
        confirmLabel: 'Delete branch',
        cancelLabel: 'Cancel',
        variant: 'danger',
    });
    if (!confirmed) {
        return;
    }
    input.clearError();
    try {
        await deleteBranch(input.branchId);
    } catch (error) {
        input.reportFailure('delete', input.branchName, error);
    }
}

export function createBranchActionHandlers(input: {
    branches: readonly BranchRecord[];
    activeBranchId: string;
    activeBranchName: string;
    newBranchName: string;
    creating: boolean;
    isSwitching: boolean;
    isMerging: boolean;
    setNewBranchName: (value: string) => void;
    setCreating: (creating: boolean) => void;
    setSwitchingBranchId: (branchId: string | null) => void;
    setMergingBranchId: (branchId: string | null) => void;
    clearError: () => void;
    reportFailure: FailureReporter;
}) {
    return {
        handleCreate: (): void => {
            const requestedName = input.newBranchName.trim();
            if (requestedName && !input.creating && !input.isSwitching) {
                void runBranchCreate({
                    requestedName,
                    setCreating: input.setCreating,
                    clearError: input.clearError,
                    onCreated: () => input.setNewBranchName(''),
                    reportFailure: input.reportFailure,
                });
            }
        },
        handleSwitch: (branchId: string): void => {
            if (branchId !== input.activeBranchId && !input.isSwitching) {
                void runBranchSwitch({
                    branchId,
                    branchName: findBranchName(input.branches, branchId),
                    setSwitchingBranchId: input.setSwitchingBranchId,
                    clearError: input.clearError,
                    reportFailure: input.reportFailure,
                });
            }
        },
        handleMerge: (branchId: string): void => {
            if (!input.isSwitching && !input.isMerging) {
                void runBranchMerge({
                    sourceBranchId: branchId,
                    sourceName: findBranchName(input.branches, branchId),
                    targetName: input.activeBranchName,
                    setMergingBranchId: input.setMergingBranchId,
                    clearError: input.clearError,
                    reportFailure: input.reportFailure,
                });
            }
        },
        handleDelete: (branchId: string): void => {
            void runBranchDelete({
                branchId,
                branchName: findBranchName(input.branches, branchId),
                clearError: input.clearError,
                reportFailure: input.reportFailure,
            });
        },
    };
}
