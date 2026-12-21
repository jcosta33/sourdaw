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
                    'size-4 rounded flex items-center justify-center transition-colors',
                    enabled
                        ? 'bg-[var(--color-accent-peach)]/20 text-[var(--color-accent-peach)] hover:bg-[var(--color-accent-peach)]/30'
                        : 'text-muted-foreground/40 hover:text-muted-foreground/60 hover:bg-white/5'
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

type ChordClearButtonProps = { pending: boolean; onClear: () => void };

const ChordClearButton = ({ pending, onClear }: ChordClearButtonProps): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className="size-4 rounded flex items-center justify-center text-muted-foreground/30 hover:text-destructive/70 hover:bg-destructive/5 transition-colors"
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
    <Row gap={1.5} shrink={false} className="px-2 z-10 bg-surface-base/90 border-r border-border/30 h-full">
        <Music2 className="size-3 text-[var(--color-accent-peach)]/80" aria-hidden="true" />
        <span className="text-[9px] font-semibold text-muted-foreground/70 uppercase tracking-wider whitespace-nowrap">
            Chords
        </span>
        <ChordPowerToggle enabled={enabled} pending={pending} onToggle={onToggleEnabled} />
        <div className="relative" ref={addRef}>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className="size-4 rounded flex items-center justify-center text-muted-foreground/40 hover:text-muted-foreground/60 hover:bg-white/5 transition-colors"
                aria-label="Add chord event"
                disabled={pending}
                onClick={onToggleAddMenu}
            >
                <Plus className="size-2.5" />
            </Button>
            {showAddMenu ? <ChordPickerPopover onPick={onQuickAdd} /> : null}
        </div>
        {eventCount > 0 ? <ChordClearButton pending={pending} onClear={onClear} /> : null}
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
                className="absolute right-2 z-40 text-[9px] text-muted-foreground"
                role="status"
                aria-atomic="true"
                aria-live="polite"
            >
                {statusText ?? ''}
            </span>
            <span
                className="absolute right-2 z-40 text-[9px] text-destructive"
                role="alert"
                aria-atomic="true"
                aria-live="assertive"
            >
                {actionError ?? ''}
            </span>
        </>
    );
};
