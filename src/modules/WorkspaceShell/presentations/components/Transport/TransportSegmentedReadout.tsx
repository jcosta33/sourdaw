import { type ReactElement, type ReactNode, type RefObject } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type TransportSegmentedReadoutProps = {
    label: ReactNode;
    segments: [ReactNode, ReactNode, ReactNode];
    separators: [ReactNode, ReactNode];
    segmentRefs?: [
        RefObject<HTMLSpanElement | null>,
        RefObject<HTMLSpanElement | null>,
        RefObject<HTMLSpanElement | null>,
    ];
    active?: boolean;
    onClick: () => void;
    ariaLabel: string;
    'data-testid'?: string;
};

export const TransportSegmentedReadout = ({
    label,
    segments,
    separators,
    segmentRefs,
    active = false,
    onClick,
    ariaLabel,
    ...rest
}: TransportSegmentedReadoutProps): ReactElement => {
    const primaryTone = active ? 'text-lit' : 'text-text-primary';
    const secondaryTone = active ? 'text-lit/80' : 'text-text-tertiary';

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            className="daw-readout-well group flex cursor-pointer items-center gap-0.5 rounded-sm px-2.5 py-1 font-mono font-medium tabular-nums transition-colors"
            onClick={onClick}
            aria-label={ariaLabel}
            {...rest}
        >
            <DawEyebrowLabel size="xs" className="mr-1.5 font-sans">
                {label}
            </DawEyebrowLabel>
            <span ref={segmentRefs?.[0]} className={cn('min-w-8 text-right text-xl', primaryTone)}>
                {segments[0]}
            </span>
            <span className="mt-0.5 text-sm text-text-tertiary">{separators[0]}</span>
            <span ref={segmentRefs?.[1]} className={cn('min-w-6 text-xl', primaryTone)}>
                {segments[1]}
            </span>
            <span className="mt-0.5 text-sm text-text-tertiary">{separators[1]}</span>
            <span ref={segmentRefs?.[2]} className={cn('mt-0.5 min-w-8 text-sm', secondaryTone)}>
                {segments[2]}
            </span>
        </Button>
    );
};
