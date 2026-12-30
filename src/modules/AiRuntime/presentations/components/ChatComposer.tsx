import { type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';

import { ArrowUp, Square } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type AgentExecutionMode } from '../../models/AgentExecutionMode';

type ChatComposerProps = {
    executionMode: AgentExecutionMode;
    executionModes: readonly AgentExecutionMode[];
    enableReasoning: boolean;
    isGenerating: boolean;
    inputValue: string;
    textareaRef: RefObject<HTMLTextAreaElement | null>;
    onChange: (value: string) => void;
    onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
    onExecutionModeChange: (mode: AgentExecutionMode) => void;
    onToggleReasoning: () => void;
    onSend: () => void;
    onStop: () => void;
    llmAvailable: boolean;
    isCheckingLlmAvailability: boolean;
    routeBadge?: ReactNode;
};

const EXECUTION_MODE_LABELS: Record<AgentExecutionMode, string> = {
    explain: 'Explain',
    plan: 'Plan',
    preview: 'Preview',
    apply: 'Apply directly',
    macro: 'Macro',
};

function getPlaceholder({
    llmAvailable,
    isCheckingLlmAvailability,
    isGenerating,
}: Pick<ChatComposerProps, 'llmAvailable' | 'isCheckingLlmAvailability' | 'isGenerating'>): string {
    if (isGenerating) {
        return 'AI is thinking...';
    }
    if (!llmAvailable && !isCheckingLlmAvailability) {
        return 'No AI model is ready';
    }
    return 'Ask, or say what to change';
}

type ComposerFieldProps = Pick<
    ChatComposerProps,
    'isGenerating' | 'inputValue' | 'textareaRef' | 'onChange' | 'onKeyDown' | 'onSend' | 'onStop'
> & {
    placeholder: string;
};

function ComposerField({
    isGenerating,
    inputValue,
    textareaRef,
    onChange,
    onKeyDown,
    onSend,
    onStop,
    placeholder,
}: ComposerFieldProps): ReactElement {
    return (
        <div
            className={`daw-recess relative h-[60px] rounded-sm has-[textarea:focus-visible]:outline-1 has-[textarea:focus-visible]:outline-solid has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-border-focus ${FORCED_EDGE_CLASS_NAME} forced-colors:has-[textarea:focus-visible]:outline-2 forced-colors:has-[textarea:focus-visible]:outline-offset-2 forced-colors:has-[textarea:focus-visible]:outline-[CanvasText]`}
        >
            <textarea
                ref={textareaRef}
                value={inputValue}
                onChange={(event) => onChange(event.target.value)}
                onKeyDown={onKeyDown}
                placeholder={placeholder}
                aria-label="Chat message input"
                title="Shift+Enter for a new line"
                data-testid="chat-composer-input"
                className="block h-full w-full resize-none bg-transparent py-[9px] pr-9 pl-2.5 text-xs leading-normal text-text-primary placeholder:text-text-tertiary scrollbar-thin scrollbar-thumb-white/10 outline-none focus-visible:outline-none"
                disabled={isGenerating}
                rows={1}
            />
            <Button
                variant="ghost"
                size="icon-sm"
                disabled={!isGenerating && !inputValue.trim()}
                onClick={isGenerating ? onStop : onSend}
                aria-label={isGenerating ? 'Stop generation' : 'Send message'}
                title={isGenerating ? 'Stop Generation' : undefined}
                className="absolute right-[5px] bottom-[5px] text-text-tertiary"
            >
                {isGenerating ? <Square className="size-3 fill-current" /> : <ArrowUp className="size-3.5" />}
            </Button>
        </div>
    );
}

