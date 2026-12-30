import { type ReactElement, useState } from 'react';

import { AlertTriangle, GitBranch, Plus, Merge, Trash2, Check, X } from 'lucide-react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { DawUtilityPanel } from '#/components/daw/DawUtilityPanel';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent } from '#/components/ui/dialog';
import { Input } from '#/components/ui/input';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { type UnreadableStoredDocument } from '../../models/UnreadableStoredDocument';
import { branchStore, type BranchRecord, type BranchStoreState, MAIN_BRANCH_ID } from '../../stores/branchStore';
import { unreadableStoredDocumentsStore } from '../../stores/unreadableStoredDocumentsStore';
import { deleteBranch } from '../../useCases/crdtBranching/deleteBranch';
import { forkProjectBranch } from '../../useCases/crdtBranching/forkProjectBranch';
import { getBranchBackingDocId } from '../../useCases/crdtBranching/getBranchBackingDocId';
import { mergeBranch } from '../../useCases/crdtBranching/mergeBranch';
import { switchBranch } from '../../useCases/crdtBranching/switchBranch';

const defaultState: BranchStoreState = {
    branches: [],
    activeBranchId: MAIN_BRANCH_ID,
};

const EMPTY_UNREADABLE_DOCS: readonly UnreadableStoredDocument[] = [];

function formatUnreadableBannerMessage(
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
    if (listedNames.length > 0 && unlistedCount > 0) {
        return `Could not read stored data for ${quotedNames} (and ${unlistedCount} unlisted). Damaged data was left untouched in storage until deleted.`;
    }
    if (listedNames.length > 0) {
        return `Could not read stored data for ${quotedNames}. Damaged data was left untouched in storage until deleted.`;
    }
    return `Could not read stored data (${unlistedCount} unlisted). Damaged data was left untouched in storage until deleted.`;
}

type BranchManagerDialogProps = {
    onClose: () => void;
};

