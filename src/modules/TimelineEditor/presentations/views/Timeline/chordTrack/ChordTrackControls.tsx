import { type ReactElement, type RefObject } from 'react';

import { Music2, Plus, Power, Trash2 } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { ChordPickerPopover } from './ChordTrackMenu';
import { type ChordQuality } from './chordTrackModel';

export type ChordTrackControlsProps = {
    enabled: boolean;
    eventCount: number;
    pending: boolean;
    showAddMenu: boolean;
    addRef: RefObject<HTMLDivElement | null>;
    onToggleEnabled: () => void;
    onToggleAddMenu: () => void;
    onQuickAdd: (root: number, quality: ChordQuality) => void;
    onClear: () => void;
};

type ChordPowerToggleProps = { enabled: boolean; pending: boolean; onToggle: () => void };

// Power toggle — matches mute/solo button styling
const ChordPowerToggle = ({ enabled, pending, onToggle }: ChordPowerToggleProps): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={cn(
                    'size-4 rounded-sm flex items-center justify-center transition-colors',
                    enabled
                        ? 'daw-inset-surface text-lit hover:bg-surface-raised'
                        : 'text-text-tertiary hover:text-text-primary hover:bg-surface-raised'
                )}
                aria-label="Harmonic following"
                aria-pressed={enabled}
                disabled={pending}
                onClick={onToggle}
            >
                <Power className="size-2.5" />
            </Button>
        </TooltipTrigger>
        <TooltipContent side="top">{enabled ? 'Harmonic following ON' : 'Harmonic following OFF'}</TooltipContent>
    </Tooltip>
);

/** Shared with the spacer that holds this button's place, so adding the first chord moves nothing. */
const CLEAR_SLOT_CLASS = 'size-4 shrink-0';

type ChordClearButtonProps = { pending: boolean; onClear: () => void };

const ChordClearButton = ({ pending, onClear }: ChordClearButtonProps): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={cn(
                    CLEAR_SLOT_CLASS,
                    'rounded-sm flex items-center justify-center text-text-tertiary hover:text-destructive hover:bg-destructive/10 transition-colors'
                )}
                aria-label="Clear all chords"
                disabled={pending}
                onClick={onClear}
            >
                <Trash2 className="size-2.5" />
            </Button>
        </TooltipTrigger>
        <TooltipContent side="top">Clear chord track</TooltipContent>
    </Tooltip>
);

export const ChordTrackControls = ({
    enabled,
    eventCount,
    pending,
    showAddMenu,
    addRef,
    onToggleEnabled,
    onToggleAddMenu,
    onQuickAdd,
    onClear,
}: ChordTrackControlsProps): ReactElement => (
    // The column's width places every chord block against the ruler: the tight gap and untracked
    // label make up for the 11px label.
    <Row gap={1} shrink={false} className="px-2 z-10 bg-surface-base border-r border-border-soft h-full">
        <Music2 className="size-3 text-text-tertiary" aria-hidden="true" />
        <span className="text-[11px] font-medium text-text-tertiary uppercase whitespace-nowrap">Chords</span>
        <ChordPowerToggle enabled={enabled} pending={pending} onToggle={onToggleEnabled} />
        <div className="relative" ref={addRef}>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className="size-4 rounded-sm flex items-center justify-center text-text-tertiary hover:text-text-primary hover:bg-surface-raised transition-colors"
                aria-label="Add chord event"
                disabled={pending}
                onClick={onToggleAddMenu}
            >
                <Plus className="size-2.5" />
            </Button>
            {showAddMenu ? <ChordPickerPopover onPick={onQuickAdd} /> : null}
        </div>
        {eventCount > 0 ? (
            <ChordClearButton pending={pending} onClear={onClear} />
        ) : (
            <span aria-hidden="true" className={CLEAR_SLOT_CLASS} />
        )}
    </Row>
);

type ChordTrackStatusProps = {
    pending: boolean;
    actionStatus: string | null;
    actionError: string | null;
};

export const ChordTrackStatus = ({ pending, actionStatus, actionError }: ChordTrackStatusProps): ReactElement => {
    let statusText: string | null = null;
    if (pending) {
        statusText = 'Applying chord change…';
    } else if (actionStatus) {
        statusText = actionStatus;
    }
    return (
        <>
            <span
                className="absolute right-2 z-40 text-[11px] text-text-secondary"
                role="status"
                aria-atomic="true"
                aria-live="polite"
            >
                {statusText ?? ''}
            </span>
            <span
                className="absolute right-2 z-40 text-[11px] text-destructive"
                role="alert"
                aria-atomic="true"
                aria-live="assertive"
            >
                {actionError ?? ''}
            </span>
        </>
    );
};
