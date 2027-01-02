import { type ReactElement } from 'react';

import { type Track } from '../../../models/TrackViewTypes';
import { InspectorBody } from '../../components/Inspector/InspectorBody';

import { MasterVisualizationsSection } from './MasterVisualizationsSection';
import { SendsEditor } from './SendsEditor';
import { SignalFlowSection } from './SignalFlowSection';
import { TakesSection } from './TakesSection';
import { TrackAlternativesSection } from './TrackAlternativesSection';
import { TrackAutomationSection } from './TrackAutomationSection';
import { TrackClipsSection } from './TrackClipsSection';
import { TrackColorSection } from './TrackColorSection';
import { TrackDevicesSection } from './TrackDevicesSection';
import { TrackFreezeSection } from './TrackFreezeSection';
import { TrackHeaderSection } from './TrackHeaderSection';
import { TrackLatencySection } from './TrackLatencySection';
import { TrackLevelSection } from './TrackLevelSection';
import { TrackMidiFxSection } from './TrackMidiFxSection';
import { TrackMidiOutputSection } from './TrackMidiOutputSection';
import { TrackNotesSection } from './TrackNotesSection';
import { TrackRoleSection } from './TrackRoleSection';
import { TrackRoutingSection } from './TrackRoutingSection';
import { TrackVcaSection } from './TrackVcaSection';

type TrackInspectorProps = {
    track: Track;
    allTracks: Track[];
    onSelectClip: (id: string) => void;
    onSelectDevice: (id: string, byKeyboard: boolean) => void;
    signalFlowExpanded: boolean;
    onSignalFlowExpandedChange: (expanded: boolean) => void;
};

export const TrackInspector = ({
    track,
    allTracks,
    onSelectClip,
    onSelectDevice,
    signalFlowExpanded,
    onSignalFlowExpandedChange,
}: TrackInspectorProps): ReactElement => {
    if (track.kind === 'vca') {
        return (
            <InspectorBody>
                <TrackHeaderSection track={track} />
                <TrackLevelSection track={track} />
                <TrackVcaSection track={track} />
                <div>
                    <TrackAutomationSection track={track} />
                    <TrackColorSection track={track} />
                    <TrackNotesSection track={track} />
                </div>
            </InspectorBody>
        );
    }

    if (track.kind === 'bus') {
        return (
            <InspectorBody>
                <TrackHeaderSection track={track} />
                <TrackLevelSection track={track} />
                <TrackDevicesSection track={track} onSelectDevice={onSelectDevice} />
                <SendsEditor track={track} />
                <div>
                    <SignalFlowSection
                        track={track}
                        expanded={signalFlowExpanded}
                        onExpandedChange={onSignalFlowExpandedChange}
                    />
                    <TrackAutomationSection track={track} />
                    <TrackRoutingSection track={track} />
                    <TrackVcaSection track={track} />
                    <TrackFreezeSection track={track} />
                    <TrackLatencySection trackId={track.id} />
                    <TrackColorSection track={track} />
                    <TrackNotesSection track={track} />
                </div>
            </InspectorBody>
        );
    }

    return (
        <InspectorBody>
            <TrackHeaderSection track={track} />
            <TrackLevelSection track={track} />
            <TrackDevicesSection track={track} onSelectDevice={onSelectDevice} />
            <SendsEditor track={track} />
            <div>
                <TrackMidiFxSection key={track.id} track={track} />
                <SignalFlowSection
                    track={track}
                    expanded={signalFlowExpanded}
                    onExpandedChange={onSignalFlowExpandedChange}
                />
                <TrackAutomationSection track={track} />
                <TrackRoutingSection track={track} />
                {track.kind === 'midi' ? <TrackMidiOutputSection track={track} allTracks={allTracks} /> : null}
                <TrackVcaSection track={track} />
                <TrackClipsSection track={track} onSelectClip={onSelectClip} />
                <TakesSection trackId={track.id} />
                <TrackAlternativesSection track={track} />
                <TrackFreezeSection track={track} />
                <TrackLatencySection trackId={track.id} />
                <TrackRoleSection track={track} />
                {track.kind === 'master' ? <MasterVisualizationsSection /> : null}
                <TrackNotesSection track={track} />
            </div>
        </InspectorBody>
    );
};
