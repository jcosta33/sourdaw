import { type Clip, type ClipGainEnvelope } from '#/modules/Arrangement/stores';

import { type WaveformTimeline } from '../../helpers/waveformTimeline';
import { type WaveformWarpState } from '../../views/ClipView/waveform/waveformModel';
import { toDevicePixel } from '../pianoRoll/gridRenderer';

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

/** How song beats lie across the canvas. */
export type WaveformAxis = {
    leftBeat: number;
    beatWidth: number;
    devicePixelRatio: number;
};

export type WaveformFrame = WaveformAxis & {
    width: number;
    height: number;
};

export function readDevicePixelRatio(): number {
    return window.devicePixelRatio || 1;
}

/** The left edge in pixels of beat space, on a whole device pixel so lines and ruler ticks share one. */
export function leftOffset({ leftBeat, beatWidth, devicePixelRatio }: WaveformAxis): number {
    return toDevicePixel(leftBeat * beatWidth, devicePixelRatio);
}

const BEAT_LAYER_OFFSET_PROPERTY = '--beat-layer-offset';

/** In CSS on a shifted layer's children: how far into beat space the view's left edge stands. */
export const BEAT_LAYER_OFFSET = `var(${BEAT_LAYER_OFFSET_PROPERTY})`;

/** Moves a layer whose children stand in beat space so it lies over the canvas drawn on this axis. */
export function shiftBeatLayer(layer: HTMLElement, axis: WaveformAxis): void {
    const offset = leftOffset(axis);
    layer.style.transform = `translateX(${-offset}px)`;
    layer.style.setProperty(BEAT_LAYER_OFFSET_PROPERTY, `${offset}px`);
}

export function xAtBeat(axis: WaveformAxis, beat: number): number {
    return beat * axis.beatWidth - leftOffset(axis);
}

export function beatAtX(axis: WaveformAxis, x: number): number {
    return (x + leftOffset(axis)) / axis.beatWidth;
}

/** Where a line for a beat starts: the beat's own device pixel, then the offset, as a ruler tick is placed. */
export function lineXAtBeat(axis: WaveformAxis, beat: number): number {
    return toDevicePixel(beat * axis.beatWidth, axis.devicePixelRatio) - leftOffset(axis);
}
