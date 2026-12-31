import { type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode } from 'react';

import { AudioLines, Disc3, History, Music, X } from 'lucide-react';

import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type SelectionTag } from '../../hooks/usePromptExecution';

const CLEARS_TRANSPORT_BAR_CLASS_NAME = 'mt-[9px]';

const TAG_ICONS = {
    track: AudioLines,
    clip: Music,
    clips: Disc3,
} as const;

const SelectionTagChip = ({
    tag,
    onRemove,
}: {
    tag: SelectionTag;
    onRemove: (remover: HTMLElement) => void;
}): ReactElement => {
    const Icon = TAG_ICONS[tag.icon];
    return (
        <DawMicroBadge tone="primary" className="max-w-full min-w-0 shrink gap-1 text-[10px] whitespace-normal">
            <Icon className="size-2.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 wrap-break-word">{tag.label}</span>
            <Button
                variant="bare"
                size="bare"
                type="button"
                onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onRemove(event.currentTarget);
                }}
                className="ml-0.5 shrink-0 hover:text-text-primary transition-colors"
                aria-label={`Remove ${tag.label} from context`}
                data-chip-remove
            >
                <X className="size-2.5" />
            </Button>
        </DawMicroBadge>
    );
};

/** The chip that takes over focus from a removed one: the next in the row, if there is one. */
const findNextChipRemover = (remover: HTMLElement): HTMLElement | null => {
    const removers = Array.from(
        remover.closest('[data-chip-list]')?.querySelectorAll<HTMLElement>('[data-chip-remove]') ?? []
    );
    return removers[removers.indexOf(remover) + 1] ?? null;
};

type PromptWindowProps = {
    tags: SelectionTag[];
    onRemoveTag: (id: string) => void;
    /** Where focus returns: from the row on Escape, and from a removed last chip. */
    onReturnFocus: () => void;
    onOpenHistory: () => void;
    /** The AI status, unless the field is showing it. */
    status: ReactElement | null;
    children: ReactNode;
};

/** The command field's opened window: what the command acts on and the AI controls, above the suggestions. */
export const PromptWindow = ({
    tags,
    onRemoveTag,
    onReturnFocus,
    onOpenHistory,
    status,
    children,
}: PromptWindowProps): ReactElement => {
    const removeTag = (id: string, remover: HTMLElement): void => {
        // A press leaves focus in the input, so only a removal from the X itself moves along the row.
        const next = document.activeElement === remover ? findNextChipRemover(remover) : null;
        if (next) {
            next.focus();
        } else {
            onReturnFocus();
        }
        onRemoveTag(id);
    };

    // A press must not take focus from the input. The scrollbar keeps its own press, or it could not be dragged.
    const keepInputFocus = (event: MouseEvent<HTMLDivElement>): void => {
        const onScrollbar =
            event.target === event.currentTarget && event.nativeEvent.offsetX > event.currentTarget.clientWidth;
        if (!onScrollbar && event.target instanceof Node && event.currentTarget.contains(event.target)) {
            event.preventDefault();
        }
    };

    // A popover opened from the row reports its keys here too, and closes itself on Escape.
    const returnOnEscape = (event: KeyboardEvent<HTMLDivElement>): void => {
        const fromRow = event.target instanceof Node && event.currentTarget.contains(event.target);
        const isPlain = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
        if (event.key !== 'Escape' || !isPlain || !fromRow) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        onReturnFocus();
    };

    return (
        <div
            className={cn(
                'transport-bar__prompt-window daw-floating-surface absolute top-full left-1/2 z-50 max-h-80 w-[max(100%,20rem)] -translate-x-1/2 overflow-y-auto rounded-lg py-1',
                CLEARS_TRANSPORT_BAR_CLASS_NAME
            )}
            role="group"
            aria-label="Command context"
            data-owns-escape
            onMouseDown={keepInputFocus}
            onKeyDown={returnOnEscape}
        >
            <Row justify="between" align="start" gap={2} className="px-2 py-0.5">
                <Row className="min-w-0 flex-1 flex-wrap gap-1" data-chip-list>
                    {tags.map((tag) => (
                        <SelectionTagChip key={tag.id} tag={tag} onRemove={(remover) => removeTag(tag.id, remover)} />
                    ))}
                </Row>
                <Row shrink={false} gap={1.5}>
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={onOpenHistory}
                        title="AI action history"
                        aria-label="Toggle AI action history"
                        data-testid="toggle-ai-history"
                        type="button"
                    >
                        <History className="size-3.5" />
                    </Button>
                    {status}
                </Row>
            </Row>
            {children}
        </div>
    );
};