export const BranchManagerDialog = ({ onClose }: BranchManagerDialogProps): ReactElement => {
    const state = useStore(branchStore, defaultState);
    const unreadableDocs = useStore(unreadableStoredDocumentsStore, EMPTY_UNREADABLE_DOCS);
    const unreadableDocIds = new Set(unreadableDocs.map((entry) => entry.docId));
    const [newBranchName, setNewBranchName] = useState('');
    const [creating, setCreating] = useState(false);
    // Every branch operation could fail — a rejected persistence write, a full
    // `localStorage` quota — and until #1557 all four caught into `logger.warn`
    // and rendered nothing. That made the whole dialog a silent no-op under a
    // sealed origin: click Delete, the row stays, nothing is said. "The user can
    // try again" only works if the user is told there is anything to retry.
    //
    // Carries a sequence number, not just the text. `setOperationError(null)`
    // followed by `setOperationError(message)` in one handler batches into a
    // single render, so retrying the same failing operation produced identical
    // text, zero DOM mutations, and no re-announcement — the alert spoke once
    // and then went quiet for every subsequent failure. The sequence keys the
    // element, so each failure remounts it and is announced.
    const [operationError, setOperationError] = useState<string | null>(null);
    // Counted separately from the message, and never reset. Every handler calls
    // `setOperationError(null)` before it starts, so a counter derived from the
    // message state would see `null` and restart at 1 on every failure — which
    // is the batching trap this exists to escape, one level down.
    const [failureSeq, setFailureSeq] = useState(0);

    const reportFailure = (verb: string, branchName: string, error: unknown): void => {
        logger.warn(`Failed to ${verb} branch:`, error);
        // Names the branch as well as the operation: with four operations over a
        // list of rows, "Failed to delete branch" does not say which row, and it
        // names an action so the message is not just a statement of loss.
        setOperationError(
            `Could not ${verb} branch "${branchName}" — try again, or free up storage space if the problem persists.`
        );
        setFailureSeq((current) => current + 1);
    };

    const findBranchName = (branchId: string): string => {
        return state.branches.find((branch) => branch.branchId === branchId)?.name ?? branchId;
    };

    const handleCreate = async () => {
        const requestedName = newBranchName.trim();
        if (!requestedName || creating) {
            return;
        }
        setCreating(true);
        setOperationError(null);
        try {
            await forkProjectBranch(requestedName);
            setNewBranchName('');
        } catch (error) {
            reportFailure('create', requestedName, error);
        }
        setCreating(false);
    };

    const handleSwitch = (branchId: string) => {
        if (branchId === state.activeBranchId) {
            return;
        }
        setOperationError(null);
        switchBranch(branchId).catch((error) => {
            reportFailure('switch to', findBranchName(branchId), error);
        });
    };

    const handleMerge = async (sourceBranchId: string) => {
        setOperationError(null);
        try {
            await mergeBranch(sourceBranchId);
        } catch (error) {
            reportFailure('merge', findBranchName(sourceBranchId), error);
        }
    };

    const handleDelete = async (branchId: string) => {
        const branchName = findBranchName(branchId);
        const confirmed = await confirmUser({
            title: `Delete the branch “${branchName}”?`,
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
        setOperationError(null);
        try {
            await deleteBranch(branchId);
        } catch (error) {
            reportFailure('delete', branchName, error);
        }
    };

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
        >
            <DialogContent
                showCloseButton={false}
                frame="none"
                aria-modal="true"
                aria-label="Branches"
                className="w-full max-w-sm sm:max-w-sm"
            >
                <DawUtilityPanel className="w-full">
                    <DawHeaderBand
                        className="px-4 py-3"
                        startSlot={<GitBranch className="size-3.5 text-muted-foreground" />}
                        title="Branches"
                        titleClassName="text-[11px] text-foreground"
                        actions={
                            <Button variant="ghost" size="icon-xs" onClick={onClose} aria-label="Close branch manager">
                                <X className="size-3" />
                            </Button>
                        }
                    />

                    <Stack gap={4} className="px-4 py-4">
                        {unreadableDocs.length > 0 ? (
                            <div
                                role="status"
                                className="flex items-start gap-2 rounded border border-[var(--color-state-danger)]/30 bg-[var(--color-state-danger)]/10 px-2.5 py-2 text-[11px] text-[var(--color-state-danger)]"
                            >
                                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                                <p>{formatUnreadableBannerMessage(unreadableDocs, state.branches)}</p>
                            </div>
                        ) : null}

                        {operationError === null ? null : (
                            <p key={failureSeq} role="alert" className="text-[11px] text-[var(--color-state-danger)]">
                                {operationError}
                            </p>
                        )}

                        <Stack gap={1} className="max-h-60 overflow-y-auto">
                            {state.branches.map((branch) => {
                                const isActive = branch.branchId === state.activeBranchId;
                                const backingDocId = getBranchBackingDocId(branch);
                                const isUnreadable =
                                    !isActive &&
                                    (unreadableDocIds.has(branch.rootDocId) || unreadableDocIds.has(backingDocId));
                                return (
                                    <BranchRow
                                        key={branch.branchId}
                                        branch={branch}
                                        isActive={isActive}
                                        isUnreadable={isUnreadable}
                                        onSwitch={() => handleSwitch(branch.branchId)}
                                        onMerge={() => void handleMerge(branch.branchId)}
                                        onDelete={() => void handleDelete(branch.branchId)}
                                    />
                                );
                            })}
                        </Stack>

                        <Row data-slot="dialog-footer" align="stretch" gap={1.5}>
                            <Input
                                aria-label="New branch name"
                                value={newBranchName}
                                onChange={(event) => setNewBranchName(event.target.value)}
                                placeholder="New branch name"
                                className="h-7 flex-1 text-xs"
                                onKeyDown={(event) => {
                                    if (event.nativeEvent.isComposing) {
                                        return;
                                    }
                                    if (event.key === 'Enter') {
                                        void handleCreate();
                                    }
                                }}
                            />
                            <Button
                                variant="default"
                                size="xs"
                                onClick={() => void handleCreate()}
                                disabled={!newBranchName.trim() || creating}
                                className="gap-1"
                            >
                                <Plus className="size-3" />
                                Fork
                            </Button>
                        </Row>
                    </Stack>
                </DawUtilityPanel>
            </DialogContent>
        </Dialog>
    );
};

type BranchRowProps = {
    branch: BranchRecord;
    isActive: boolean;
    isUnreadable: boolean;
    onSwitch: () => void;
    onMerge: () => void;
    onDelete: () => void;
};

const BranchRow = ({ branch, isActive, isUnreadable, onSwitch, onMerge, onDelete }: BranchRowProps): ReactElement => {
    const switchLabel = isUnreadable
        ? `Switch to branch ${branch.name} (unreadable)`
        : `Switch to branch ${branch.name}`;
    const mergeLabel = isUnreadable
        ? `Merge branch ${branch.name} into current branch (unreadable)`
        : `Merge branch ${branch.name} into current branch`;

    return (
        <div
            className={`flex items-center gap-2 rounded px-2 py-1.5 text-xs ${isActive ? 'bg-muted/30' : 'hover:bg-muted/10'}`}
        >
            <GitBranch className="size-3 shrink-0 text-muted-foreground" />
            <Button
                variant="bare"
                size="bare"
                onClick={onSwitch}
                disabled={isUnreadable}
                title={isUnreadable ? 'Branch could not be read from storage' : undefined}
                className="flex-1 text-left min-w-0"
                aria-label={switchLabel}
                aria-current={isActive ? 'true' : undefined}
            >
                <span className="truncate text-foreground">{branch.name}</span>
            </Button>
            {isUnreadable ? <DawMicroBadge tone="danger">Unreadable</DawMicroBadge> : null}
            {isActive ? (
                <Check className="size-3 text-[var(--color-state-success)] shrink-0" />
            ) : (
                <>
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={onMerge}
                        disabled={isUnreadable}
                        title={isUnreadable ? 'Branch could not be read from storage' : 'Merge into current branch'}
                        aria-label={mergeLabel}
                    >
                        <Merge className="size-3" />
                    </Button>
                    {branch.branchId !== MAIN_BRANCH_ID ? (
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            onClick={onDelete}
                            title="Delete branch"
                            aria-label={`Delete branch ${branch.name}`}
                        >
                            <Trash2 className="size-3" />
                        </Button>
                    ) : null}
                </>
            )}
        </div>
    );
};
