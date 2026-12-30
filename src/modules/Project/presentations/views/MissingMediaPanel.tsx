import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';
import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { readRelinkAudioSourceEligibility, revealClip } from '#/modules/Arrangement/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    defaultMissingMediaStoreState,
    type MissingMediaItem,
    missingMediaStore,
} from '../../stores/missingMediaStore';
import { locateMissingMedia } from '../../useCases/locateMissingMedia';

/** Frozen renders require re-rendering; a missing source can be relinked only
 * when every clip owner is editable. */
function describeRepair(
    item: MissingMediaItem,
    eligibility: ReturnType<typeof readRelinkAudioSourceEligibility>
): string {
    if (item.kind === 'loopStationSlot') {
        return 'Loop Station audio is unavailable; this slot cannot be relinked here';
    }
    if (item.kind === 'frozenTrack') {
        return 'Unfreeze the track to re-render its audio';
    }
    if (eligibility === 'frozen') {
        return 'Unfreeze every track using this source, then locate the replacement file';
    }
    if (eligibility !== 'eligible') {
        return 'This source cannot be relinked until its clip owners are editable';
    }
    return 'Drop a replacement file on its waveform in the Editor to relink it';
}

/** `bufferId` is not unique per row: splitting or duplicating a clip leaves two
 * clips on one track sharing a source buffer, which is identical in kind,
 * track and buffer. The clip id is the only disambiguator, and a frozen track
 * has exactly one frozen buffer, so its track id serves. */
function rowKey(item: MissingMediaItem): string {
    if (item.kind === 'loopStationSlot') {
        return `loopStationSlot:${item.slotId}`;
    }
    if (item.kind === 'frozenTrack') {
        return `frozenTrack:${item.trackId}`;
    }
    return `clip:${item.clipId ?? item.bufferId}`;
}

type MissingMediaRowProps = {
    item: MissingMediaItem;
    eligibility: ReturnType<typeof readRelinkAudioSourceEligibility>;
    primary: boolean;
    locatingBufferId: string | null;
    onLocate: (item: MissingMediaItem) => Promise<void>;
};

const MissingMediaRowControls = ({
    item,
    eligibility,
    primary,
    locatingBufferId,
    onLocate,
}: MissingMediaRowProps): ReactElement | null => {
    if (item.kind !== 'clip') {
        return null;
    }
    let locateButton: ReactElement | null = null;
    if (primary && eligibility === 'eligible') {
        const isLocating = locatingBufferId === item.bufferId;
        locateButton = (
            <Button
                size="sm"
                variant="default"
                disabled={locatingBufferId !== null && !isLocating}
                // The locating key keeps focus: a focused button that becomes `disabled` drops it to the page.
                aria-disabled={isLocating}
                onClick={() => {
                    if (locatingBufferId === null) {
                        void onLocate(item);
                    }
                }}
            >
                {isLocating ? 'Locating…' : 'Locate…'}
            </Button>
        );
    }
    const clipId = item.clipId;
    let revealButton: ReactElement | null = null;
    if (clipId) {
        revealButton = (
            <Button size="sm" variant="default" onClick={() => revealClip(clipId)}>
                Reveal clip
            </Button>
        );
    }
    return (
        <div className="mt-2 flex gap-2">
            {locateButton}
            {revealButton}
        </div>
    );
};

const MissingMediaRow = (props: MissingMediaRowProps): ReactElement => {
    const { item, eligibility } = props;
    return (
        <li>
            <p className="truncate text-[13px] leading-[18px]" title={item.label}>{item.label}</p>
            <p className="truncate text-caption leading-[15px] text-text-secondary" title={item.trackName}>
                {item.trackName}
            </p>
            <p className="text-caption leading-[15px] text-text-tertiary">{describeRepair(item, eligibility)}</p>
            <MissingMediaRowControls {...props} />
        </li>
    );
};

