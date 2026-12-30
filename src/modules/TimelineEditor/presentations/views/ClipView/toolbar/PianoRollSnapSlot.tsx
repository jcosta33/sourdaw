import { type ReactElement } from 'react';

import { ChevronDown } from 'lucide-react';

import { DawMenuButton } from '#/components/daw/DawMenuParts';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';

import { TOOL_ROW_PART_WIDTH } from '../../../helpers/fitPianoRollToolbar';
import { TOOL_SLOT_CLASS_NAME } from '../toolSlotClassName';

/** gridSnap is in beats of 4/4, so the 1-beat grid is the 1/4 note, as in the context menus. */
const SNAP_VALUES = [
    { value: 1, label: '1/4' },
    { value: 0.5, label: '1/8' },
    { value: 0.25, label: '1/16' },
    { value: 0.125, label: '1/32' },
];

export type PianoRollSnapSlotProps = {
    gridSnap: number;
    onGridSnapChange: (gridSnap: number) => void;
};

/** A slot of the tool row, or a row of the Options list, over the same choices. */
export function PianoRollSnapSlot({
    gridSnap,
    onGridSnapChange,
    inOptions = false,
}: PianoRollSnapSlotProps & { inOptions?: boolean }): ReactElement {
    const label = SNAP_VALUES.find((entry) => entry.value === gridSnap)?.label ?? '1/32';

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                {inOptions ? (
                    <DawMenuButton trailingContent={label} aria-label={`Snap ${label}`} data-testid="toolbar-snap">
                        Snap
                    </DawMenuButton>
                ) : (
                    <Button
                        type="button"
                        variant="bare"
                        size="bare"
                        className={cn(TOOL_SLOT_CLASS_NAME, 'shrink-0')}
                        style={{ width: TOOL_ROW_PART_WIDTH.snap }}
                        data-testid="toolbar-snap"
                    >
                        <span className="text-[12px] leading-4 text-text-tertiary">Snap</span>{' '}
                        <span className="min-w-0 flex-1 truncate text-left text-[12.5px] leading-4">{label}</span>
                        <ChevronDown aria-hidden="true" className="size-3 text-text-tertiary" />
                    </Button>
                )}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" aria-label="Snap" data-toolbar-options={inOptions ? '' : undefined}>
                <DropdownMenuRadioGroup
                    value={String(gridSnap)}
                    onValueChange={(value) => onGridSnapChange(Number(value))}
                >
                    {SNAP_VALUES.map((entry) => (
                        <DropdownMenuRadioItem key={entry.label} value={String(entry.value)}>
                            {entry.label}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
