import { type ReactElement } from 'react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { Row } from '#/components/layout';
import { toggleChordTrackFollow } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import {
    canTrackReceiveMidi,
    resolveMidiOutputDestinationTrack,
    wouldCreateMidiOutputCycle,
} from '#/utils/midiOutputRouting';

import { type Track } from '../../../models/TrackViewTypes';
import { SurfaceCard } from '../../components/Inspector/SurfaceCard';

import { InspectorFoldRow } from './InspectorFoldRow';

type TrackMidiOutputSectionProps = {
    track: Track;
    allTracks: Track[];
};

/** Canonical frozen-for-writes: explicit frozen flag or any non-unfrozen freeze state. */
function isFrozenForMidiRouting(track: Track): boolean {
    return track.frozen || track.freezeState.status !== 'unfrozen';
}

function describeDestination(selectedId: string, isRoutingUnavailable: boolean, tracks: readonly Track[]): string {
    if (!selectedId) {
        return 'None';
    }
    const destination = tracks.find((candidate) => candidate.id === selectedId);
    if (isRoutingUnavailable || !destination) {
        return 'Unavailable';
    }
    return destination.name;
}

function renderRoutingNotice(selectedId: string, isRoutingUnavailable: boolean): ReactElement | null {
    if (!selectedId) {
        return null;
    }
    if (isRoutingUnavailable) {
        return (
            <p className="mt-2 text-[9px] text-state-warning leading-tight">
                MIDI routing unavailable: the selected destination track is missing, disabled, frozen, or invalid.
            </p>
        );
    }
    return (
        <p className="mt-2 text-[9px] text-muted-foreground leading-tight">
            MIDI events from this track are routed to the destination track's instruments.
        </p>
    );
}

export const TrackMidiOutputSection = ({ track, allTracks }: TrackMidiOutputSectionProps): ReactElement => {
    const selectedId = track.midiOutputTrackId ?? '';
    const availableCandidates = allTracks.filter(
        (candidate) =>
            canTrackReceiveMidi(candidate) &&
            !candidate.disabled &&
            !isFrozenForMidiRouting(candidate) &&
            candidate.id !== track.id &&
            !wouldCreateMidiOutputCycle({
                sourceTrackId: track.id,
                destinationTrackId: candidate.id,
                tracks: allTracks,
            })
    );
    const hasMatchingOption = selectedId !== '' && availableCandidates.some((candidate) => candidate.id === selectedId);
    const selectedTarget = selectedId ? allTracks.find((candidate) => candidate.id === selectedId) : undefined;
    const resolvedDestination = selectedId ? resolveMidiOutputDestinationTrack(allTracks, track) : null;
    const isRoutingUnavailable =
        Boolean(selectedId) &&
        (!hasMatchingOption ||
            !resolvedDestination ||
            Boolean(resolvedDestination.disabled) ||
            isFrozenForMidiRouting(resolvedDestination));
    const unavailableLabel = selectedTarget ? `Unavailable (${selectedTarget.name})` : 'Unavailable (missing track)';

    return (
        <InspectorFoldRow name="MIDI Output" value={describeDestination(selectedId, isRoutingUnavailable, allTracks)}>
            <DawHeaderBand compact placement="inPanel" title="MIDI Output" />
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
                <SurfaceCard>
                    <DawCompactSelect
                        className="w-full"
                        value={selectedId}
                        onChange={(event) => {
                            const val = event.target.value;
                            if (val) {
                                void executeUserAppAction({
                                    type: 'setMidiOutput',
                                    payload: { trackId: track.id, destinationTrackId: val },
                                });
                            } else {
                                void executeUserAppAction({
                                    type: 'clearMidiOutput',
                                    payload: { trackId: track.id },
                                });
                            }
                        }}
                        aria-label="MIDI output destination"
                    >
                        <option value="">No MIDI routing</option>
                        {selectedId && !hasMatchingOption ? (
                            <option value={selectedId} disabled>
                                {unavailableLabel}
                            </option>
                        ) : null}
                        {availableCandidates.map((candidate) => (
                            <option key={candidate.id} value={candidate.id}>
                                {candidate.name}
                            </option>
                        ))}
                    </DawCompactSelect>
                    {renderRoutingNotice(selectedId, isRoutingUnavailable)}
                </SurfaceCard>

                <SurfaceCard>
                    <Row as="label" gap={2} className="cursor-pointer">
                        <DawCompactCheckbox
                            checked={track.followChordTrack}
                            onChange={() => toggleChordTrackFollow(track.id)}
                            aria-label="Follow chord track"
                        />
                        <span className="text-[10px] text-foreground/80">Follow Chord Track</span>
                    </Row>
                    <p className="mt-1.5 text-[9px] text-muted-foreground leading-tight">
                        Transpose MIDI notes in real-time based on the chord track. Notes are mapped relative to the
                        chord at each clip's start position.
                    </p>
                </SurfaceCard>
            </div>
        </InspectorFoldRow>
    );
};
