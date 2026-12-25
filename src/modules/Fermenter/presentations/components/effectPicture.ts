/**
 * What each effect's picture shows for the values as they are set: its shapes, its words and its axis. Reverb,
 * EQ and Output have no picture here.
 */
import {
    fermenterEffectState,
    type FermenterEffect,
    type FermenterEffectValues,
} from '../../models/FermenterEffectChain';
import {
    chorusDelayMs,
    compressorLevelDb,
    compressorMakeupDb,
    delayPulses,
    distortionOutput,
    phaserLevelDb,
    voiceDriveOutput,
} from '../../models/FermenterEffectResponse';
import { type EffectPictureShapes, type PicturePoint } from '../renderers/drawEffectPicture';
import { filterAxisFrequency, filterAxisShare } from '../renderers/drawFilterCurve';

import { formatCompression, formatDuration, formatPercent, formatRate, formatTenth } from './knobValueText';

export type PicturedEffect = 'voice' | 'distortion' | 'compressor' | 'delay' | 'chorus' | 'phaser';

export type AxisLabel = { text: string; share: number };

export type EffectPicture = {
    shapes: EffectPictureShapes;
    /** The canvas's accessible name. */
    name: string;
    /** The words at the top right of the picture. */
    summary: string;
    labels: readonly AxisLabel[];
};

export function isPicturedEffect(effect: FermenterEffect): effect is PicturedEffect {
    return effect !== 'reverb' && effect !== 'eq' && effect !== 'output';
}

/** A transfer curve's picture runs from -1 to 1 across and from -1.5 to 1.5 up. */
const CURVE_HEIGHT = 1.5;
/** The compressor's picture spans this many dB below full scale, both ways. */
export const COMPRESSOR_RANGE_DB = 60;
/** The delay's and the chorus's pictures span this long. */
export const DELAY_SPAN_MS = 2000;
const CHORUS_SPAN_SECONDS = 2;
const CHORUS_TOP_MS = 16;
const PHASER_TOP_DB = 6;
const PHASER_FOOT_DB = -36;

const span = (count: number): number[] => Array.from({ length: count + 1 }, (_, at) => at / count);

const curvePoint = (input: number, output: number): PicturePoint => ({
    x: (input + 1) / 2,
    y: (output + CURVE_HEIGHT) / (2 * CURVE_HEIGHT),
});

function curveShapes(law: (input: number) => number): EffectPictureShapes {
    return {
        grid: { across: [0.5], up: [0.5] },
        reference: [curvePoint(-1, -1), curvePoint(1, 1)],
        lines: [{ points: span(96).map((share) => curvePoint(share * 2 - 1, law(share * 2 - 1))), quiet: false }],
        pulses: [],
        dot: null,
    };
}

const CURVE_LABELS: readonly AxisLabel[] = [{ text: 'Input', share: 0.5 }];

function voicePicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('voice', values).on;
    const drive = `drive ${formatTenth(values.voiceDrive)}`;

    return {
        shapes: curveShapes((input) => voiceDriveOutput(input, values)),
        name: `Voice drive curve, ${on ? drive : 'off'}`,
        summary: on ? drive : 'Off',
        labels: CURVE_LABELS,
    };
}

function distortionPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('distortion', values).on;
    const settings = `drive ${formatTenth(values.distDrive)}, mix ${formatPercent(values.distMix)}`;

    return {
        shapes: curveShapes((input) => distortionOutput(input, values)),
        name: `Distortion curve, ${on ? settings : 'off'}`,
        summary: on ? settings : 'Off',
        labels: CURVE_LABELS,
    };
}

const compressorShare = (db: number): number => (db + COMPRESSOR_RANGE_DB) / COMPRESSOR_RANGE_DB;

function compressorPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('compressor', values).on;
    const point = (db: number): PicturePoint => ({
        x: compressorShare(db),
        y: compressorShare(compressorLevelDb(db, values)),
    });
    const settings = `threshold ${values.compThreshold} dB, ratio ${formatCompression(values.compRatio)}`;
    const makeup = `makeup +${compressorMakeupDb(values).toFixed(1)} dB`;
    // The knee stands on a column of its own, so the corner is drawn sharp.
    const inputs = [...span(60).map((share) => (share - 1) * COMPRESSOR_RANGE_DB), values.compThreshold].sort(
        (left, right) => left - right
    );

    return {
        shapes: {
            grid: { across: [1 / 3, 2 / 3], up: [1 / 3, 2 / 3] },
            reference: [
                { x: 0, y: 0 },
                { x: 1, y: 1 },
            ],
            lines: [{ points: inputs.map(point), quiet: false }],
            pulses: [],
            dot: point(values.compThreshold),
        },
        name: on
            ? `Compressor curve, ${settings}, mix ${formatPercent(values.compMix)}, ${makeup}`
            : 'Compressor curve, off',
        summary: on ? `${settings}, ${makeup}` : 'Off',
        labels: [{ text: 'Input, -60 to 0 dB', share: 0.5 }],
    };
}

function delayPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('delay', values).on;
    const settings = `time ${formatDuration(values.delayTime)}, feedback ${formatPercent(values.delayFeedback)}`;

    return {
        shapes: {
            grid: { across: [0.25, 0.5, 0.75], up: [0.5] },
            reference: null,
            lines: [],
            pulses: delayPulses(values, DELAY_SPAN_MS).map(({ ms, level }) => ({ x: ms / DELAY_SPAN_MS, y: level })),
            dot: null,
        },
        name: on ? `Delay repeats, ${settings}, mix ${formatPercent(values.delayMix)}` : 'Delay repeats, off',
        summary: on ? settings : 'Off',
        labels: [
            { text: '500 ms', share: 0.25 },
            { text: '1 s', share: 0.5 },
            { text: '1.5 s', share: 0.75 },
        ],
    };
}

function chorusPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('chorus', values).on;
    const sweep = (side: 'left' | 'right'): PicturePoint[] =>
        span(200).map((share) => ({
            x: share,
            y: chorusDelayMs(share * CHORUS_SPAN_SECONDS, side, values) / CHORUS_TOP_MS,
        }));
    const settings = `rate ${formatRate(values.chorusRate)}, depth ${formatPercent(values.chorusDepth)}`;

    return {
        shapes: {
            grid: { across: [0.5], up: [5 / CHORUS_TOP_MS, 10 / CHORUS_TOP_MS, 15 / CHORUS_TOP_MS] },
            reference: null,
            lines: [
                { points: sweep('right'), quiet: true },
                { points: sweep('left'), quiet: false },
            ],
            pulses: [],
            dot: null,
        },
        name: on ? `Chorus sweep, ${settings}, mix ${formatPercent(values.chorusMix)}` : 'Chorus sweep, off',
        // The two sides differ by colour, so the words say which is which.
        summary: on ? 'Delay, right side in grey' : 'Off',
        labels: [{ text: '1 s', share: 0.5 }],
    };
}

const phaserShare = (db: number): number => (db - PHASER_FOOT_DB) / (PHASER_TOP_DB - PHASER_FOOT_DB);

function phaserPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('phaser', values).on;
    const points = span(320).map((share) => ({
        x: share,
        y: phaserShare(phaserLevelDb(filterAxisFrequency(share), values)),
    }));
    const settings = `depth ${formatPercent(values.phaserDepth)}, mix ${formatPercent(values.phaserMix)}`;

    return {
        shapes: {
            grid: { across: [100, 1000, 10_000].map(filterAxisShare), up: [phaserShare(0)] },
            reference: null,
            lines: [{ points, quiet: false }],
            pulses: [],
            dot: null,
        },
        name: on ? `Phaser response at mid-sweep, ${settings}` : 'Phaser response at mid-sweep, off',
        summary: on ? 'At mid-sweep' : 'Off',
        labels: [
            { text: '100 Hz', share: filterAxisShare(100) },
            { text: '1 kHz', share: filterAxisShare(1000) },
            { text: '10 kHz', share: filterAxisShare(10_000) },
        ],
    };
}

const PICTURES = {
    voice: voicePicture,
    distortion: distortionPicture,
    compressor: compressorPicture,
    delay: delayPicture,
    chorus: chorusPicture,
    phaser: phaserPicture,
} satisfies Record<PicturedEffect, (values: FermenterEffectValues) => EffectPicture>;

export function effectPicture(effect: PicturedEffect, values: FermenterEffectValues): EffectPicture {
    return PICTURES[effect](values);
}
