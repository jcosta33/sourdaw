import { type ReactElement, useRef } from 'react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '#/components/ui/dialog';

import { type AdjustmentLayer } from '../../stores/adjustmentLayer';

type AffectedTracksPickerProps = {
    layer: AdjustmentLayer | null;
    tracks: Array<{ id: string; name: string }>;
    onClose: () => void;
    onChange: (trackIds: string[]) => void;
};

type AffectedTrackRowProps = {
    track: { id: string; name: string };
    active: boolean;
    onToggle: (trackId: string) => void;
};

function AffectedTrackRow({ track, active, onToggle }: AffectedTrackRowProps): ReactElement {
    return (
        <Row as="label" gap={2} className="cursor-pointer rounded-sm px-2 py-1 text-[13px] hover:bg-surface-raised">
            <DawCompactCheckbox type="checkbox" checked={active} onChange={() => onToggle(track.id)} />
            <span className="truncate">{track.name || track.id}</span>
        </Row>
    );
}

function AffectedTracksSummary({ count }: { count: number }): ReactElement {
    return (
        <DialogDescription className="text-xs">
            {count === 0
                ? 'No selection — all tracks at or below the insertion index receive this layer.'
                : `${String(count)} track${count === 1 ? '' : 's'} selected.`}
        </DialogDescription>
    );
}

export const AffectedTracksPicker = ({
    layer,
    tracks,
    onClose,
    onChange,
}: AffectedTracksPickerProps): ReactElement | null => {
    const sheetRef = useRef<HTMLDivElement>(null);

    if (!layer) {
        return null;
    }
    const selected = new Set(layer.affectedTrackIds);

    const toggle = (trackId: string) => {
        const next = new Set(selected);
        if (next.has(trackId)) {
            next.delete(trackId);
        } else {
            next.add(trackId);
        }
        onChange(Array.from(next));
    };

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
        >
            <DialogContent
                ref={sheetRef}
                aria-modal="true"
                className="daw-sheet-focus w-[320px] grid-rows-[auto_minmax(3rem,1fr)_auto] overflow-y-auto sm:max-w-[320px]"
                // Opened on a checkbox, one Space press would change which tracks the layer reaches.
                onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    sheetRef.current?.focus();
                }}
            >
                <DialogHeader>
                    <DialogTitle className="pr-6 text-base text-text-name wrap-anywhere">
                        Affected Tracks for {layer.name}
                    </DialogTitle>
                    <AffectedTracksSummary count={selected.size} />
                </DialogHeader>

                <Stack gap={1} className="min-h-0 max-h-[260px] overflow-y-auto pr-1">
                    {tracks.length === 0 ? (
                        <p className="text-[11px] text-text-tertiary">No tracks available.</p>
                    ) : (
                        tracks.map((track) => (
                            <AffectedTrackRow
                                key={track.id}
                                track={track}
                                active={selected.has(track.id)}
                                onToggle={toggle}
                            />
                        ))
                    )}
                </Stack>

                <DialogFooter className="flex-row justify-between sm:justify-between">
                    <Button variant="ghost" size="sm" type="button" onClick={() => onChange([])}>
                        Clear (= all below)
                    </Button>
                    <Button variant="default" size="sm" type="button" onClick={onClose}>
                        Done
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};
