import { type ReactElement } from 'react';

import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';

import { type ClosedProps } from '#/components/closedProps';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { DeviceControlReason } from './DeviceControlReason';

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
}> &
    StepSwitch;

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
        <span
            aria-live="polite"
            title={name}
            className="min-w-0 flex-1 translate-y-[0.5px] truncate text-center text-[12.5px] font-[450] leading-7 text-text-primary"
        >
            {name}
        </span>
        <StepKey
            label={nextLabel}
            icon={ChevronRight}
            onStep={onNext}
            disabled={disabled}
            disabledReason={stepDisabledReason}
        />
    </div>
);
