import { type KeyboardEvent, type ReactElement, type RefObject, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';
import { Dialog, DialogContent } from '#/components/ui/dialog';
import { Input } from '#/components/ui/input';
import { useStore } from '#/infra/store/useStore';
import { collaborationStore } from '#/modules/Collaboration/stores';
import { cn } from '#/utils/Styles/cn';

import { type UnreadableStoredDocument } from '../../models/UnreadableStoredDocument';
import { branchStore, type BranchRecord, type BranchStoreState, MAIN_BRANCH_ID } from '../../stores/branchStore';
import { unreadableStoredDocumentsStore } from '../../stores/unreadableStoredDocumentsStore';
import { type BranchLaneItem, BranchLaneList } from '../components/BranchLaneList';
import { buildBranchLineageGraph, formatBranchSubtitle } from '../helpers/branchLineageLayout';
import {
    createBranchActionHandlers,
    type FailureReporter,
    findBranchName,
    formatUnreadableBannerMessage,
    isBranchUnreadable,
    reportBranchFailure,
} from '../helpers/branchManagerActions';

const defaultState: BranchStoreState = {
    branches: [],
    activeBranchId: MAIN_BRANCH_ID,
};

const defaultCollaborationState = {
    isEnabled: false,
    isHost: false,
};

const EMPTY_UNREADABLE_DOCS: readonly UnreadableStoredDocument[] = [];

const SVG_CLOSE_PATH = 'M4 4 12 12M12 4 4 12';
const SVG_FAIL_PATH = 'M1.9 8A6.1 6.1 0 1 0 14.1 8A6.1 6.1 0 1 0 1.9 8M5.8 5.8 10.2 10.2M10.2 5.8 5.8 10.2';

function focusInitialBranchControl(input: {
    event: Event;
    content: HTMLDivElement | null;
    newBranchInput: HTMLInputElement | null;
    closeButton: HTMLButtonElement | null;
}): void {
    const switchButton = input.content?.querySelector<HTMLButtonElement>('button[data-branch-switch]:not(:disabled)');
    const target = switchButton ?? input.newBranchInput ?? input.closeButton;
    if (target) {
        input.event.preventDefault();
        target.focus();
    }
}

function guardDeleteKeyPropagation(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Delete' || event.key === 'Backspace') {
        event.stopPropagation();
    }
}

function buildBranchLaneItems(
    branches: readonly BranchRecord[],
    activeBranchId: string,
    unreadableDocIds: ReadonlySet<string>
): BranchLaneItem[] {
    return branches.map((branch) => {
        const isActive = branch.branchId === activeBranchId;
        return {
            branchId: branch.branchId,
            name: branch.name,
            subtitle: formatBranchSubtitle(branch, branches),
            isMain: branch.branchId === MAIN_BRANCH_ID,
            isActive,
            isUnreadable: isBranchUnreadable(branch, isActive, unreadableDocIds),
        };
    });
}

type BranchHeaderProps = {
    closeRef: RefObject<HTMLButtonElement | null>;
    onClose: () => void;
};

const BranchHeader = ({ closeRef, onClose }: BranchHeaderProps): ReactElement => (
    <header className="branches-header">
        <h1 className="branches-title">Branches</h1>
        <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close branch manager"
            title="Close branch manager"
            className={cn(
                'grid size-[26px] shrink-0 cursor-pointer place-items-center rounded-[4px] text-text-tertiary',
                'hover:text-text-primary focus-visible:outline-1 focus-visible:outline-offset-2',
                'focus-visible:outline-border-focus'
            )}
        >
            <svg
                className="block size-3.5 shrink-0 fill-none stroke-current"
                viewBox="0 0 16 16"
                strokeWidth={1.37}
                strokeLinejoin="round"
                aria-hidden="true"
            >
                <path d={SVG_CLOSE_PATH} />
            </svg>
        </button>
    </header>
);

type BranchFooterProps = {
    inputRef: RefObject<HTMLInputElement | null>;
    newBranchName: string;
    activeBranchName: string;
    creating: boolean;
    isSwitching: boolean;
    onNameChange: (value: string) => void;
    onCreate: () => void;
};

const BranchFooter = ({
    inputRef,
    newBranchName,
    activeBranchName,
    creating,
    isSwitching,
    onNameChange,
    onCreate,
}: BranchFooterProps): ReactElement => {
    const createUnavailable = newBranchName.trim().length === 0 || creating || isSwitching;

    return (
        <>
            <div className="branches-hair" />
            <div className="branches-footer">
                <div data-slot="dialog-footer" className="flex items-center gap-2">
                    <Input
                        ref={inputRef}
                        aria-label="New branch name"
                        value={newBranchName}
                        onChange={(event) => onNameChange(event.target.value)}
                        placeholder="New branch name"
                        disabled={isSwitching}
                        className="h-[26px] flex-1 rounded-[4px] px-[9px] py-0 text-xs leading-4"
                        onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                                onCreate();
                            }
                        }}
                    />
                    <Button
                        size="sm"
                        className="px-2.5 text-xs leading-4"
                        onClick={onCreate}
                        unavailable={createUnavailable}
                    >
                        Create branch
                    </Button>
                </div>
                <p className="mt-2 text-[11px] leading-[15px] text-text-tertiary">
                    Copies {activeBranchName} as it is now and takes you there.
                </p>
            </div>
        </>
    );
};

const BranchNote = ({
    isGuest,
    branchCount,
    activeBranchName,
}: {
    isGuest: boolean;
    branchCount: number;
    activeBranchName: string;
}): ReactElement => {
    if (isGuest) {
        return <p className="branches-note">Only the host can change branches.</p>;
    }
    if (branchCount > 1) {
        return (
            <p className="branches-note">
                Switching stops playback and empties the undo history.
                <br />
                Merging brings that branch’s changes into {activeBranchName} and cannot be undone.
            </p>
        );
    }
    return <div className="h-4" aria-hidden="true" />;
};

