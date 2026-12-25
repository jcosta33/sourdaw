/**
 * Dragging a handle of the chosen envelope: across moves the stage's time exactly as turning its knob does,
 * and up or down on the handle between decay and sustain sets the sustain.
 */
import { type PointerEvent } from 'react';

import { knobFraction } from '#/components/daw/knobArc';

import { ENVELOPE_TIME_RANGES, type EnvelopeSettings, type EnvelopeStage } from '../../models/FermenterEnvelopeShape';
import {
    ENVELOPE_STAGE_SHARE,
    envelopeGeometry,
    envelopeHandleAt,
    type EnvelopeHandle,
    type EnvelopePlot,
    envelopePlot,
} from '../renderers/drawEnvelopes';

import { type PictureDragHandlers, type PictureGesture, usePictureDrag } from './usePictureDrag';

const STAGES: readonly EnvelopeStage[] = ['attack', 'decay', 'sustain', 'release'];

type EnvelopeDragOptions = {
    /** Which envelope is chosen: the one `settings`, `onChange` and `readStage` are of. */
    envelope: string;
    settings: EnvelopeSettings;
    onChange: (stage: EnvelopeStage, value: number) => void;
    /** A stage of the same envelope as the store holds it. */
    readStage: (stage: EnvelopeStage) => number;
};

type EnvelopeWriter = Pick<EnvelopeDragOptions, 'envelope' | 'onChange'>;

const clampShare = (value: number): number => Math.min(1, Math.max(0, value));

/** The time after the handle has moved `turn` of the knob's whole sweep, to the millisecond. */
function movedTime(held: number, range: { min: number; max: number }, turn: number): number {
    const position = clampShare(knobFraction(held, { ...range, scale: 'log' }) + turn);
    const time = range.min * (range.max / range.min) ** position;
    return Math.round(time * 1000) / 1000;
}

/** An axis the pointer has not moved along keeps the held value exactly. */
function draggedSettings(
    handle: EnvelopeHandle,
    held: EnvelopeSettings,
    plot: EnvelopePlot,
    { across, up }: { across: number; up: number }
): EnvelopeSettings {
    let time = held[handle];
    if (across !== 0) {
        const turn = across / (ENVELOPE_STAGE_SHARE * plot.width);
        time = movedTime(held[handle], ENVELOPE_TIME_RANGES[handle], turn);
    }

    let { sustain } = held;
    if (handle === 'decay' && up !== 0) {
        const level = clampShare(held.sustain + up / (plot.bottom - plot.top));
        sustain = Math.round(level * 100) / 100;
    }

    return { ...held, [handle]: time, sustain };
}

export function useEnvelopeDrag({ envelope, settings, onChange, readStage }: EnvelopeDragOptions): PictureDragHandlers {
    const begin = (event: PointerEvent, bounds: DOMRect): PictureGesture<EnvelopeSettings, EnvelopeWriter> | null => {
        const plot = envelopePlot(bounds.width, bounds.height);
        const geometry = envelopeGeometry(settings, plot);
        const handle = envelopeHandleAt(geometry, plot, event.clientX - bounds.left, event.clientY - bounds.top);
        if (!handle) {
            return null;
        }

        return {
            held: settings,
            valuesAt: (across, up) => draggedSettings(handle, settings, plot, { across, up }),
            read: () => ({
                attack: readStage('attack'),
                decay: readStage('decay'),
                sustain: readStage('sustain'),
                release: readStage('release'),
            }),
            send: (next, sent, latest) => {
                // The latest writer is of the envelope chosen now; the drag stays with the pressed one.
                const write = latest.envelope === envelope ? latest.onChange : onChange;
                for (const stage of STAGES) {
                    if (next[stage] !== sent[stage]) {
                        write(stage, next[stage]);
                    }
                }
            },
        };
    };

    return usePictureDrag(begin, { envelope, onChange });
}
