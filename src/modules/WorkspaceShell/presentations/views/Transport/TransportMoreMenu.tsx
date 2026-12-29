import { type ReactElement, type RefObject } from 'react';

import { Ellipsis } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { TempoEditor } from '#/modules/TimelineEditor/presentations/views';

import { toggleRippleEditing } from '../../../useCases/rippleEditing';
import { ToolSelector } from '../ToolSelector';

import { AutoScrollToggle } from './AutoScrollToggle';
import { UndoRedoButtons } from './UndoRedoButtons';

export type TransportMoreMenuProps = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    triggerRef: RefObject<HTMLButtonElement | null>;
    surfaceRef: RefObject<HTMLDivElement | null>;
    rippleEditing: boolean;
    canUndo: boolean;
    canRedo: boolean;
};

/** What the narrow transport row has no room for, behind its More key. */
export const TransportMoreMenu = ({
    open,
    onOpenChange,
    triggerRef,
    surfaceRef,
    rippleEditing,
    canUndo,
    canRedo,
}: TransportMoreMenuProps): ReactElement => (
    <div className="transport-bar__action-more">
        <Popover open={open} onOpenChange={onOpenChange}>
            <PopoverTrigger asChild>
                <Button ref={triggerRef} variant="ghost" size="icon-sm" aria-label="More transport controls">
                    <Ellipsis className="size-3.5" aria-hidden="true" />
                </Button>
            </PopoverTrigger>
            <PopoverContent
                ref={surfaceRef}
                align="end"
                aria-label="More transport controls"
                className="daw-sheet-focus"
                // The first control's tooltip would open with focus and take the first Escape.
                onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    surfaceRef.current?.focus();
                }}
            >
                <div className="space-y-2">
                    <TempoEditor />
                    <div className="flex items-center gap-1 border-t border-border-soft pt-2">
                        <AutoScrollToggle />
                        <ToolSelector rippleEditing={rippleEditing} onToggleRipple={toggleRippleEditing} compact />
                        <UndoRedoButtons canUndo={canUndo} canRedo={canRedo} />
                    </div>
                </div>
            </PopoverContent>
        </Popover>
    </div>
);
