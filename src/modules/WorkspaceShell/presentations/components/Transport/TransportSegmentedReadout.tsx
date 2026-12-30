import { type ReactElement, type ReactNode, type Ref, type RefObject } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type TransportSegmentedReadoutProps = {
    segments: [ReactNode, ReactNode, ReactNode];
    separators: [ReactNode, ReactNode];
    firstSegmentRef?: RefObject<HTMLSpanElement | null>;
    secondSegmentRef?: RefObject<HTMLSpanElement | null>;
    thirdSegmentRef?: RefObject<HTMLSpanElement | null>;
    recording?: boolean;
    onClick: () => void;
    ariaLabel: string;
    ref?: Ref<HTMLButtonElement>;
    'data-testid'?: string;
};

/** The position in the transport well: one size and one colour for every digit and dot. */
export const TransportSegmentedReadout = ({
    segments,
    separators,
    firstSegmentRef,
    secondSegmentRef,
    thirdSegmentRef,
    recording = false,
    onClick,
    ariaLabel,
    ...rest
}: TransportSegmentedReadoutProps): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        className={cn(
            'w-[126px] justify-start gap-0 rounded-sm text-[23px] [font-weight:var(--weight-large)] leading-none tracking-[-0.02em] tabular-nums',
            recording ? 'text-state-record' : 'text-lit'
        )}
        onClick={onClick}
        aria-label={ariaLabel}
        {...rest}
    >
        <span ref={firstSegmentRef}>{segments[0]}</span>
        <span>{separators[0]}</span>
        <span ref={secondSegmentRef}>{segments[1]}</span>
        <span>{separators[1]}</span>
        <span ref={thirdSegmentRef}>{segments[2]}</span>
    </Button>
);
