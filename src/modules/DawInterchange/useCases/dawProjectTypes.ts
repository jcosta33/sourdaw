export type DawProjectAudioAsset = {
    path: string;
    bytes: Uint8Array;
};

export type DawProjectParsedTrack = {
    id: string;
    name: string;
    kind: 'audio' | 'midi' | 'bus' | 'master' | 'folder';
    color: string;
    parentId: string | null;
    volume: number;
    pan: number;
    mute: boolean;
    solo: boolean;
    clips: DawProjectParsedClip[];
    deviceTypes: string[];
    deviceSources?: DawProjectDeviceSource[];
};

export type DawProjectDeviceSource = {
    name: string;
    sourceType: string;
    sourceId?: string;
    sourceOrder: number;
    hasSettings: boolean;
};

export type DawProjectImportWarning = {
    kind:
        | 'unsupported-element'
        | 'unsupported-device'
        | 'unsupported-device-settings'
        | 'unsupported-automation'
        | 'unsupported-track-type'
        | 'unsupported-clip'
        | 'invalid-note'
        | 'missing-audio';
    name: string;
    sourceType: string;
    sourceId?: string;
    context: string;
    handling: 'dropped' | 'substituted' | 'partial';
    details?: string[];
    sourceOrder: number;
};

export type DawProjectParsedMidiNote = {
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
};

export type DawProjectParsedClip = {
    id: string;
    name: string;
    startBeat: number;
    endBeat: number;
    type: 'audio' | 'midi';
    muted?: boolean;
    audioAssetPath?: string;
    audioAssetMode?: 'embed' | 'reference';
    notes?: DawProjectParsedMidiNote[];
    sourceId?: string;
    sourceOrder?: number;
    /** Where the clip starts reading its media (`Clip@playStart`), in beats.
     * Absent means the file carries no content offset. */
    playStartBeat?: number;
};

export type DawProjectTempoChange = {
    beat: number;
    tempo: number;
    /** Segment shape into the next point (`RealPoint@interpolation`). The
     * DAWproject default `hold` maps to an instant step. */
    curve: 'instant' | 'linear';
};

export type DawProjectTimeSignatureChange = {
    beat: number;
    numerator: number;
    denominator: number;
};

export type DawProjectMarker = {
    beat: number;
    name: string;
};

export type DawProjectMeta = {
    title: string;
    artist: string;
    comment: string;
};

export type DawProjectParseResult = {
    meta: DawProjectMeta;
    initialTempo: number;
    initialTimeSignature: { numerator: number; denominator: number };
    tempoChanges: DawProjectTempoChange[];
    timeSignatureChanges: DawProjectTimeSignatureChange[];
    tracks: DawProjectParsedTrack[];
    markers: DawProjectMarker[];
    audioAssets: Map<string, Uint8Array>;
    warnings?: DawProjectImportWarning[];
};
