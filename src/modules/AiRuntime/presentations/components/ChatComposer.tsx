import { type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';

import { ArrowUp, Square } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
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
    modelSlot?: ReactNode;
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
        <DawCompactSelect
            size="slot"
            inlineLabel="Mode"
            aria-label="Agent execution mode"
            value={executionMode}
            onChange={(event) => {
                const mode = executionModes.find((candidate) => candidate === event.target.value);
                if (mode !== undefined) {
                    onExecutionModeChange(mode);
                }
            }}
            disabled={isGenerating}
            className={cn(
                'relative col-span-2 @min-[274px]:col-span-1',
                // The longest mode label only fits the three-cell row without the visible word.
                executionMode === 'apply' && '@min-[274px]:pl-[9px] @min-[274px]:[&>span]:sr-only'
            )}
        >
            {executionModes.map((mode) => (
                <option key={mode} value={mode}>
                    {EXECUTION_MODE_LABELS[mode]}
                </option>
            ))}
        </DawCompactSelect>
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
    modelSlot,
}: ChatComposerProps): ReactElement => (
    <div className="@container shrink-0 px-3 pb-3">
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
        <div className="mt-2 grid grid-cols-[minmax(0,1fr)_66px] gap-1.5 @min-[274px]:grid-cols-[118px_minmax(0,1fr)_66px]">
            <ModeSlot
                executionMode={executionMode}
                executionModes={executionModes}
                isGenerating={isGenerating}
                onExecutionModeChange={onExecutionModeChange}
            />
            {/* Keeps the Model cell in the row when no field is supplied. */}
            <div className="flex min-w-0">{modelSlot}</div>
            <Button
                variant="default"
                size="sm"
                type="button"
                fullWidth
                className="text-xs"
                aria-pressed={enableReasoning}
                onClick={onToggleReasoning}
                disabled={isGenerating}
                title="Toggle model's thinking process"
            >
                Think
            </Button>
        </div>
    </div>
);
