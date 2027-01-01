/**
 * The band over the track column: the master's display, or "Tracks" where there is no master, and two
 * keys, with the rarer controls behind a third key that shows under the pointer or the keyboard's
 * focus, and on a right-click of the band.
 */

import { type MouseEvent, type ReactElement, useRef, useState } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { useTracks } from '../hooks/useTracks';

import { getMasterBarRoom } from './masterBars';
import { MasterDisplay } from './MasterDisplay';
import { TrackListAddMenu } from './TrackListAddMenu';
import { TrackListAutomationKey } from './TrackListAutomationKey';
import { TrackListBandName } from './TrackListBandName';
import { TrackListOptionsMenu } from './TrackListOptionsMenu';
import { useTrackOptionsReveal } from './useTrackOptionsReveal';

type TrackListHeaderProps = {
    /** The height of everything the timeline stacks above its lanes. */
    height: number;
    onAddChord?: (opener: HTMLElement | null) => void;
};

export const TrackListHeader = ({ height, onAddChord }: TrackListHeaderProps): ReactElement => {
    const [isOptionsOpen, setIsOptionsOpen] = useState(false);
    const [optionsAlignOffset, setOptionsAlignOffset] = useState(0);
    const optionsTriggerRef = useRef<HTMLButtonElement>(null);
    const automationKeyRef = useRef<HTMLButtonElement>(null);
    const bandRef = useRef<HTMLDivElement>(null);
    const optionsReveal = useTrackOptionsReveal(isOptionsOpen, bandRef, optionsTriggerRef);
    const { tracks, selectedTrackId } = useTracks();
    const masterTrack = tracks.find((track) => track.kind === 'master');
    const isMasterSelected = masterTrack !== undefined && masterTrack.id === selectedTrackId;
    const hasMasterBars = masterTrack !== undefined && getMasterBarRoom(height) !== null;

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
            ref={bandRef}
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
                    optionsKeyRef={optionsTriggerRef}
                    isOptionsKeyInSight={optionsReveal.isInSight}
                />
            ) : null}
            {/* The right padding matches the rows', so the band's keys end in line with theirs. */}
            <Row
                gap={2}
                className={cn(
                    'w-full pl-3 pr-[9px] @max-[188px]/track-band:gap-1 @max-[188px]/track-band:pl-1 @max-[188px]/track-band:pr-[5px]',
                    // Over the master's key, which takes every press that lands on none of these.
                    masterTrack && 'pointer-events-none relative self-stretch [&_button]:pointer-events-auto'
                )}
            >
                <TrackListBandName
                    hasMaster={masterTrack !== undefined}
                    isMasterSelected={isMasterSelected}
                    height={height}
                    titleClassName={optionsReveal.titleClassName}
                    onFocusLost={() => optionsTriggerRef.current?.focus()}
                />
                <TrackListOptionsMenu
                    open={isOptionsOpen}
                    onOpenChange={handleOptionsOpenChange}
                    alignOffset={optionsAlignOffset}
                    triggerRef={optionsTriggerRef}
                    revealClassName={optionsReveal.keyClassName}
                    isOverBars={hasMasterBars}
                />
                <TrackListAutomationKey ref={automationKeyRef} />
                <TrackListAddMenu onAddChord={onAddChord} />
            </Row>
        </Row>
    );
};
