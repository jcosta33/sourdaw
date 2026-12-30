import { cn } from '#/utils/Styles/cn';

/** The bar shown while something of unknown length is awaited. It carries no value, so it is not announced. */
export const DawSegmentBar = ({ className }: { className?: string }) => (
    <div
        aria-hidden
        data-testid="segment-bar"
        className={cn('daw-segment-bar relative h-[10px] w-[224px] shrink-0 rounded-[3px]', className)}
    />
);