function ModeSlot({
    executionMode,
    executionModes,
    isGenerating,
    onExecutionModeChange,
}: Pick<
    ChatComposerProps,
    'executionMode' | 'executionModes' | 'isGenerating' | 'onExecutionModeChange'
>): ReactElement {
    return (
        <label className="daw-recess relative flex h-[26px] min-w-0 grow basis-[118px] items-center gap-1.5 rounded-sm pl-[9px]">
            {/* The longest mode label only fits the cell without the visible word. */}
            <span className={executionMode === 'apply' ? 'sr-only' : 'text-xs text-text-tertiary'}>Mode</span>
            <select
                aria-label="Agent execution mode"
                value={executionMode}
                onChange={(event) => onExecutionModeChange(event.target.value as AgentExecutionMode)}
                disabled={isGenerating}
                className={`daw-select-chevron [--select-chevron-inset:8px] h-full min-w-0 flex-1 cursor-pointer truncate rounded-sm bg-transparent pr-[20px] text-xs text-text-primary outline-none ${FORCED_EDGE_CLASS_NAME} forced-colors:pr-0 focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:text-text-secondary`}
            >
                {executionModes.map((mode) => (
                    <option key={mode} value={mode}>
                        {EXECUTION_MODE_LABELS[mode]}
                    </option>
                ))}
            </select>
        </label>
    );
}

function ModelSlot({
    llmAvailable,
    isCheckingLlmAvailability,
    isGenerating,
    routeBadge,
}: Pick<
    ChatComposerProps,
    'llmAvailable' | 'isCheckingLlmAvailability' | 'isGenerating' | 'routeBadge'
>): ReactElement {
    if (llmAvailable) {
        // While answering, no width of its own makes a long model name truncate instead of moving Stop.
        const answeringClassName = isGenerating ? 'w-0' : undefined;

        // The pixel of padding, and an inward outline in forced colours, keep a badge key's focus ring unclipped.
        return (
            <div
                className={cn(
                    'flex h-[26px] min-w-0 flex-auto items-center overflow-hidden px-px *:min-w-0 *:shrink',
                    'forced-colors:[&_button:focus-visible]:-outline-offset-2',
                    answeringClassName
                )}
            >
                {routeBadge}
            </div>
        );
    }
    return (
        <div className="daw-recess flex h-[26px] min-w-0 flex-auto items-center gap-1.5 rounded-sm px-[9px]">
            {/* "Checking…" only fits a narrow panel without the visible word. */}
            <span className={isCheckingLlmAvailability ? 'sr-only' : 'text-xs text-text-tertiary'}>Model</span>
            <span className="truncate text-xs text-text-primary">
                {isCheckingLlmAvailability ? 'Checking…' : 'None'}
            </span>
        </div>
    );
}

export const ChatComposer = ({
    executionMode,
    executionModes,
    enableReasoning,
    isGenerating,
    inputValue,
    textareaRef,
    onChange,
    onKeyDown,
    onExecutionModeChange,
    onToggleReasoning,
    onSend,
    onStop,
    llmAvailable,
    isCheckingLlmAvailability,
    routeBadge,
}: ChatComposerProps): ReactElement => (
    <div className="shrink-0 px-3 pb-3">
        <ComposerField
            isGenerating={isGenerating}
            inputValue={inputValue}
            textareaRef={textareaRef}
            onChange={onChange}
            onKeyDown={onKeyDown}
            onSend={onSend}
            onStop={onStop}
            placeholder={getPlaceholder({ llmAvailable, isCheckingLlmAvailability, isGenerating })}
        />
        <div className="mt-2 flex flex-wrap gap-1.5">
            <ModeSlot
                executionMode={executionMode}
                executionModes={executionModes}
                isGenerating={isGenerating}
                onExecutionModeChange={onExecutionModeChange}
            />
            <div className="flex min-w-0 grow-[999] basis-auto flex-wrap gap-1.5">
                <ModelSlot
                    llmAvailable={llmAvailable}
                    isCheckingLlmAvailability={isCheckingLlmAvailability}
                    isGenerating={isGenerating}
                    routeBadge={routeBadge}
                />
                <Button
                    variant="default"
                    size="sm"
                    type="button"
                    className="w-[66px] shrink-0 text-xs"
                    aria-pressed={enableReasoning}
                    onClick={onToggleReasoning}
                    disabled={isGenerating}
                    title="Toggle model's thinking process"
                >
                    Think
                </Button>
            </div>
        </div>
    </div>
);