const BranchStatusBanners = ({
    unreadableDocs,
    branches,
    operationError,
    failureSeq,
}: {
    unreadableDocs: readonly UnreadableStoredDocument[];
    branches: readonly BranchRecord[];
    operationError: string | null;
    failureSeq: number;
}): ReactElement => (
    <>
        {unreadableDocs.length > 0 ? (
            <div role="status" className="px-6 pb-[14px]">
                <div
                    className={cn(
                        'flex items-start gap-2 rounded-[4px] border border-[var(--color-state-danger)]/30',
                        'bg-[var(--color-state-danger)]/10 px-2.5 py-2 text-[11px] leading-[15px]',
                        'text-[var(--color-state-danger)]'
                    )}
                >
                    <p>{formatUnreadableBannerMessage(unreadableDocs, branches)}</p>
                </div>
            </div>
        ) : null}

        {operationError === null ? null : (
            <p
                key={failureSeq}
                role="alert"
                className="flex items-start gap-2.5 px-6 pb-[14px] text-xs leading-[17px] text-text-primary"
            >
                <span className="mt-px shrink-0 text-state-danger">
                    <svg
                        className="block size-4 fill-none stroke-current"
                        viewBox="0 0 16 16"
                        strokeWidth={1.2}
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <path d={SVG_FAIL_PATH} />
                    </svg>
                </span>
                <span>{operationError}</span>
            </p>
        )}
    </>
);

function useBranchManagerController() {
    const state = useStore(branchStore, defaultState);
    const unreadableDocs = useStore(unreadableStoredDocumentsStore, EMPTY_UNREADABLE_DOCS);
    const collaborationState = useStore(collaborationStore, defaultCollaborationState);

    const [newBranchName, setNewBranchName] = useState('');
    const [creating, setCreating] = useState(false);
    const [switchingBranchId, setSwitchingBranchId] = useState<string | null>(null);
    const [mergingBranchId, setMergingBranchId] = useState<string | null>(null);
    const [operationError, setOperationError] = useState<string | null>(null);
    const [failureSeq, setFailureSeq] = useState(0);

    const isSwitching = switchingBranchId !== null;
    const isMerging = mergingBranchId !== null;
    const activeBranchName = findBranchName(state.branches, state.activeBranchId);
    const reportFailure: FailureReporter = (verb, branchName, error) =>
        reportBranchFailure(verb, branchName, error, (message) => {
            setOperationError(message);
            setFailureSeq((current) => current + 1);
        });
    const unreadableDocIds = new Set(unreadableDocs.map((entry) => entry.docId));
    const handlers = createBranchActionHandlers({
        branches: state.branches,
        activeBranchId: state.activeBranchId,
        activeBranchName,
        newBranchName,
        creating,
        isSwitching,
        isMerging,
        setNewBranchName,
        setCreating,
        setSwitchingBranchId,
        setMergingBranchId,
        clearError: () => setOperationError(null),
        reportFailure,
    });

    return {
        state,
        unreadableDocs,
        laneItems: buildBranchLaneItems(state.branches, state.activeBranchId, unreadableDocIds),
        isGuest: collaborationState.isEnabled && !collaborationState.isHost,
        newBranchName,
        setNewBranchName,
        creating,
        switchingBranchId,
        isSwitching,
        isMerging,
        activeBranchName,
        operationError,
        failureSeq,
        ...handlers,
    };
}

type BranchManagerDialogProps = {
    onClose: () => void;
};

export const BranchManagerDialog = ({ onClose }: BranchManagerDialogProps): ReactElement => {
    const controller = useBranchManagerController();
    const contentRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    const graph = buildBranchLineageGraph(controller.state.branches, controller.state.activeBranchId);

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
                ref={contentRef}
                showCloseButton={false}
                frame="none"
                aria-modal="true"
                aria-label="Branches"
                onOpenAutoFocus={(event) =>
                    focusInitialBranchControl({
                        event,
                        content: contentRef.current,
                        newBranchInput: inputRef.current,
                        closeButton: closeRef.current,
                    })
                }
                onKeyDown={guardDeleteKeyPropagation}
                className="w-auto max-w-[calc(100vw-2rem)] sm:max-w-[640px]"
            >
                <div className="branches-dialog-surface">
                    <BranchHeader closeRef={closeRef} onClose={onClose} />
                    <BranchStatusBanners
                        unreadableDocs={controller.unreadableDocs}
                        branches={controller.state.branches}
                        operationError={controller.operationError}
                        failureSeq={controller.failureSeq}
                    />
                    <BranchLaneList
                        items={controller.laneItems}
                        activeBranchName={controller.activeBranchName}
                        graph={graph}
                        isGuest={controller.isGuest}
                        switchingBranchId={controller.switchingBranchId}
                        isMerging={controller.isMerging}
                        onSwitch={controller.handleSwitch}
                        onMerge={controller.handleMerge}
                        onDelete={controller.handleDelete}
                    />
                    <BranchNote
                        isGuest={controller.isGuest}
                        branchCount={controller.state.branches.length}
                        activeBranchName={controller.activeBranchName}
                    />
                    {!controller.isGuest ? (
                        <BranchFooter
                            inputRef={inputRef}
                            newBranchName={controller.newBranchName}
                            activeBranchName={controller.activeBranchName}
                            creating={controller.creating}
                            isSwitching={controller.isSwitching}
                            onNameChange={controller.setNewBranchName}
                            onCreate={controller.handleCreate}
                        />
                    ) : null}
                </div>
            </DialogContent>
        </Dialog>
    );
};
