import { type ReactElement } from 'react';

import { ChevronDown } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import {
    commitTrackOutput,
    listTrackOutputDestinations,
    TRACK_OUTPUT_ROUTING_LABELS,
} from '#/modules/Arrangement/useCases';

import { type Track } from '../../../models/TrackViewTypes';
import { MixerMicroReadout } from '../../components/Mixer/MixerMicroReadout';
import { MixerSection } from '../../components/Mixer/MixerSection';
import { useTracks } from '../../hooks/useTracks';

import { BusInputRoute } from './BusInputRoute';

type IOSectionProps = {
    track: Track;
};

function resolveOutputLabel(outputId: string, tracks: readonly Track[]): string {
    if (outputId === 'master') {
        return TRACK_OUTPUT_ROUTING_LABELS.master;
    }
    if (outputId === 'hw_out') {
        return 'Hardware output';
    }
    return tracks.find((candidate) => candidate.id === outputId)?.name ?? outputId;
}

/** The output list opens in a portal, so the column it stands in cannot cut it off. */
function OutputRoute({ track, tracks }: { track: Track; tracks: readonly Track[] }): ReactElement {
    const destinations = listTrackOutputDestinations(track.id, tracks);
    const outputTargets: { id: string; label: string }[] = [
        { id: 'master', label: TRACK_OUTPUT_ROUTING_LABELS.master },
        ...destinations.map((bus) => ({ id: bus.id, label: bus.name })),
    ];

    const route = (outputId: string): void => {
        void commitTrackOutput({ trackId: track.id, outputId, expectedOutputId: track.outputId });
    };

    return (
        <DropdownMenu modal={false}>
            <MixerMicroReadout
                label={TRACK_OUTPUT_ROUTING_LABELS.output}
                endSlot={
                    <DropdownMenuTrigger asChild>
                        <Button
                            variant="ghost"
                            size="xs"
                            className="flex h-5 max-w-16 items-center gap-0.5 truncate px-1 text-[10px]"
                            onClick={(event) => event.stopPropagation()}
                        >
                            <span className="truncate">{resolveOutputLabel(track.outputId, tracks)}</span>
                            <ChevronDown className="size-2 shrink-0 text-muted-foreground" aria-hidden="true" />
                        </Button>
                    </DropdownMenuTrigger>
                }
            />
            {/* The list's own name, in place of the trigger's label that the primitive would give it.
                A portal still bubbles to the strip, which must not act on what happens in the list. */}
            <DropdownMenuContent
                aria-label={TRACK_OUTPUT_ROUTING_LABELS.menu}
                aria-labelledby={undefined}
                align="end"
                onClick={(event) => event.stopPropagation()}
                onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                }}
            >
                <DropdownMenuRadioGroup value={track.outputId}>
                    {outputTargets.map((target) => (
                        <DropdownMenuRadioItem key={target.id} value={target.id} onSelect={() => route(target.id)}>
                            {target.label}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

export const IOSection = ({ track }: IOSectionProps): ReactElement => {
    const { tracks } = useTracks();
    const inputLabel = track.kind === 'midi' ? 'MIDI In' : 'Default';

    return (
        <MixerSection label={TRACK_OUTPUT_ROUTING_LABELS.section}>
            {track.kind === 'bus' ? (
                <BusInputRoute busId={track.id} busName={track.name} tracks={tracks} />
            ) : (
                <MixerMicroReadout label="In" value={inputLabel} />
            )}
            <OutputRoute track={track} tracks={tracks} />
        </MixerSection>
    );
};
