import { type Clip, type ClipGainEnvelope } from '#/modules/Arrangement/stores';

import { type WaveformTimeline } from '../../helpers/waveformTimeline';
import { type WaveformWarpState } from '../../views/ClipView/waveform/waveformModel';

export type WaveformSourceAudio = {
    bufferId: string;
    lengthSamples: number;
    sampleRate: number;
    /** Source samples in one beat at the clip's nominal rate. */
    samplesPerBeat: number;
};

export type WaveformScene = {
    timeline: WaveformTimeline;
    clip: Clip | null;
    audio: WaveformSourceAudio | null;
    envelope: ClipGainEnvelope | undefined;
    warpState: WaveformWarpState;
    color: string;
    formatPosition: (beat: number) => string;
};

export type WaveformFrame = {
    width: number;
    height: number;
    leftBeat: number;
    beatWidth: number;
};

export function xAtBeat(frame: WaveformFrame, beat: number): number {
    return (beat - frame.leftBeat) * frame.beatWidth;
}

export function beatAtX(frame: WaveformFrame, x: number): number {
    return frame.leftBeat + x / frame.beatWidth;
}
