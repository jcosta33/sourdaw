import {
    type FocusEvent,
    type FormEvent,
    type KeyboardEvent,
    type ReactElement,
    type ReactNode,
    type Ref,
    useId,
} from 'react';

import {
    Sparkles,
    X,
    Brain,
    Zap,
    Music,
    Play,
    Layers,
    Piano,
    Cable,
    LayoutDashboard,
    Sliders,
    GitBranch,
    FolderOpen,
    Users,
    AlertTriangle,
    Search,
} from 'lucide-react';

import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { toggleAiHistoryPanel } from '#/modules/AiRuntime/useCases';

import { usePromptExecution, type PromptFuzzyResult } from '../hooks/usePromptExecution';
import { usePromptFieldFocus } from '../hooks/usePromptFieldFocus';
import { useShortcutLabel } from '../hooks/useShortcutLabel';

import { LlmStatusBadge } from './Prompt/LlmStatusBadge';
import { PromptWindow } from './Prompt/PromptWindow';

// ── Category icons ──────────────────────────────────────────────────────

type PromptPresetCategory = PromptFuzzyResult['preset']['category'];

const CATEGORY_ICONS: Record<PromptPresetCategory, typeof Play> = {
    Transport: Play,
    Track: Layers,
    Clip: Music,
    MIDI: Piano,
    Device: Cable,
    Workspace: LayoutDashboard,
    Mix: Sliders,
    Automation: GitBranch,
    File: FolderOpen,
    Collaboration: Users,
};

// ── Sub-components ──────────────────────────────────────────────────────

const FuzzyResultItem = ({
    result,
    id,
    isSelected,
    onExecute,
}: {
    result: PromptFuzzyResult;
    id: string;
    isSelected: boolean;
    onExecute: () => void;
}): ReactElement => {
    const Icon = CATEGORY_ICONS[result.preset.category] ?? Zap;
    return (
        <Button
            variant="row"
            type="button"
            onMouseDown={(event) => {
                event.preventDefault();
                onExecute();
            }}
            id={id}
            role="option"
            tabIndex={-1}
            aria-selected={isSelected}
        >
            <Icon className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
            <span className="flex-1 text-left truncate">{result.preset.label}</span>
            {result.preset.isDestructive ? (
                <AlertTriangle
                    className="size-3 text-[var(--color-state-warning)] shrink-0"
                    aria-label="Destructive action"
                />
            ) : null}
            <DawMicroBadge>{result.preset.category}</DawMicroBadge>
        </Button>
    );
};

// ── Field frame ─────────────────────────────────────────────────────────

type PromptFrameProps = {
    /** Takes the field's place while changes await review. */
    review: ReactElement | null;
    frameRef: Ref<HTMLDivElement>;
    formRef: Ref<HTMLFormElement>;
    onFocus: (event: FocusEvent) => void;
    onBlur: (event: FocusEvent) => void;
    onSubmit: (event: FormEvent) => void;
    voiceControl: ReactNode;
    shortcut: string;
    openedWindow: ReactElement | null;
    children: ReactNode;
};

/**
 * Keeps the microphone at one place in the tree, so turning the field into the review line and back does not
 * remount it and drop its focus or its open popover.
 */
const PromptFrame = ({
    review,
    frameRef,
    formRef,
    onFocus,
    onBlur,
    onSubmit,
    voiceControl,
    shortcut,
    openedWindow,
    children,
}: PromptFrameProps): ReactElement => {
    const reviewing = review !== null;

    return (
        <div
            ref={frameRef}
            className={reviewing ? 'contents' : 'transport-bar__prompt-field relative flex-1'}
            onFocus={onFocus}
            onBlur={onBlur}
        >
            <Row
                as="form"
                gap={reviewing ? 2 : 1.5}
                className={
                    reviewing
                        ? 'transport-bar__prompt-preview min-w-0 max-w-full overflow-hidden'
                        : 'daw-recess h-7 rounded-sm pl-2.5 pr-1.5 forced-colors:outline-1 forced-colors:outline-[CanvasText]'
                }
                ref={formRef}
                onSubmit={onSubmit}
            >
                {review ?? children}
                {voiceControl}
                {reviewing ? null : (
                    <span className="shrink-0 text-caption text-text-tertiary whitespace-nowrap">{shortcut}</span>
                )}
            </Row>
            {reviewing ? null : openedWindow}
        </div>
    );
};

const ApprovalSummary = ({ onReview }: { onReview: () => void }): ReactElement => (
    <>
        <Sparkles className="size-3.5 shrink-0 text-[var(--color-accent-peach)]" aria-hidden="true" />
        <span className="truncate text-xs" role="status">
            Changes awaiting review
        </span>
        <Button size="sm" variant="ghost" type="button" onClick={onReview}>
            Review in Agent
        </Button>
    </>
);

// ── Main component ──────────────────────────────────────────────────────

type PromptBarProps = {
    onReviewRun: (runId: string) => void;
    /** The microphone, drawn inside the field. */
    voiceControl?: ReactNode;
};

