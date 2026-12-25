/**
 * What a drag on an effect's picture sets. Distortion: up and down is the drive, counted from the press.
 * Compressor: the threshold follows the pointer's height. Delay: the press picks the time or the feedback.
 * Every one of them also has a knob, which is the keyboard's way.
 */
import { type RefObject } from 'react';

import { type FermenterEffectValues } from '../../models/FermenterEffectChain';
import { COMPRESSOR_RANGE_DB, DELAY_SPAN_MS, type PicturedEffect } from '../components/effectPicture';
import { effectPlot, type EffectPlot } from '../renderers/drawEffectPicture';

import { usePictureDrag, type PictureDragHandlers, type PicturePointer, type PicturePress } from './usePictureDrag';

const DRIVE_PER_PIXEL = 0.5;
/** A press this near the first repeat takes the time, and this near its height the feedback. */
const GRAB_PIXELS = 20;

type DragTarget = {
    key: 'distDrive' | 'compThreshold' | 'delayTime' | 'delayFeedback';
    valueAt: (pointer: PicturePointer) => number;
};

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** A pointer's height as a share of the plot, counted up from its foot. */
function heightShare(pointer: PicturePointer, press: PicturePress, plot: EffectPlot): number {
    return (press.top + plot.bottom - pointer.clientY) / (plot.bottom - plot.top);
}

function delayTarget(values: FermenterEffectValues, press: PicturePress, plot: EffectPlot): DragTarget {
    const echoX = press.left + (values.delayTime / DELAY_SPAN_MS) * press.width;
    const echoY = press.top + plot.bottom - values.delayMix * (plot.bottom - plot.top);
    const across = Math.abs(press.clientX - echoX);
    const down = Math.abs(press.clientY - echoY);
    const takesTime = across <= GRAB_PIXELS || (down > GRAB_PIXELS && across < down);

    if (takesTime) {
        return {
            key: 'delayTime',
            valueAt: ({ clientX }) =>
                Math.round(clamp(((clientX - press.left) / press.width) * DELAY_SPAN_MS, 10, DELAY_SPAN_MS)),
        };
    }
    return {
        key: 'delayFeedback',
        valueAt: (pointer) => Math.round(clamp(heightShare(pointer, press, plot), 0, 0.95) * 100) / 100,
    };
}

function dragTarget(
    effect: PicturedEffect,
    values: FermenterEffectValues,
    press: PicturePress,
    plot: EffectPlot
): DragTarget | null {
    switch (effect) {
        case 'distortion':
            return {
                key: 'distDrive',
                valueAt: ({ clientY }) => {
                    const drive = values.distDrive + (press.clientY - clientY) * DRIVE_PER_PIXEL;
                    return Math.round(clamp(drive, 0, 10) * 10) / 10;
                },
            };
        case 'compressor':
            return {
                key: 'compThreshold',
                valueAt: (pointer) => {
                    const share = heightShare(pointer, press, plot);
                    return Math.round(clamp((share - 1) * COMPRESSOR_RANGE_DB, -COMPRESSOR_RANGE_DB, 0));
                },
            };
        case 'delay':
            return delayTarget(values, press, plot);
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
    /** The labels across the top of the picture, which the plot starts below. */
    headerRef: RefObject<HTMLElement | null>;
};

export function useEffectDrag({ effect, values, onParam, headerRef }: EffectDragOptions): PictureDragHandlers {
    return usePictureDrag((press) => {
        const header = headerRef.current;
        const headerFoot = header ? header.offsetTop + header.offsetHeight : 0;
        const target = dragTarget(effect, values, press, effectPlot(press.height, headerFoot));
        if (!target) {
            return null;
        }
        const held = values[target.key];
        let sent = held;

        function send(key: DragTarget['key'], next: number): void {
            if (next !== sent) {
                onParam(key, next);
                sent = next;
            }
        }

        return {
            moveTo: (pointer) => send(target.key, target.valueAt(pointer)),
            cancel: () => send(target.key, held),
        };
    });
}
