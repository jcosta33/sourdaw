import { type ReactElement, useId } from 'react';

import { ChevronLeft, ChevronRight } from 'lucide-react';

import { type ClosedProps } from '#/components/closedProps';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type DevicePresetSlotChoices = {
    /** Names the button that opens the list, and so the list. */
    label: string;
    items: readonly { id: string; name: string }[];
    chosenId: string;
    onChoose: (id: string) => void;
};

type DevicePresetSlotProps = ClosedProps<{
    name: string;
    onPrevious: () => void;
    onNext: () => void;
    previousLabel: string;
    nextLabel: string;
    disabled?: boolean;
    /** `compact` is for a short name, such as a pattern's. */
    width?: 'compact';
    /** With these the name is a button that opens them as a list. */
    choices?: DevicePresetSlotChoices;
}>;

/** From the box's left edge to the name button: its padding and the previous key. */
const NAME_INSET_PX = 28;

const KEY_CLASS_NAME =
    'grid h-6 w-[26px] shrink-0 place-items-center rounded-micro text-text-tertiary hover:text-text-primary';

/** The name, which says itself to a screen reader when it changes. */
const SlotName = ({ name, id }: { name: string; id?: string }): ReactElement => (
    <span
        id={id}
        aria-live="polite"
        title={name}
        className="min-w-0 flex-1 translate-y-[0.5px] truncate text-center text-[12.5px] font-[450] leading-7 text-text-primary"
    >
        {name}
    </span>
);

/**
 * The name as a button over its list. It lies flat: the slot is already pressed in. Its own name stays the same
 * while the current one describes it, so a change of name is said once, by the live region.
 */
const ChoiceName = ({
    name,
    choices,
    disabled,
}: {
    name: string;
    choices: DevicePresetSlotChoices;
    disabled: boolean;
}): ReactElement => {
    const nameId = useId();

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    type="button"
                    variant="bare"
                    size="bare"
                    className="flex h-7 min-w-0 flex-1 rounded-micro disabled:opacity-100"
                    aria-label={choices.label}
                    aria-describedby={nameId}
                    disabled={disabled}
                >
                    <SlotName name={name} id={nameId} />
                </Button>
            </DropdownMenuTrigger>
            {/* The list stands on the box's left edge and is at least as wide as the box. */}
            <DropdownMenuContent
                align="start"
                alignOffset={-NAME_INSET_PX}
                className="min-w-[max(10rem,calc(var(--radix-dropdown-menu-trigger-width)+56px))]"
            >
                <DropdownMenuRadioGroup value={choices.chosenId} onValueChange={choices.onChoose}>
                    {choices.items.map((item) => (
                        <DropdownMenuRadioItem key={item.id} value={item.id}>
                            {item.name}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

/** What a device is on, such as a preset or a pattern, between the keys that step to its neighbours. */
export const DevicePresetSlot = ({
    name,
    onPrevious,
    onNext,
    previousLabel,
    nextLabel,
    disabled = false,
    width,
    choices,
}: DevicePresetSlotProps): ReactElement => (
    <div
        className={cn(
            'daw-recess flex h-7',
            width === 'compact' ? 'w-[128px]' : 'w-[214px]',
            'shrink-0 items-center rounded-sm px-0.5',
            FORCED_EDGE_CLASS_NAME
        )}
    >
        <Button
            type="button"
            variant="bare"
            size="bare"
            className={KEY_CLASS_NAME}
            aria-label={previousLabel}
            disabled={disabled}
            onClick={onPrevious}
        >
            <ChevronLeft aria-hidden="true" className="size-3.5" />
        </Button>
        {choices ? <ChoiceName name={name} choices={choices} disabled={disabled} /> : <SlotName name={name} />}
        <Button
            type="button"
            variant="bare"
            size="bare"
            className={KEY_CLASS_NAME}
            aria-label={nextLabel}
            disabled={disabled}
            onClick={onNext}
        >
            <ChevronRight aria-hidden="true" className="size-3.5" />
        </Button>
    </div>
);
