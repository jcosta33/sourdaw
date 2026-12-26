/**
 * What each Signal Flow cell says and draws, for the values as they are set. The words are the ones the tabs
 * write. Reverb and Output have no picture.
 */
import {
    FERMENTER_EFFECT_NAMES,
    FERMENTER_EFFECTS,
    FERMENTER_REVERB_TYPE_NAMES,
    fermenterEffectState,
    type FermenterEffect,
} from '../../models/FermenterEffectChain';
import { oscillatorEngine } from '../../models/FermenterEngineSelector';
import { filterRingsByItself } from '../../models/FermenterFilterResponse';
import { filterModelName, filterTypeTitle, filterUsesType } from '../../models/FermenterFilterType';
import { playsRealOutput } from '../../models/FermenterOscillatorShape';
import { ENGINE_NAMES, WARP_MODE_NAMES, type FermenterPatch } from '../../models/FermenterPatch';
import { appliedWarp } from '../../models/FermenterWarp';
import { waveLinesPatch } from '../../models/FermenterWaveLines';
import { type StagePicture } from '../hooks/useStagePicture';
import { type EffectPictureShapes } from '../renderers/drawEffectPicture';

import { effectPicture, isPicturedEffect, phaserShare, type PicturedEffect } from './effectPicture';
import {
    formatCompression,
    formatDecibels,
    formatDuration,
    formatHertz,
    formatPercent,
    formatRate,
    formatTenth,
    formatThreshold,
    formatWidth,
} from './knobValueText';
import { oscillatorVoicesText } from './oscillatorVoicesText';

/** Where a stage is set. */
export type SignalFlowDestination = { section: 'osc' | 'filter' } | { section: 'fx'; effect: FermenterEffect };

export type SignalFlowStage = {
    name: string;
    state: string;
    /** Empty where there is nothing more to say. */
    detail: string;
    on: boolean;
    destination: SignalFlowDestination;
    picture: StagePicture | null;
};

const DETAILS = {
    voice: (patch) => `Drive ${formatTenth(patch.voiceDrive)}`,
    distortion: (patch) => `Drive ${formatTenth(patch.distDrive)}, tone ${formatPercent(patch.distTone)}`,
    compressor: (patch) => `${formatCompression(patch.compRatio)}, ${formatThreshold(patch.compThreshold)}`,
    reverb: (patch) =>
        `${FERMENTER_REVERB_TYPE_NAMES[Math.round(patch.reverbType)] ?? FERMENTER_REVERB_TYPE_NAMES[0]}, decay ${formatPercent(patch.reverbDecay)}`,
    delay: (patch) => `${formatDuration(patch.delayTime)}, feedback ${formatPercent(patch.delayFeedback)}`,
    chorus: (patch) => `${formatRate(patch.chorusRate)}, depth ${formatPercent(patch.chorusDepth)}`,
    phaser: (patch) => `${formatRate(patch.phaserRate)}, depth ${formatPercent(patch.phaserDepth)}`,
    // One unit for the three gains, after the last.
    eq: (patch) =>
        [patch.eqLowGain, patch.eqMidGain, patch.eqHighGain].map(formatDecibels).join(', ').replaceAll(/ dB,/gu, ','),
    output: (patch) => `Width ${formatWidth(patch.stereoWidth)}`,
} satisfies Record<FermenterEffect, (patch: FermenterPatch) => string>;

/** The signal as it passes an effect that is off: straight through a curve, flat over time or frequency. */
function passing(from: number, to: number): EffectPictureShapes {
    return {
        grid: { across: [], up: [] },
        lines: [
            {
                points: [
                    { x: 0, y: from },
                    { x: 1, y: to },
                ],
                reference: true,
            },
        ],
        pulses: [],
        dot: null,
        // This is the signal as it passes, not what turning the effect on would do, so it is not drawn quietly.
        quiet: false,
    };
}

const PASSING = {
    voice: passing(1 / 6, 5 / 6),
    distortion: passing(1 / 6, 5 / 6),
    compressor: passing(0, 1),
    delay: passing(0, 0),
    chorus: passing(0.5, 0.5),
    phaser: passing(phaserShare(0), phaserShare(0)),
    eq: passing(0.5, 0.5),
} satisfies Record<PicturedEffect, EffectPictureShapes>;

function effectShapes(effect: PicturedEffect, patch: FermenterPatch, on: boolean): EffectPictureShapes {
    if (!on) {
        return PASSING[effect];
    }
    // A dot looks like a handle, and a small picture has nothing to drag.
    const { lines, pulses } = effectPicture(effect, patch).shapes;
    return { grid: { across: [], up: [] }, lines, pulses, dot: null, quiet: false };
}

/** The Filter tab's words: the model, and the type where the model has one. */
function filterStage(patch: FermenterPatch): SignalFlowStage {
    const { filterModel, filterMode, filterCutoff, filterResonance } = patch;
    const setting = { filterModel, filterMode, filterCutoff, filterResonance };
    const model = filterModelName(filterModel);
    const second = filterRingsByItself(setting) ? 'self-oscillating' : `resonance ${formatTenth(filterResonance)}`;

    return {
        name: 'Filter',
        state: filterUsesType(filterModel) ? `${model} ${filterTypeTitle(filterModel, filterMode)}` : model,
        detail: `${formatHertz(filterCutoff)}, ${second}`,
        on: true,
        destination: { section: 'filter' },
        picture: { kind: 'filter', setting },
    };
}

function effectStage(effect: FermenterEffect, patch: FermenterPatch): SignalFlowStage {
    const { label, on } = fermenterEffectState(effect, patch);

    return {
        name: FERMENTER_EFFECT_NAMES[effect],
        state: label,
        detail: DETAILS[effect](patch),
        on,
        destination: { section: 'fx', effect },
        picture: isPicturedEffect(effect) ? { kind: 'shapes', shapes: effectShapes(effect, patch, on) } : null,
    };
}

/** What each layer's voices run through before the layers are summed. */
export function layerStages(patch: FermenterPatch): SignalFlowStage[] {
    const warp = appliedWarp(patch.warpMode, patch.warpAmount);
    // An engine that only its own output shows has no lines to stand here.
    const lines = playsRealOutput(patch.oscEngine) ? null : waveLinesPatch(patch);

    return [
        {
            name: 'Oscillator',
            state: ENGINE_NAMES[oscillatorEngine(patch.oscEngine)] ?? ENGINE_NAMES[0],
            detail: oscillatorVoicesText(patch) ?? '',
            on: true,
            destination: { section: 'osc' },
            picture: lines ? { kind: 'oscillator', patch: lines } : null,
        },
        {
            name: 'Warp',
            state: WARP_MODE_NAMES[warp?.mode ?? 0] ?? WARP_MODE_NAMES[0],
            detail: formatPercent(patch.warpAmount),
            on: warp !== null,
            destination: { section: 'osc' },
            picture: lines ? { kind: 'warp', patch: lines, on: warp !== null } : null,
        },
        filterStage(patch),
        effectStage('voice', patch),
    ];
}

/** The effects on the summed layers, in the engine's order. */
export function sharedStages(patch: FermenterPatch): SignalFlowStage[] {
    return FERMENTER_EFFECTS.filter((effect) => effect !== 'voice').map((effect) => effectStage(effect, patch));
}
