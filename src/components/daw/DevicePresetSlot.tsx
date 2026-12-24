import { type ReactElement } from 'react';

import { ChevronLeft, ChevronRight } from 'lucide-react';

import { type ClosedProps } from '#/components/closedProps';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type DevicePresetSlotProps = ClosedProps<{
    name: string;
    onPrevious: () => void;
    onNext: () => void;
    previousLabel: string;
    nextLabel: string;
    disabled?: boolean;
    /** `compact` is for a short name, such as a pattern's. */
    width?: 'compact';
}>;

const KEY_CLASS_NAME =
    'grid h-6 w-[26px] shrink-0 place-items-center rounded-micro text-text-tertiary hover:text-text-primary';

/** What a device is on, such as a preset or a pattern, between the keys that step to its neighbours. */
export const DevicePresetSlot = ({
    name,
    onPrevious,
    onNext,
    previousLabel,
    nextLabel,
    disabled = false,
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
        <span
            aria-live="polite"
            title={name}
            className="min-w-0 flex-1 translate-y-[0.5px] truncate text-center text-[12.5px] font-[450] leading-7 text-text-primary"
        >
            {name}
        </span>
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
