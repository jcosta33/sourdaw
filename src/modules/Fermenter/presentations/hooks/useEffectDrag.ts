/**
 * What a drag on an effect's picture sets, always counted from the values held at the press. Distortion: up and
 * down is the drive, its whole range over the plot's height. Compressor: up and down is the threshold, on the
 * picture's scale. Delay: the press picks the time, moved across, or the feedback, moved up and down, near the
 * height the first repeat is drawn to. EQ: the press takes the nearest band, whose frequency moves across and
 * gain up and down. Every one of them also has a knob, which is the keyboard's way.
 */
import { type PointerEvent, type RefObject } from 'react';

import { type FermenterEffectValues } from '../../models/FermenterEffectChain';
import { FERMENTER_EQ_BANDS, type FermenterEqBand } from '../../models/FermenterEqResponse';
import {
    COMPRESSOR_RANGE_DB,
    DELAY_SPAN_MS,
    drawnEffectValues,
    EQ_RANGE_DB,
    eqHandle,
    type PicturedEffect,
} from '../components/effectPicture';
import { fermenterParamDef } from '../components/fermenterParamDefault';
import { effectPlot, handlePlace, type EffectPlot } from '../renderers/drawEffectPicture';
import { filterAxisFrequency, filterAxisShare } from '../renderers/drawFilterCurve';

import { type ReadPatchValue } from './readPatchValue';
import { type PictureDragHandlers, type PictureGesture, usePictureDrag } from './usePictureDrag';

const MAX_DRIVE = 10;
/** A press this near the first repeat takes the time, and this near its height the feedback. */
const GRAB_PIXELS = 20;

type DraggedKey =
    | 'distDrive'
    | 'compThreshold'
    | 'delayTime'
    | 'delayFeedback'
    | FermenterEqBand['frequencyKey']
    | FermenterEqBand['gainKey'];

/** A value for each key the drag moves, under the key's name. */
type DraggedValues = Record<string, number>;

type DragTarget = {
    keys: readonly DraggedKey[];
    /** The keys' values with the pointer this far from the press; `up` counts upwards. */
    valuesAt: (across: number, up: number) => DraggedValues;
};

/** Where the press stands, from the picture's left and top. */
type Press = { x: number; y: number; width: number; plot: EffectPlot };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** A value moved from the held one, which no movement leaves exactly as it was. */
function moved(held: number, by: number, { min, max, perUnit }: { min: number; max: number; perUnit: number }): number {
    return by === 0 ? held : Math.round(clamp(held + by, min, max) * perUnit) / perUnit;
}

const single = (key: DraggedKey, valueAt: (across: number, up: number) => number): DragTarget => ({
    keys: [key],
    valuesAt: (across, up) => ({ [key]: valueAt(across, up) }),
});

const valuesOf = (keys: readonly DraggedKey[], valueOf: (key: DraggedKey) => number): DraggedValues =>
    Object.fromEntries(keys.map((key) => [key, valueOf(key)]));

function eqTarget(values: FermenterEffectValues, { x, y, width, plot }: Press): DragTarget {
    const distance = (band: FermenterEqBand): number => {
        const dot = handlePlace(eqHandle(values, band), width, plot);
        return Math.hypot(dot.x - x, dot.y - y);
    };
    const nearest = FERMENTER_EQ_BANDS.reduce<FermenterEqBand>(
        (best, band) => (distance(band) < distance(best) ? band : best),
        FERMENTER_EQ_BANDS[0]
    );
    const frequency = values[nearest.frequencyKey];
    const gain = values[nearest.gainKey];
    const frequencies = fermenterParamDef(nearest.frequencyKey);
    const gains = fermenterParamDef(nearest.gainKey);
    const height = plot.bottom - plot.top;

    return {
        keys: [nearest.frequencyKey, nearest.gainKey],
        valuesAt: (across, up) => {
            const along = filterAxisFrequency(filterAxisShare(frequency) + across / width);
            const movedFrequency =
                across === 0 ? frequency : Math.round(clamp(along, frequencies.min, frequencies.max));
            const movedGain = moved(gain, (up / height) * 2 * EQ_RANGE_DB, {
                min: gains.min,
                max: gains.max,
                perUnit: 2,
            });
            return { [nearest.frequencyKey]: movedFrequency, [nearest.gainKey]: movedGain };
        },
    };
}

function delayTarget(values: FermenterEffectValues, { x, y, width, plot }: Press): DragTarget {
    const height = plot.bottom - plot.top;
    const across = Math.abs(x - (values.delayTime / DELAY_SPAN_MS) * width);
    const down = Math.abs(y - (plot.bottom - drawnEffectValues('delay', values).delayMix * height));
    const takesTime = across <= GRAB_PIXELS || (down > GRAB_PIXELS && across < down);

    if (takesTime) {
        return single('delayTime', (moveAcross) =>
            moved(values.delayTime, (moveAcross / width) * DELAY_SPAN_MS, { min: 10, max: DELAY_SPAN_MS, perUnit: 1 })
        );
    }
    return single('delayFeedback', (_across, up) =>
        moved(values.delayFeedback, up / height, { min: 0, max: 0.95, perUnit: 100 })
    );
}

function dragTarget(effect: PicturedEffect, values: FermenterEffectValues, press: Press): DragTarget | null {
    const height = press.plot.bottom - press.plot.top;

    switch (effect) {
        case 'distortion':
            return single('distDrive', (_across, up) =>
                moved(values.distDrive, (up / height) * MAX_DRIVE, { min: 0, max: MAX_DRIVE, perUnit: 10 })
            );
        case 'compressor':
            return single('compThreshold', (_across, up) =>
                moved(values.compThreshold, (up / height) * COMPRESSOR_RANGE_DB, {
                    min: -COMPRESSOR_RANGE_DB,
                    max: 0,
                    perUnit: 1,
                })
            );
        case 'delay':
            return delayTarget(values, press);
        case 'eq':
            return eqTarget(values, press);
        case 'voice':
        case 'chorus':
        case 'phaser':
            return null;
    }
    return null;
}

type EffectDragOptions = {
    effect: PicturedEffect;
    values: FermenterEffectValues;
    onParam: (key: string, value: number) => void;
    readPatchValue: ReadPatchValue;
    /** The labels across the top of the picture, which the plot starts below. */
    headerRef: RefObject<HTMLElement | null>;
};

export function useEffectDrag({
    effect,
    values,
    onParam,
    readPatchValue,
    headerRef,
}: EffectDragOptions): PictureDragHandlers {
    const begin = (
        event: PointerEvent,
        bounds: DOMRect
    ): PictureGesture<DraggedValues, EffectDragOptions['onParam']> | null => {
        const header = headerRef.current;
        const headerFoot = header ? header.offsetTop + header.offsetHeight : 0;
        const target = dragTarget(effect, values, {
            x: event.clientX - bounds.left,
            y: event.clientY - bounds.top,
            width: bounds.width,
            plot: effectPlot(bounds.height, headerFoot),
        });
        if (!target) {
            return null;
        }

        return {
            held: valuesOf(target.keys, (key) => values[key]),
            valuesAt: target.valuesAt,
            read: () => valuesOf(target.keys, readPatchValue),
            send: (next, sent, write) => {
                for (const key of target.keys) {
                    const value = next[key];
                    if (value !== undefined && value !== sent[key]) {
                        write(key, value);
                    }
                }
            },
        };
    };

    return usePictureDrag(begin, onParam);
}
