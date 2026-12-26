import { type ReactElement, type RefObject, useLayoutEffect, useRef } from 'react';

import { Trash2 } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { NUMBER_FIELD_CLASS_NAME } from '../helpers/numberFieldClassName';
import { type TempoEditorState } from '../hooks/useTempoEditorState';

type TempoChangeRowProps = {
    time: TempoEditorState;
    change: TempoEditorState['tempoMap']['changes'][number];
};

/**
 * Enter and Escape remove the field that has the focus, which would leave it on the popover itself.
 * It waits a frame, so that focus someone moved elsewhere stays where they put it.
 */
function useFocusAfterEdit(editing: boolean, valueRef: RefObject<HTMLButtonElement | null>): void {
    const wasEditingRef = useRef(false);

    useLayoutEffect(() => {
        const editEnded = wasEditingRef.current && !editing;
        wasEditingRef.current = editing;
        if (!editEnded) {
            return;
        }
        requestAnimationFrame(() => {
            const value = valueRef.current;
            const focused = document.activeElement;
            if (focused === document.body || focused === value?.closest('[role="dialog"]')) {
                value?.focus();
            }
        });
    }, [editing, valueRef]);
}

/** The row goes with its own button, so the next row takes the focus, or else the one above, or the add row. */
function focusBesideRow(row: Element | null): void {
    const neighbour = row?.nextElementSibling ?? row?.previousElementSibling;
    const map = row?.closest('section');
    const target =
        neighbour?.querySelector<HTMLElement>('[data-remove-change]') ??
        map?.querySelector<HTMLElement>('[aria-label="New tempo change beat"]');
    target?.focus();
}

const TempoChangeField = ({ time, change }: TempoChangeRowProps): ReactElement => (
    <DawCompactInput
        type="number"
        value={time.editingChangeTempo}
        onChange={(event) => time.setEditingChangeTempo(event.target.value)}
        onBlur={time.commitEditChange}
        // Escape is the popover's: it cancels this edit before it closes anything.
        onKeyDown={(event) => {
            if (!event.nativeEvent.isComposing && event.key === 'Enter') {
                time.commitEditChange();
            }
        }}
        size="micro"
        align="center"
        className={cn('h-5 w-14', NUMBER_FIELD_CLASS_NAME)}
        min={20}
        max={999}
        step={0.1}
        autoFocus
        aria-label={`Edit tempo at beat ${change.beat}`}
    />
);

export const TempoChangeRow = ({ time, change }: TempoChangeRowProps): ReactElement => {
    const editing = time.editingChangeId === change.id;
    const valueRef = useRef<HTMLButtonElement>(null);
    useFocusAfterEdit(editing, valueRef);

    return (
        <Row gap={1.5} className="rounded px-1.5 py-1 text-xs hover:bg-accent/30">
            <span className="min-w-16 shrink-0 whitespace-nowrap tabular-nums text-muted-foreground">
                Beat {change.beat}
            </span>

            {editing ? (
                <TempoChangeField time={time} change={change} />
            ) : (
                <Button
                    ref={valueRef}
                    variant="ghost"
                    size="xs"
                    className="w-14 text-center tabular-nums"
                    onClick={() => time.startEditChange(change)}
                    aria-label={`${change.tempo} BPM at beat ${change.beat}. Click to edit.`}
                >
                    {change.tempo}
                </Button>
            )}

            <span className="shrink-0 text-muted-foreground">BPM</span>

            <span
                className={cn(
                    'shrink-0 rounded px-1 py-0.5 text-[10px]',
                    change.curve === 'linear'
                        ? 'bg-[var(--color-accent-cyan)]/20 text-[var(--color-accent-cyan)]'
                        : 'bg-muted text-muted-foreground'
                )}
            >
                {change.curve}
            </span>

            <Button
                variant="ghost-danger"
                size="icon-xs"
                className="ml-auto shrink-0"
                onClick={(event) => {
                    focusBesideRow(event.currentTarget.parentElement);
                    time.removeChange(change.id);
                }}
                aria-label={`Remove tempo change at beat ${change.beat}`}
                data-remove-change
            >
                <Trash2 className="size-3" />
            </Button>
        </Row>
    );
};
