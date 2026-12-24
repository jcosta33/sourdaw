/**
 * The band over the track column: "Tracks" and two keys, with the rarer controls behind a third key
 * that shows on hover or focus, and on a right-click of the band.
 */

import { type MouseEvent, type ReactElement, useRef, useState } from 'react';

import { Row } from '#/components/layout';
import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { toggleInlineAutomation } from '../../useCases/timelineEditing/toggleInlineAutomation';

import { MasterFreezeAlert } from './MasterFreezeAlert';
import { TrackListAddMenu } from './TrackListAddMenu';
import { TrackListBandKey } from './TrackListBandKey';
import { TrackListOptionsMenu } from './TrackListOptionsMenu';

type TrackListHeaderProps = {
    /** The height of everything the timeline stacks above its lanes. */
    height: number;
    onAddChord?: (opener: HTMLElement | null) => void;
};

export const TrackListHeader = ({ height, onAddChord }: TrackListHeaderProps): ReactElement => {
    const [isOptionsOpen, setIsOptionsOpen] = useState(false);
    const [optionsAlignOffset, setOptionsAlignOffset] = useState(0);
    const optionsTriggerRef = useRef<HTMLButtonElement>(null);
    const isInlineAutomationVisible = useStoreSelector(
        timelineEditingStore,
        (state) => state?.automationVisibility === 'overlay'
    );

    const handleOptionsOpenChange = (open: boolean): void => {
        if (open) {
            // The key's distance from the column's left edge, so that the menu starts there, not over the library.
            setOptionsAlignOffset(-(optionsTriggerRef.current?.offsetLeft ?? 0));
        }
        setIsOptionsOpen(open);
    };
    const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
        event.preventDefault();
        handleOptionsOpenChange(true);
    };

    return (
        <Row
            shrink={false}
            gap={2}
            // 8px on the right and the column's 1px edge keep the keys 9px in from the column.
            className="group/band relative z-20 bg-[linear-gradient(90deg,var(--surface-default),var(--surface-base))] pl-3 pr-2 shadow-[inset_0_1px_var(--color-timeline-band-line),var(--shadow-timeline-header)]"
            style={{ height }}
            onContextMenu={handleContextMenu}
        >
            <Row gap={2} className="mr-auto">
                <strong className="truncate text-[13px] font-semibold text-text-primary">Tracks</strong>
                <MasterFreezeAlert />
            </Row>
            <TrackListOptionsMenu
                open={isOptionsOpen}
                onOpenChange={handleOptionsOpenChange}
                alignOffset={optionsAlignOffset}
                triggerRef={optionsTriggerRef}
            />
            <TrackListBandKey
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
    );
};
