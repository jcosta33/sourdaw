import { type MouseEvent, type ReactElement, type RefObject, useEffect, useRef, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { aiActionHistoryStore } from '#/modules/AiRuntime/stores';
import { toggleAiHistoryPanel } from '#/modules/AiRuntime/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { closeUndoHistory } from '#/modules/WorkspaceShell/useCases';
import { cn } from '#/utils/Styles/cn';

import { undoStepStore, type UndoStepStoreState } from '../../stores/undoStepStore';
import { moveHistoryToStep } from '../../useCases/moveHistoryToStep';
import { reportUndoRedoFailure } from '../../useCases/reportUndoRedoFailure';
import { useUndoHistoryKeyboardFocus } from '../hooks/useUndoHistoryKeyboardFocus';

type UndoStep = UndoStepStoreState['pastSteps'][number];

type StepHintParams = {
    step: UndoStep;
    index: number;
    total: number;
    pointedKey: string | null;
};

const defaultState: UndoStepStoreState = { pastSteps: [], futureSteps: [] };

const SOURCE_LABELS: Record<UndoStep['source'], string | null> = {
    manual: null,
    ai: 'Agent',
    voice: 'Voice',
    prompt: 'Command',
};

const PLACEMENT_CLASS_NAME = cn(
    'undo-history-window absolute top-[calc(100%+4px)] -left-px z-50 flex',
    'max-h-[min(515px,calc(100dvh-80px))] w-[300px] max-w-[calc(100vw-12px)] flex-col',
    'text-xs leading-4 font-medium max-[360px]:-left-[7px] max-[360px]:w-screen max-[360px]:max-w-none'
);

function formatStepCount(action: 'Undo' | 'Redo', count: number): string {
    const unit = count === 1 ? 'step' : 'steps';
    return `${action} ${count} ${unit}`;
}

function formatUndoneWarning(count: number): string {
    if (count === 1) {
        return 'Your next edit removes the undone step.';
    }
    return `Your next edit removes the ${count} undone steps.`;
}

function getUndoneHint({ step, index, total, pointedKey }: StepHintParams): string | null {
    if (pointedKey === step.key) {
        return formatStepCount('Redo', total - index);
    }
    if (index === total - 1) {
        return '⌘⇧Z';
    }
    return SOURCE_LABELS[step.source];
}

function getAppliedHint({ step, index, pointedKey }: Omit<StepHintParams, 'total'>): string | null {
    if (pointedKey === step.key && index > 0) {
        return formatStepCount('Undo', index);
    }
    if (index === 0) {
        return '⌘Z';
    }
    return SOURCE_LABELS[step.source];
}

type UndoStepRowProps = {
    step: UndoStep;
    variantClassName: 'undo-tape-un' | 'undo-tape-did';
    hint: string | null;
    onSelect: (targetEntryId: string) => void;
    onPointStart: (key: string) => void;
    onPointEnd: () => void;
};

const UndoStepRow = ({
    step,
    variantClassName,
    hint,
    onSelect,
    onPointStart,
    onPointEnd,
}: UndoStepRowProps): ReactElement => (
    <li className={cn('undo-tape-item', variantClassName)} data-step-target={step.targetEntryId}>
        <button
            type="button"
            className="undo-tape-row"
            onClick={() => onSelect(step.targetEntryId)}
            onMouseEnter={() => onPointStart(step.key)}
            onMouseLeave={onPointEnd}
            onFocus={() => onPointStart(step.key)}
            onBlur={onPointEnd}
        >
            <span className="min-w-0 flex-1 truncate leading-4">{step.label}</span>
            {hint !== null ? (
                <span className="shrink-0 text-[11px] leading-[15px] text-text-tertiary">{hint}</span>
            ) : null}
        </button>
    </li>
);

type UndoHistoryHeaderProps = {
    closeRef: RefObject<HTMLButtonElement | null>;
    onClose: (event: MouseEvent) => void;
};

const UndoHistoryHeader = ({ closeRef, onClose }: UndoHistoryHeaderProps): ReactElement => (
    <header className="flex h-12 shrink-0 items-center gap-0.5 pr-[9px] pl-4">
        <h1 className="flex-1 text-base leading-5 font-normal text-text-primary">Undo history</h1>
        <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close undo history"
            title="Close undo history"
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
                <path d="M4 4 12 12M12 4 4 12" />
            </svg>
        </button>
    </header>
);

type UndoHistoryTimelineProps = {
    reversedFuture: readonly UndoStep[];
    reversedPast: readonly UndoStep[];
    pointedKey: string | null;
    nowRef: RefObject<HTMLDivElement | null>;
    onSelect: (targetEntryId: string) => void;
    onPointStart: (key: string) => void;
    onPointEnd: () => void;
};

const UndoHistoryTimeline = ({
    reversedFuture,
    reversedPast,
    pointedKey,
    nowRef,
    onSelect,
    onPointStart,
    onPointEnd,
}: UndoHistoryTimelineProps): ReactElement => (
    <div className="min-h-0 flex-1 overflow-y-auto">
        {reversedFuture.length > 0 ? (
            <div className="undo-tape">
                <ul aria-label="Undone steps">
                    {reversedFuture.map((step, index) => (
                        <UndoStepRow
                            key={step.key}
                            step={step}
                            variantClassName="undo-tape-un"
                            hint={getUndoneHint({ step, index, total: reversedFuture.length, pointedKey })}
                            onSelect={onSelect}
                            onPointStart={onPointStart}
                            onPointEnd={onPointEnd}
                        />
                    ))}
                </ul>
            </div>
        ) : null}

        <div ref={nowRef} className={cn('undo-tape-now', reversedFuture.length > 0 && '-mt-1.5')} role="status">
            <i aria-hidden="true" />
            You are here
        </div>

        {reversedPast.length > 0 ? (
            <div className="undo-tape">
                <ul aria-label="Applied steps">
                    {reversedPast.map((step, index) => (
                        <UndoStepRow
                            key={step.key}
                            step={step}
                            variantClassName="undo-tape-did"
                            hint={getAppliedHint({ step, index, pointedKey })}
                            onSelect={onSelect}
                            onPointStart={onPointStart}
                            onPointEnd={onPointEnd}
                        />
                    ))}
                </ul>
            </div>
        ) : null}
    </div>
);

const UndoHistoryFooter = ({ onOpenActionHistory }: { onOpenActionHistory: () => void }): ReactElement => (
    <>
        <div className="h-px shrink-0 bg-border-soft" />
        <button
            type="button"
            onClick={onOpenActionHistory}
            className={cn(
                'flex h-[38px] w-full shrink-0 cursor-pointer items-center gap-[5px] px-4 text-left text-xs',
                'leading-4 text-text-secondary hover:text-text-primary focus-visible:outline-1',
                'focus-visible:-outline-offset-2 focus-visible:outline-border-focus'
            )}
        >
            Take back a single change in Action history
            <svg
                className="block size-2.5 shrink-0 fill-none stroke-current text-choice-idle"
                viewBox="0 0 10 10"
                strokeWidth={1.2}
                strokeLinejoin="round"
                aria-hidden="true"
            >
                <path d="M3.5 2 6.5 5 3.5 8" />
            </svg>
        </button>
    </>
);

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
    const [pointedKey, setPointedKey] = useState<string | null>(null);
    const nowRef = useRef<HTMLDivElement>(null);

    const { panelRef, closeRef, handleFocus, handleBlur, handleKeyDown, handleClose } =
        useUndoHistoryKeyboardFocus(state);

    useEffect(() => {
        if (typeof nowRef.current?.scrollIntoView === 'function') {
            nowRef.current.scrollIntoView({ block: 'nearest' });
        }
    }, []);

    const handleClick = (targetEntryId: string) => {
        void moveHistoryToStep(targetEntryId, { onError: reportUndoRedoFailure });
    };

    const handleOpenActionHistory = () => {
        if (!aiActionHistoryStore.value?.panelOpen) {
            toggleAiHistoryPanel();
        }
        closeUndoHistory();
    };

    const isEmpty = state.pastSteps.length === 0 && state.futureSteps.length === 0;
    const reversedFuture = [...state.futureSteps].reverse();
    const reversedPast = [...state.pastSteps].reverse();

    return (
        <section
            ref={panelRef}
            role="region"
            aria-label="Undo history"
            data-titlebar-no-drag
            className={PLACEMENT_CLASS_NAME}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onKeyDown={handleKeyDown}
        >
            <UndoHistoryHeader closeRef={closeRef} onClose={handleClose} />
            {isEmpty ? (
                <p className="px-4 pt-[2px] pb-5 text-xs leading-4 text-text-tertiary">
                    <span className="text-text-primary">Nothing to undo yet</span>
                    <br />
                    Your steps appear here as you work.
                </p>
            ) : (
                <>
                    {state.futureSteps.length > 0 ? (
                        <p className="shrink-0 px-4 pb-1.5 text-[11px] leading-[15px] text-text-tertiary">
                            {formatUndoneWarning(state.futureSteps.length)}
                        </p>
                    ) : null}
                    <UndoHistoryTimeline
                        reversedFuture={reversedFuture}
                        reversedPast={reversedPast}
                        pointedKey={pointedKey}
                        nowRef={nowRef}
                        onSelect={handleClick}
                        onPointStart={setPointedKey}
                        onPointEnd={() => setPointedKey(null)}
                    />
                    <UndoHistoryFooter onOpenActionHistory={handleOpenActionHistory} />
                </>
            )}
        </section>
    );
};
