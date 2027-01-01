import { type ReactElement } from 'react';

import { X, Undo2, Redo2 } from 'lucide-react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { DawUtilityListRow } from '#/components/daw/DawUtilityListRow';
import { DawUtilityPanel } from '#/components/daw/DawUtilityPanel';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { cn } from '#/utils/Styles/cn';

import { undoStepStore, type UndoStepStoreState } from '../../stores/undoStepStore';
import { moveHistoryToStep } from '../../useCases/moveHistoryToStep';
import { reportUndoRedoFailure } from '../../useCases/reportUndoRedoFailure';
import { useUndoHistoryKeyboardFocus } from '../hooks/useUndoHistoryKeyboardFocus';

const defaultState: UndoStepStoreState = { pastSteps: [], futureSteps: [] };

// Under the Undo key; where 224px no longer fit from there, its right edge meets the Redo key's.
// The top margin clears the project bar.
const PLACEMENT_CLASS_NAME = 'absolute top-full left-0 z-50 mt-[10px] w-56 @max-[460px]:right-0 @max-[460px]:left-auto';

export const UndoHistoryPanel = (): ReactElement | null => {
    // Closed, the panel shows nothing, so it must not follow the undo history a committed
    // action extends; only the open flag decides whether the list below mounts and subscribes.
    const wsOpen = useStoreSelector(workspaceStore, (state) => state?.undoHistoryOpen ?? false);

    if (!wsOpen) {
        return null;
    }

    return <UndoHistoryList />;
};

const UndoHistoryList = (): ReactElement => {
    const state = useStore(undoStepStore, defaultState);

    const { panelRef, closeRef, handleFocus, handleBlur, handleKeyDown, handleClose } =
        useUndoHistoryKeyboardFocus(state);

    const handleClick = (targetEntryId: string, kind: 'undo' | 'redo') => {
        void moveHistoryToStep(targetEntryId).catch((error: unknown) => {
            reportUndoRedoFailure(kind, error);
        });
    };

    return (
        <DawUtilityPanel
            ref={panelRef}
            className={PLACEMENT_CLASS_NAME}
            data-titlebar-no-drag
            onFocus={handleFocus}
            onBlur={handleBlur}
            onKeyDown={handleKeyDown}
        >
            <DawHeaderBand
                className="rounded-t-lg px-3 py-2"
                title="Undo History"
                titleClassName="text-xs font-medium normal-case tracking-normal text-text-name"
                actions={
                    <Button
                        ref={closeRef}
                        variant="ghost"
                        size="icon-xs"
                        onClick={handleClose}
                        aria-label="Close undo history"
                    >
                        <X className="size-3" />
                    </Button>
                }
            />
            <div className="max-h-72 overflow-y-auto">
                {state.pastSteps.length === 0 && state.futureSteps.length === 0 ? (
                    <div className="p-3">
                        <DawEmptyState
                            compact
                            title="No history yet"
                            description="Your edit timeline will appear here as you work."
                        />
                    </div>
                ) : null}

                {state.futureSteps.length > 0 ? (
                    <div className="border-b border-border/30 pb-1 pt-1">
                        <DawEyebrowLabel className="block px-3 py-0.5">
                            <Redo2 className="mr-1 inline size-2.5" />
                            Redo
                        </DawEyebrowLabel>
                        {[...state.futureSteps].reverse().map((step) => (
                            <div key={step.key} className="contents" data-step-target={step.targetEntryId}>
                                <DawUtilityListRow
                                    title={step.label}
                                    titleClassName="text-xs text-muted-foreground/50"
                                    onPress={() => handleClick(step.targetEntryId, 'redo')}
                                />
                            </div>
                        ))}
                    </div>
                ) : null}

                <div className="px-3 py-1">
                    <DawEyebrowLabel className="flex items-center gap-1 text-[var(--color-state-success)]/(--label-soft-share)">
                        <span className="size-1.5 rounded-full bg-[var(--color-state-success)]" />
                        Current State
                    </DawEyebrowLabel>
                </div>

                {state.pastSteps.length > 0 ? (
                    <div className="pt-0.5 pb-1">
                        <DawEyebrowLabel className="block px-3 py-0.5">
                            <Undo2 className="mr-1 inline size-2.5" />
                            Undo
                        </DawEyebrowLabel>
                        {[...state.pastSteps].reverse().map((step, index) => (
                            <div key={step.key} className="contents" data-step-target={step.targetEntryId}>
                                <DawUtilityListRow
                                    selection="pick-one"
                                    active={index === 0}
                                    title={step.label}
                                    titleClassName={cn(
                                        'text-xs',
                                        index === 0 ? 'text-foreground' : 'text-muted-foreground'
                                    )}
                                    endSlot={
                                        step.source !== 'manual' ? (
                                            <DawMicroBadge className="px-1" tone="muted">
                                                {step.source}
                                            </DawMicroBadge>
                                        ) : null
                                    }
                                    onPress={() => handleClick(step.targetEntryId, 'undo')}
                                />
                            </div>
                        ))}
                    </div>
                ) : null}
            </div>
        </DawUtilityPanel>
    );
};
