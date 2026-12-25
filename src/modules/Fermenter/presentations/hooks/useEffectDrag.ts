/**
 * What a drag on an effect's picture sets, always counted from the value held at the press. Distortion: up and
 * down is the drive, its whole range over the plot's height. Compressor: up and down is the threshold, on the
 * picture's scale. Delay: the press picks the time, moved across, or the feedback, moved up and down, near the
 * height the first repeat is drawn to. Every one of them also has a knob, which is the keyboard's way.
 */
import { type PointerEvent, type RefObject } from 'react';

import { type FermenterEffectValues } from '../../models/FermenterEffectChain';
import {
    COMPRESSOR_RANGE_DB,
    DELAY_SPAN_MS,
    drawnEffectValues,
    type PicturedEffect,
} from '../components/effectPicture';
import { effectPlot, type EffectPlot } from '../renderers/drawEffectPicture';

import { type ReadPatchValue } from './readPatchValue';
import { type PictureDragHandlers, type PictureGesture, usePictureDrag } from './usePictureDrag';

const MAX_DRIVE = 10;
/** A press this near the first repeat takes the time, and this near its height the feedback. */
const GRAB_PIXELS = 20;

type DraggedKey = 'distDrive' | 'compThreshold' | 'delayTime' | 'delayFeedback';

type DragTarget = {
    key: DraggedKey;
    /** The value with the pointer this far from the press; `up` counts upwards. */
    valueAt: (across: number, up: number) => number;
};

/** Where the press stands, from the picture's left and top. */
type Press = { x: number; y: number; width: number; plot: EffectPlot };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** A value moved from the held one, which no movement leaves exactly as it was. */
function moved(held: number, by: number, { min, max, perUnit }: { min: number; max: number; perUnit: number }): number {
    return by === 0 ? held : Math.round(clamp(held + by, min, max) * perUnit) / perUnit;
}

function delayTarget(values: FermenterEffectValues, { x, y, width, plot }: Press): DragTarget {
    const height = plot.bottom - plot.top;
    const across = Math.abs(x - (values.delayTime / DELAY_SPAN_MS) * width);
    const down = Math.abs(y - (plot.bottom - drawnEffectValues('delay', values).delayMix * height));
    const takesTime = across <= GRAB_PIXELS || (down > GRAB_PIXELS && across < down);

    if (takesTime) {
        return {
            key: 'delayTime',
            valueAt: (moveAcross) =>
                moved(values.delayTime, (moveAcross / width) * DELAY_SPAN_MS, {
                    min: 10,
                    max: DELAY_SPAN_MS,
                    perUnit: 1,
                }),
        };
    }
    return {
        key: 'delayFeedback',
        valueAt: (_across, up) => moved(values.delayFeedback, up / height, { min: 0, max: 0.95, perUnit: 100 }),
    };
}

function dragTarget(effect: PicturedEffect, values: FermenterEffectValues, press: Press): DragTarget | null {
    const height = press.plot.bottom - press.plot.top;

    switch (effect) {
        case 'distortion':
            return {
                key: 'distDrive',
                valueAt: (_across, up) =>
                    moved(values.distDrive, (up / height) * MAX_DRIVE, { min: 0, max: MAX_DRIVE, perUnit: 10 }),
            };
        case 'compressor':
            return {
                key: 'compThreshold',
                valueAt: (_across, up) =>
                    moved(values.compThreshold, (up / height) * COMPRESSOR_RANGE_DB, {
                        min: -COMPRESSOR_RANGE_DB,
                        max: 0,
                        perUnit: 1,
                    }),
            };
        case 'delay':
            return delayTarget(values, press);
        case 'voice':
        case 'chorus':
        case 'phaser':
            return null;
    }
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
    ): PictureGesture<{ value: number }, EffectDragOptions['onParam']> | null => {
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
            held: { value: values[target.key] },
            valuesAt: (across, up) => ({ value: target.valueAt(across, up) }),
            read: () => ({ value: readPatchValue(target.key) }),
            send: (next, sent, write) => {
                if (next.value !== sent.value) {
                    write(target.key, next.value);
                }
            },
        };
    };

    return usePictureDrag(begin, onParam);
}
