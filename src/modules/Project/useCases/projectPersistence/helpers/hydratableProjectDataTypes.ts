import {
    type ProjectArrangementSnapshot,
    type ProjectAutomation,
    type ProjectMidi,
    type ProjectTrack,
    type ProjectTrackAlternative,
} from '../../../models/ProjectData';

export type HydratableProjectTrack = Pick<ProjectTrack, 'id' | 'name' | 'kind' | 'clips'> &
    Partial<Omit<ProjectTrack, 'id' | 'name' | 'kind' | 'clips' | 'alternatives'>> & {
        alternatives?: ProjectTrackAlternative[];
    };

export type HydratableArrangementSnapshot = Pick<ProjectArrangementSnapshot, 'id' | 'name'> & {
    tracks?: {
        tracks: HydratableProjectTrack[];
        selectedTrackId: string | null;
    };
    automation?: ProjectAutomation;
    midi?: ProjectMidi;
    tempoMap?: ProjectArrangementSnapshot['tempoMap'];
    timeSignatureMap?: ProjectArrangementSnapshot['timeSignatureMap'];
    markers?: ProjectArrangementSnapshot['markers'];
    takeLanes?: ProjectArrangementSnapshot['takeLanes'];
};
