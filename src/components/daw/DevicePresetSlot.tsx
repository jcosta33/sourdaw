import { type ReactElement } from 'react';

import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';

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

import { DeviceControlReason } from './DeviceControlReason';

type DevicePresetSlotChoices = {
    /** What the name's button does, such as "choose pattern". It is said after the current name. */
    label: string;
    items: readonly { id: string; name: string }[];
    chosenId: string;
    onChoose: (id: string) => void;
};

/** The two ways the step keys are switched off, of which a caller picks one. */
type StepSwitch =
    | {
          /** Switches the step keys off and takes them out of the tab order. */
          disabled?: boolean;
          stepDisabledReason?: undefined;
      }
    | {
          disabled?: never;
          /** Why the keys cannot step right now. While set they stay focusable, do nothing and say this. */
          stepDisabledReason: string | undefined;
      };

type DevicePresetSlotProps = ClosedProps<{
    name: string;
    onPrevious: () => void;
    onNext: () => void;
    previousLabel: string;
    nextLabel: string;
    /** `compact` is for a short name, such as a pattern's. */
    width?: 'compact';
    /** With these the name is a button that opens them as a list. */
    choices?: DevicePresetSlotChoices;
}> &
    StepSwitch;

/** From the box's left edge to the name button: its padding and the previous key. */
const NAME_INSET_PX = 28;

const KEY_SHAPE_CLASS_NAME = 'grid h-6 w-[26px] shrink-0 place-items-center rounded-micro';
const DISABLED_CLASS_NAME =
    'disabled:opacity-100 disabled:text-label-unavailable forced-colors:disabled:text-[GrayText]';
const LIVE_KEY_CLASS_NAME = `${KEY_SHAPE_CLASS_NAME} text-text-tertiary hover:text-text-primary ${DISABLED_CLASS_NAME}`;
// Drawn like a `disabled` key: the unavailable colour at full strength, so the focus ring of this still focusable
// key keeps its strength too. It names no hover or held colour, so neither brightens it.
const REFUSED_KEY_CLASS_NAME = `${KEY_SHAPE_CLASS_NAME} cursor-default text-label-unavailable forced-colors:text-[GrayText]`;

type StepKeyProps = {
    label: string;
    icon: LucideIcon;
    onStep: () => void;
    disabled: boolean;
    disabledReason: string | undefined;
};

const StepKey = ({ label, icon: Icon, onStep, disabled, disabledReason }: StepKeyProps): ReactElement => {
    const isRefused = disabledReason !== undefined;

    return (
        <DeviceControlReason reason={disabledReason ?? null}>
            {(reasonId) => (
                <Button
                    type="button"
                    variant="bare"
                    size="bare"
                    className={isRefused ? REFUSED_KEY_CLASS_NAME : LIVE_KEY_CLASS_NAME}
                    aria-label={label}
                    aria-disabled={isRefused || undefined}
                    aria-describedby={reasonId}
                    disabled={disabled}
                    onClick={isRefused ? undefined : onStep}
                >
                    <Icon aria-hidden="true" className="size-3.5" />
                </Button>
            )}
        </DeviceControlReason>
    );
};

const NAME_CLASS_NAME =
    'min-w-0 flex-1 translate-y-[0.5px] truncate text-center text-[12.5px] font-[450] leading-7 text-text-primary';

/** The name, which says itself to a screen reader when it changes. */
const SlotName = ({ name }: { name: string }): ReactElement => (
    <span aria-live="polite" title={name} className={NAME_CLASS_NAME}>
        {name}
    </span>
);

/**
 * The name as a button over its list. It lies flat: the slot is already pressed in. A button's children are read
 * as presentation, so the region that says a new name stays beside it, out of sight.
 */
const ChoiceName = ({
    name,
    choices,
    disabled,
}: {
    name: string;
    choices: DevicePresetSlotChoices;
    disabled: boolean;
}): ReactElement => (
    <>
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    type="button"
                    variant="bare"
                    size="bare"
                    className="flex h-7 min-w-0 flex-1 rounded-micro disabled:opacity-100"
                    // The name on screen comes first, so that speaking it reaches the button.
                    aria-label={`${name}, ${choices.label}`}
                    disabled={disabled}
                >
                    {/* A list of one disables the button, but its name is a value, never drawn as unavailable. */}
                    <span title={name} className={cn(NAME_CLASS_NAME, disabled && 'forced-colors:text-[CanvasText]')}>
                        {name}
                    </span>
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
        <span aria-live="polite" className="sr-only">
            {name}
        </span>
    </>
);

/** What a device is on, such as a preset or a pattern, between the keys that step to its neighbours. */
export const DevicePresetSlot = ({
    name,
    onPrevious,
    onNext,
    previousLabel,
    nextLabel,
    disabled = false,
    stepDisabledReason,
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
        <StepKey
            label={previousLabel}
            icon={ChevronLeft}
            onStep={onPrevious}
            disabled={disabled}
            disabledReason={stepDisabledReason}
        />
        {choices ? <ChoiceName name={name} choices={choices} disabled={disabled} /> : <SlotName name={name} />}
        <StepKey
            label={nextLabel}
            icon={ChevronRight}
            onStep={onNext}
            disabled={disabled}
            disabledReason={stepDisabledReason}
        />
    </div>
);
