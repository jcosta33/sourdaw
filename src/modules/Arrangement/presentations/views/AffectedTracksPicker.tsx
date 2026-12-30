import { type ReactElement } from 'react';

import { X } from 'lucide-react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { SIGNAL_TEXT_CLASS, signalColorStyle } from '#/components/daw/signalTintStyle';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent } from '#/components/ui/dialog';
import { cn } from '#/utils/Styles/cn';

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
        <Row as="label" gap={2} className="cursor-pointer rounded-sm px-2 py-1 text-[11px] hover:bg-surface-raised">
            <DawCompactCheckbox type="checkbox" checked={active} onChange={() => onToggle(track.id)} />
            <span className="truncate">{track.name || track.id}</span>
        </Row>
    );
}

function AffectedTracksSummary({ count }: { count: number }): ReactElement {
    return (
        <p className="text-[11px] text-text-tertiary">
            {count === 0
                ? 'No selection — all tracks at or below the insertion index receive this layer.'
                : `${String(count)} track${count === 1 ? '' : 's'} selected.`}
        </p>
    );
}

function AffectedTracksHeader({ layer, onClose }: { layer: AdjustmentLayer; onClose: () => void }): ReactElement {
    return (
        <Row justify="between">
            <div>
                <div className={cn('text-xs font-medium', SIGNAL_TEXT_CLASS)} style={signalColorStyle(layer.color)}>
                    {layer.name}
                </div>
                <div className="text-[11px] uppercase tracking-wider text-text-tertiary">Affected Tracks</div>
            </div>
            <Button variant="ghost" size="icon-xs" type="button" onClick={onClose} aria-label="Close tracks picker">
                <X />
            </Button>
        </Row>
    );
}

export const AffectedTracksPicker = ({
    layer,
    tracks,
    onClose,
    onChange,
}: AffectedTracksPickerProps): ReactElement | null => {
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
                showCloseButton={false}
                aria-modal="true"
                aria-label={`Affected tracks for ${layer.name}`}
                className="w-[320px] sm:max-w-[320px]"
            >
                <AffectedTracksHeader layer={layer} onClose={onClose} />

                <AffectedTracksSummary count={selected.size} />

                <Stack gap={1} className="max-h-[260px] overflow-y-auto pr-1">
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

                <Row data-slot="dialog-footer" justify="between">
                    <Button variant="ghost" size="sm" type="button" onClick={() => onChange([])}>
                        Clear (= all below)
                    </Button>
                    <Button variant="default" size="sm" type="button" onClick={onClose}>
                        Done
                    </Button>
                </Row>
            </DialogContent>
        </Dialog>
    );
};
