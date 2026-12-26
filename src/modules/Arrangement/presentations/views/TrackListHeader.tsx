/**
 * The band over the track column: the master's display, or "Tracks" where there is no master, and two
 * keys, with the rarer controls behind a third key that shows on hover or focus, and on a right-click
 * of the band.
 */

import { type MouseEvent, type ReactElement, useRef, useState } from 'react';

import { Row } from '#/components/layout';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { cn } from '#/utils/Styles/cn';

import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { toggleInlineAutomation } from '../../useCases/timelineEditing/toggleInlineAutomation';
import { useTracks } from '../hooks/useTracks';

import { MasterDisplay } from './MasterDisplay';
import { MasterFreezeAlert } from './MasterFreezeAlert';
import { TrackListAddMenu } from './TrackListAddMenu';
import { TrackListBandKey } from './TrackListBandKey';
import { TrackListOptionsMenu } from './TrackListOptionsMenu';
import { useTrackOptionsReveal } from './useTrackOptionsReveal';

type TrackListHeaderProps = {
    /** The height of everything the timeline stacks above its lanes. */
    height: number;
    onAddChord?: (opener: HTMLElement | null) => void;
};

/** The lowest band whose name stands at its top, over the bars; in a lower one it is centred. */
const NAME_AT_TOP_HEIGHT = 40;

export const TrackListHeader = ({ height, onAddChord }: TrackListHeaderProps): ReactElement => {
    const [isOptionsOpen, setIsOptionsOpen] = useState(false);
    const [optionsAlignOffset, setOptionsAlignOffset] = useState(0);
    const optionsTriggerRef = useRef<HTMLButtonElement>(null);
    const automationKeyRef = useRef<HTMLButtonElement>(null);
    const isInlineAutomationVisible = useStoreSelector(
        timelineEditingStore,
        (state) => state?.automationVisibility === 'overlay'
    );
    const optionsReveal = useTrackOptionsReveal(isOptionsOpen);
    const { tracks, selectedTrackId } = useTracks();
    const masterTrack = tracks.find((track) => track.kind === 'master');
    const isMasterSelected = masterTrack !== undefined && masterTrack.id === selectedTrackId;
    const isNameAtTop = masterTrack !== undefined && height >= NAME_AT_TOP_HEIGHT;

    const handleOptionsOpenChange = (open: boolean): void => {
        if (open) {
            // The key's distance from the column's left edge, so that the menu starts there, not over the library.
            setOptionsAlignOffset(-(optionsTriggerRef.current?.offsetLeft ?? 0));
        }
        setIsOptionsOpen(open);
    };
    const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
        // A menu or tooltip of the band is portalled out of it, yet its events still bubble here.
        if (event.target instanceof Node && !event.currentTarget.contains(event.target)) {
            return;
        }
        event.preventDefault();
        handleOptionsOpenChange(true);
    };

    return (
        <Row
            shrink={false}
            // The band is the container its contents measure; a container cannot restyle itself.
            className="group/band @container/track-band relative z-20 bg-[linear-gradient(90deg,var(--surface-default),var(--surface-base))] shadow-[inset_0_1px_var(--color-timeline-band-line),var(--shadow-timeline-header)]"
            style={{ height }}
            onContextMenu={handleContextMenu}
        >
            {masterTrack ? (
                <MasterDisplay
                    masterTrackId={masterTrack.id}
                    isSelected={isMasterSelected}
                    height={height}
                    keyRef={automationKeyRef}
                />
            ) : null}
            {/* 8px on the right and the column's 1px edge keep the keys 9px in from the column. */}
            <Row
                gap={2}
                className={cn(
                    'w-full pl-3 pr-2 @max-[188px]/track-band:gap-1 @max-[188px]/track-band:pl-1 @max-[188px]/track-band:pr-1',
                    // Over the master's key, which takes every press that lands on none of these.
                    masterTrack && 'pointer-events-none relative self-stretch [&_button]:pointer-events-auto'
                )}
            >
                <Row
                    gap={2}
                    className={cn(
                        'mr-auto @max-[188px]/track-band:gap-1',
                        // The height of the name's line, so that the warning beside it stays on that line.
                        isNameAtTop && 'mt-[7px] h-[17px] self-start'
                    )}
                >
                    {/* Narrow, the title keeps the width of the options key that lies over it, so
                        that key never reaches the alert. While the key shows, the title is not drawn. */}
                    <strong
                        // The master's key carries the name.
                        aria-hidden={masterTrack ? true : undefined}
                        className={cn(
                            'truncate text-[13px] leading-[1.3] font-semibold @max-[188px]/track-band:min-w-[34px] @max-[156px]/track-band:min-w-6',
                            masterTrack && !isMasterSelected ? 'text-text-secondary' : 'text-text-primary',
                            optionsReveal.titleClassName
                        )}
                    >
                        {masterTrack ? 'Master' : 'Tracks'}
                    </strong>
                    <MasterFreezeAlert onFocusLost={() => optionsTriggerRef.current?.focus()} />
                </Row>
                <TrackListOptionsMenu
                    open={isOptionsOpen}
                    onOpenChange={handleOptionsOpenChange}
                    alignOffset={optionsAlignOffset}
                    triggerRef={optionsTriggerRef}
                    revealClassName={optionsReveal.keyClassName}
                />
                <TrackListBandKey
                    ref={automationKeyRef}
                    aria-label="Inline automation"
                    tooltip="Inline automation"
                    aria-pressed={isInlineAutomationVisible}
                    onClick={toggleInlineAutomation}
                >
                    <svg
                        viewBox="0 0 24 24"
                        className="size-4"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={1.8}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <path d="M3 17l6-8 5 5 7-9" />
                    </svg>
                </TrackListBandKey>
                <TrackListAddMenu onAddChord={onAddChord} />
            </Row>
        </Row>
    );
};
