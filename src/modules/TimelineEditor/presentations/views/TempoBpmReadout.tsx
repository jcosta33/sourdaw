import { type ReactElement, useRef } from 'react';

import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { roundToHundredths } from '../helpers/roundToHundredths';
import { useReadoutFocusReturn } from '../hooks/useReadoutFocusReturn';
import { type TempoEditorState } from '../hooks/useTempoEditorState';

import { TempoFieldRow } from './TempoFieldRow';
import { TempoMapList } from './TempoMapList';

export const TempoBpmReadout = ({
    time,
    popoverSideOffset,
}: {
    time: TempoEditorState;
    popoverSideOffset?: number;
}): ReactElement => {
    // Shown with at most two decimals; the stored tempo is left as it is.
    const shownTempo = roundToHundredths(time.tempoField.tempo);
    const surfaceRef = useRef<HTMLDivElement>(null);
    const focusReturn = useReadoutFocusReturn(time.mapOpen);

    return (
        <Popover open={time.mapOpen} onOpenChange={time.setMapOpen}>
            <Tooltip>
                <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                        <Button
                            onClick={focusReturn.onTriggerClick}
                            variant="bare"
                            size="bare"
                            aria-label={`Tempo: ${shownTempo} BPM. Click to edit.`}
                            data-testid="transport-tempo"
                            className="grid justify-start justify-items-start gap-px rounded-sm font-normal"
                        >
                            {/* Wide enough for 132.45, so that a running ramp moves nothing. */}
                            <span className="w-[5.5ch] text-left text-[13px] leading-4 tabular-nums">{shownTempo}</span>
                            <span className="text-[11px] leading-[14px] tracking-[0.01em] text-text-tertiary">BPM</span>
                        </Button>
                    </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent>Tempo</TooltipContent>
            </Tooltip>
            <PopoverContent
                ref={surfaceRef}
                sideOffset={popoverSideOffset}
                aria-label="Tempo"
                className="daw-sheet-focus w-[22rem]"
                onOpenAutoFocus={(event) => {
                    // The tempo field's tooltip would open with focus and take the first Escape.
                    event.preventDefault();
                    surfaceRef.current?.focus();
                }}
                onKeyDownCapture={focusReturn.onContentKeyDownCapture}
                onPointerDownCapture={focusReturn.onContentPointerDownCapture}
                onCloseAutoFocus={focusReturn.onCloseAutoFocus}
                onEscapeKeyDown={(event) => {
                    // An Escape that ends a composition belongs to the input method.
                    if (event.isComposing) {
                        event.preventDefault();
                        return;
                    }
                    // Escape first gives up an open tempo-change edit, and only then closes.
                    if (time.editingChangeId === null) {
                        return;
                    }
                    event.preventDefault();
                    time.cancelEditChange();
                }}
            >
                <h3 className="mb-1.5 text-xs font-semibold text-foreground">Tempo</h3>
                <TempoFieldRow time={time} />
                <TempoMapList time={time} />
            </PopoverContent>
        </Popover>
    );
};
