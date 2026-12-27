import type { WarpStateLike } from '#/utils/audioWarpMap';

export type TimelineRenderModel = {
    dataDirty: boolean;
    tracks: TrackRenderModel[];
    selectedTrackId: string | null;
    selectedClipId: string | null;
    selectedClipIds: string[];
    playheadPosition: number;
    viewportStartBeat: number;
    viewportEndBeat: number;
    beatsPerPixel: number;
    pixelsPerBeat: number;
    trackHeight: number;
    scrollY: number;
    tempo: number;
    /** Paired mapping captured from this model's immutable tempo snapshot. Absent is the legacy flat mode. */
    sourceTimeline?: {
        secondsAtBeat: (beat: number) => number;
        beatAtSeconds: (seconds: number) => number;
    };
    timeSignatureNumerator: number;
    timeSignatureDenominator: number;
};

export type TrackRenderModel = {
    id: string;
    name: string;
    index: number;
    kind: 'audio' | 'midi' | 'bus' | 'master' | 'folder' | 'vca';
    color: string;
    /** Drawn as silent: muted itself, or silenced by another track's solo. */
    muted: boolean;
    soloed: boolean;
    height: number;
    clips: ClipRenderModel[];
    /** `clips` in the order they are drawn, set only while a drag preview changes that order. */
    drawnClips?: ClipRenderModel[];
    /** H3: Visible alternative lanes */
    variationLanes?: {
        id: string;
        name: string;
        clips: ClipRenderModel[];
    }[];
    automationLanes?: readonly AutomationSubLaneRenderModel[];
    automationMode: 'read' | 'write' | 'touch' | 'latch' | 'off';
};

export type AutomationSubLaneRenderModel = {
    id: string;
    trackId: string;
    parameterId: string;
    parameterName: string;
    minValue: number;
    maxValue: number;
    color?: string;
    linkedLaneId?: string;
    valueAtBeat: (beat: number) => number | null;
};

export type MiniNoteRenderModel = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
};

export type ClipRenderModel = {
    id: string;
    startBeat: number;
    endBeat: number;
    name: string;
    color: string;
    type: 'audio' | 'midi';
    muted: boolean;
    midiNotes: MiniNoteRenderModel[];
    /** The notes play a drum instrument, so a closed clip draws them by velocity rather than pitch. */
    drumNotes?: boolean;
    audioBufferId?: string;
    /** Beats into the audio buffer at which playback starts. Needed by the
     *  waveform renderer so that trimmed or split clips show the correct
     *  portion of the underlying sample instead of the whole buffer. */
    audioOffsetBeats?: number;
    audioOffsetSeconds?: number;
    audioLoopStartSeconds?: number;
    audioLoopPassEntrySeconds?: number;
    audioLoopPassOriginBeat?: number;
    loopOriginBeat?: number;
    /** Derived audible fragments for this rectangle. An empty list means silence. */
    audioProgramme?: readonly AudioWaveformProgrammePart[];
    /** Tempo governing this clip's source offset, which may differ from the project base tempo. */
    clipStartTempo?: number;
    /** Source seconds consumed per destination second while stretch is enabled. */
    stretchRatio?: number;
    stretchMode?: 'off' | 'repitch' | 'timestretch';
    warp?: WarpStateLike;
    loopEnabled?: boolean;
    loopLength?: number;
    midiOffsetBeats?: number;
    fadeInBeats: number;
    fadeOutBeats: number;
    fadeInStartGain?: number;
    fadeInEndGain?: number;
    fadeOutStartGain?: number;
    fadeOutEndGain?: number;
    generating?: boolean;
    isGhost?: boolean;
    isLinkedInstance?: boolean;
    isInlineEditing?: boolean;
};

export type AudioWaveformProgrammePart = Pick<
    ClipRenderModel,
    | 'startBeat'
    | 'endBeat'
    | 'audioOffsetBeats'
    | 'audioOffsetSeconds'
    | 'audioLoopStartSeconds'
    | 'audioLoopPassEntrySeconds'
    | 'audioLoopPassOriginBeat'
    | 'loopOriginBeat'
    | 'clipStartTempo'
    | 'stretchRatio'
    | 'stretchMode'
    | 'warp'
    | 'loopEnabled'
    | 'loopLength'
>;