export const PromptBar = ({ onReviewRun, voiceControl }: PromptBarProps): ReactElement => {
    // Destructured: the result holds refs, and reading a property off it in render counts as a ref read.
    const {
        approval,
        formRef,
        inputRef,
        value,
        setValue,
        isProcessing,
        selectionTags,
        fuzzyResults,
        selectedIndex,
        isFocused,
        setIsFocused,
        willUseLlm,
        llmStatus,
        handleKeyDown,
        handleSubmit,
        executePreset,
        cancelProcessing,
        handleLoadModel,
        dismissTag,
    } = usePromptExecution();
    const { frameRef, handleFocus, handleBlur } = usePromptFieldFocus(isFocused, setIsFocused);
    const listboxId = useId();
    const paletteShortcut = useShortcutLabel('workspace.toggleCommandPalette');
    const review = approval ? <ApprovalSummary onReview={() => onReviewRun(approval.runId)} /> : null;

    // ── Main render ─────────────────────────────────────────────────────
    const hasQuery = value.trim().length > 0;
    const showNoMatchesHint = isFocused && hasQuery && fuzzyResults.length === 0;
    const listboxOpen = fuzzyResults.length > 0;
    const optionId = (result: PromptFuzzyResult): string =>
        `${listboxId}-option-${encodeURIComponent(result.preset.id)}`;
    const activeResult = listboxOpen ? fuzzyResults[selectedIndex] : undefined;
    // A model that is loading or answering says so in the field, where it is seen without opening it.
    const modelBusy = llmStatus?.state === 'loading' || llmStatus?.state === 'generating';

    // Typing, a click and Arrow down reopen the window that Escape closed; Escape closes it.
    const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (!event.nativeEvent.isComposing) {
            if (event.key === 'Escape') {
                setIsFocused(false);
            }
            if (event.key === 'ArrowDown' && !isFocused) {
                event.preventDefault();
                setIsFocused(true);
            }
        }
        handleKeyDown(event);
    };

    // The control leading the input: a cancel button while an AI action runs,
    // otherwise the icon saying whether the typed command will use the LLM.
    const renderPromptStatusControl = (): ReactElement => {
        if (isProcessing) {
            return (
                <Button
                    size="icon-xs"
                    variant="ghost"
                    type="button"
                    aria-label="Cancel AI processing"
                    onClick={cancelProcessing}
                >
                    <X className="size-3 text-destructive-foreground" />
                </Button>
            );
        }
        if (willUseLlm) {
            return <Brain className="size-3.5 shrink-0 text-lit" aria-hidden="true" />;
        }
        return <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
    };
    const inputPlaceholder = (): string => {
        if (isProcessing) {
            return llmStatus?.state === 'generating' ? 'AI is thinking...' : 'Processing...';
        }
        return 'Type a command';
    };
    const renderStatusBadge = (): ReactElement => (
        <LlmStatusBadge
            status={llmStatus ?? { state: 'idle' }}
            onLoad={(modelId) => {
                // The key that asked to load leaves the row, so the input takes its focus first.
                inputRef.current?.focus();
                handleLoadModel(modelId);
            }}
        />
    );
    const renderWindow = (): ReactElement | null => {
        if (!isFocused || isProcessing) {
            return null;
        }
        return (
            <PromptWindow
                tags={selectionTags}
                onRemoveTag={dismissTag}
                onReturnFocus={() => inputRef.current?.focus()}
                onOpenHistory={() => {
                    toggleAiHistoryPanel();
                    inputRef.current?.focus();
                    setIsFocused(false);
                }}
                status={modelBusy ? null : renderStatusBadge()}
            >
                {listboxOpen && !hasQuery ? (
                    <div className="px-3 py-1 text-[9px] uppercase tracking-wider text-muted-foreground/50 font-medium">
                        Available commands
                    </div>
                ) : null}
                {listboxOpen ? (
                    <div id={listboxId} role="listbox" aria-label="Command suggestions">
                        {fuzzyResults.map((result, index) => (
                            <FuzzyResultItem
                                key={result.preset.id}
                                result={result}
                                id={optionId(result)}
                                isSelected={index === selectedIndex}
                                onExecute={() => void executePreset(result)}
                            />
                        ))}
                    </div>
                ) : null}
                {showNoMatchesHint ? (
                    <div role="status" className="px-3 py-2 text-xs text-muted-foreground/60 italic">
                        No matching commands — press Enter to try AI
                    </div>
                ) : null}
            </PromptWindow>
        );
    };

    return (
        <PromptFrame
            review={review}
            frameRef={frameRef}
            formRef={formRef}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onSubmit={handleSubmit}
            voiceControl={voiceControl}
            shortcut={paletteShortcut}
            openedWindow={renderWindow()}
        >
            {renderPromptStatusControl()}
            <Input
                ref={inputRef}
                type="text"
                value={value}
                onChange={(event) => {
                    setValue(event.target.value);
                    setIsFocused(true);
                }}
                onClick={() => setIsFocused(true)}
                onKeyDown={handleInputKeyDown}
                placeholder={inputPlaceholder()}
                variant="inline"
                aria-label="Prompt command input"
                data-testid="prompt-input"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={listboxOpen}
                aria-controls={listboxOpen ? listboxId : undefined}
                aria-activedescendant={activeResult ? optionId(activeResult) : undefined}
                disabled={isProcessing}
            />
            {modelBusy ? renderStatusBadge() : null}
        </PromptFrame>
    );
};
