import { type CSSProperties, type HTMLAttributes, type ReactElement, type ReactNode, useId } from 'react';

import { type WorkspaceState } from '#/modules/WorkspaceShell/stores';
import { cn } from '#/utils/Styles/cn';

export type ChannelStripWidth = WorkspaceState['channelStripWidth'];

/** The strip's own width without and with the side column, the column its parts keep, and the side column. */
const WIDTHS: Record<ChannelStripWidth, { alone: string; withSide: string; main: string; side: string }> = {
    narrow: { alone: 'w-16', withSide: 'w-[172px]', main: 'w-[63px] px-0.5', side: 'left-[65px] w-[98px]' },
    normal: { alone: 'w-19', withSide: 'w-[184px]', main: 'w-[75px] px-1.5', side: 'left-[77px] w-[98px]' },
    wide: { alone: 'w-27', withSide: 'w-[249px]', main: 'w-[107px] px-1.5', side: 'left-[109px] w-[131px]' },
};

type MixerStripFrameProps = Omit<HTMLAttributes<HTMLDivElement>, 'style'> & {
    width: ChannelStripWidth;
    selected: boolean;
    /** Absent on a track with no colour of its own, which then takes the neutral line and wash. */
    trackColor?: string;
    /** What the screen reader hears after the strip's name. */
    description?: string;
    /** Sections beside the strip; the strip widens to hold them. */
    side?: ReactNode;
};

export const MixerStripFrame = ({
    width,
    selected,
    trackColor,
    description,
    side,
    className,
    children,
    'aria-describedby': describedBy,
    ...props
}: MixerStripFrameProps): ReactElement => {
    const descriptionId = useId();
    const describers = [description ? descriptionId : undefined, describedBy].filter(Boolean).join(' ');
    const widths = WIDTHS[width];
    // React writes a custom property through `style` as it stands.
    const style: CSSProperties & { '--track-color'?: string } = { '--track-color': trackColor };
    return (
        <div
            {...props}
            role="row"
            aria-selected={selected}
            aria-describedby={describers || undefined}
            data-selected={selected || undefined}
            className={cn(
                'mixer-strip mixer-strip-ground relative flex shrink-0 cursor-pointer',
                side ? widths.withSide : widths.alone,
                className
            )}
            style={style}
        >
            <div className={cn('flex min-h-0 shrink-0 flex-col items-center gap-2 pt-2.5 pb-[7px]', widths.main)}>
                {children}
            </div>
            {side ? (
                // The column starts a pixel left of its sections, room for the ring of a lamp on their left edge.
                <div
                    className={cn(
                        'absolute top-1 bottom-[7px] flex cursor-default flex-col gap-3 overflow-x-hidden overflow-y-auto pt-1.5 pl-px',
                        widths.side
                    )}
                >
                    {side}
                </div>
            ) : null}
            {description ? (
                <span id={descriptionId} className="sr-only">
                    {description}
                </span>
            ) : null}
        </div>
    );
};