export const MissingMediaPanel = (): ReactElement | null => {
    const missingMedia = useStore(missingMediaStore, defaultMissingMediaStoreState);
    const hasItems = missingMedia.items.length > 0;
    const hadItemsRef = useRef(hasItems);

    useEffect(() => {
        if (hadItemsRef.current && !hasItems) {
            focusLandmarkIfUnfocused();
        }
        hadItemsRef.current = hasItems;
    }, [hasItems]);

    if (!hasItems) {
        return null;
    }
    return <MissingMediaPanelContent items={missingMedia.items} />;
};

const MissingMediaPanelContent = ({ items }: { items: MissingMediaItem[] }): ReactElement => {
    const tracks = useStore(trackStore, defaultTrackState);
    const [open, setOpen] = useState(false);
    const [locatingBufferId, setLocatingBufferId] = useState<string | null>(null);
    const panelRef = useRef<HTMLDivElement>(null);

    // A relinked file takes its row, and the focused key in it, out of the panel.
    useEffect(() => {
        if (document.activeElement === document.body) {
            panelRef.current?.focus();
        }
    }, [items]);

    const primaryRowByBuffer = new Map<string, string>();
    const eligibilityByBuffer = new Map<string, ReturnType<typeof readRelinkAudioSourceEligibility>>();
    for (const item of items) {
        if (item.kind === 'clip' && !primaryRowByBuffer.has(item.bufferId)) {
            primaryRowByBuffer.set(item.bufferId, rowKey(item));
            eligibilityByBuffer.set(item.bufferId, readRelinkAudioSourceEligibility(item.bufferId, tracks));
        }
    }

    const handleLocate = async (item: MissingMediaItem): Promise<void> => {
        setLocatingBufferId(item.bufferId);
        try {
            await locateMissingMedia({ sourceBufferId: item.bufferId, label: item.label });
        } catch {
            notifyUser('Could not finish relinking missing media. Unresolved files remain listed.', 'error');
        } finally {
            setLocatingBufferId(null);
        }
    };

    // The headline counts *files*, not references: a clip split in two is one
    // file the user has to find, not two. The row count can exceed it, so the
    // detail view states both when they diverge.
    const fileCount = new Set(items.map((item) => item.bufferId)).size;
    const summary = `${String(fileCount)} ${fileCount === 1 ? 'file' : 'files'} missing`;
    const hasLoopSlots = items.some((item) => item.kind === 'loopStationSlot');
    let referenceNote =
        items.length === fileCount
            ? null
            : `Used by ${String(items.length)} clips and tracks — relinking a file repairs every place it is used.`;
    if (hasLoopSlots && items.length !== fileCount) {
        referenceNote = `Used by ${String(items.length)} references. Loop Station slots cannot be relinked here.`;
    }
    return (
        <div className="relative">
            <Popover open={open} onOpenChange={setOpen}>
                <PopoverTrigger asChild>
                    <Button aria-label={`${summary} — show details`} title={summary} size="bar">
                        {summary}
                    </Button>
                </PopoverTrigger>
                <PopoverContent
                    ref={panelRef}
                    align="start"
                    sideOffset={6}
                    aria-label="Missing media"
                    className="w-80 p-4"
                >
                    <h2 className="text-base leading-5">Missing media</h2>
                    <p className="mt-2 text-dense leading-4 text-text-secondary">
                        The project is missing this audio. Playback is silent where it is referenced.
                    </p>
                    {referenceNote ? (
                        <p className="mt-2 text-caption leading-[15px] text-text-tertiary">{referenceNote}</p>
                    ) : null}
                    {/* The side padding holds a key's focus ring, which the scrolling list would cut off. */}
                    <ul
                        className="-mx-1 mt-3 flex max-h-64 flex-col gap-3 overflow-y-auto overscroll-contain px-1 py-0.5"
                    >
                        {items.map((item) => (
                            <MissingMediaRow
                                key={rowKey(item)}
                                item={item}
                                eligibility={eligibilityByBuffer.get(item.bufferId) ?? 'missing'}
                                primary={primaryRowByBuffer.get(item.bufferId) === rowKey(item)}
                                locatingBufferId={locatingBufferId}
                                onLocate={handleLocate}
                            />
                        ))}
                    </ul>
                </PopoverContent>
            </Popover>
        </div>
    );
};
