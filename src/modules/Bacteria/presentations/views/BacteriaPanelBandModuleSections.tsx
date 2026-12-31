import { type ReactElement } from 'react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { type BacteriaBandSwitchKey } from '../../useCases/bacteriaParamBridge/chooseBacteriaValueWithAudio';
import { ModuleScreen } from '../components/ModuleScreen';
import { type BacteriaBandKnobKey, getBacteriaBandKnobReason } from '../helpers/bacteriaBandKnobs';
import { BAND_COLOUR_CLASS_NAMES } from '../helpers/signalPathLayout';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';
import { useShownBand } from '../hooks/useShownBand';

import { BacteriaBandKnob } from './BacteriaBandKnob';
import { type BacteriaBand, BODY_CHOICES, DISTORTION_CHOICES, FILTER_CHOICES } from './BacteriaPanelParts';

type BandModuleProps = { panel: BacteriaPanelModel; band: BacteriaBand };

type BandModuleId = BacteriaPanelModel['moduleMeta']['id'];

type BandModule = {
    switchKey: BacteriaBandSwitchKey;
    freezeKey?: BacteriaBandSwitchKey;
    knobs: readonly BacteriaBandKnobKey[];
};

const BAND_MODULES: Readonly<Record<BandModuleId, BandModule>> = {
    distortion: {
        switchKey: 'distortionEnabled',
        knobs: ['drive', 'asymmetry', 'foldbackThreshold', 'bitDepth', 'sampleRateReduce', 'tubeBias'],
    },
    filter: {
        switchKey: 'filterEnabled',
        knobs: ['filterCutoff', 'filterResonance', 'filterEnvAmount', 'filterEnvAttack', 'filterEnvRelease'],
    },
    chorus: { switchKey: 'chorusEnabled', knobs: ['chorusRate', 'chorusDepth', 'chorusFeedback', 'chorusMix'] },
    phaser: { switchKey: 'phaserEnabled', knobs: ['phaserRate', 'phaserDepth', 'phaserFeedback', 'phaserMix'] },
    granular: {
        switchKey: 'granularEnabled',
        freezeKey: 'grainFreeze',
        knobs: ['grainSize', 'grainDensity', 'grainPosOffset', 'grainPitch', 'grainMix'],
    },
    spectral: { switchKey: 'spectralEnabled', freezeKey: 'spectralFreeze', knobs: ['spectralBlur', 'spectralMix'] },
    freqShift: { switchKey: 'freqShiftEnabled', knobs: ['freqShiftHz', 'freqShiftMix'] },
    lofi: { switchKey: 'lofiEnabled', knobs: ['lofiAmount', 'codecArtifact', 'bitDepth', 'sampleRateReduce'] },
    convolution: { switchKey: 'convolutionEnabled', knobs: ['convolutionMix', 'convolutionSeparation'] },
};

const SwitchKey = ({
    panel,
    band,
    switchKey,
    label,
    className,
}: BandModuleProps & { switchKey: BacteriaBandSwitchKey; label: string; className: string }): ReactElement => (
    <Button
        type="button"
        size="panel"
        className={className}
        aria-pressed={band[switchKey]}
        onClick={() => panel.choose({ bandIndex: panel.state.activeBand, key: switchKey, value: !band[switchKey] })}
    >
        {label}
    </Button>
);

function TypeKeys<TValue extends string>({
    name,
    choices,
    chosen,
    onChoose,
    narrowKeys,
}: {
    name: string;
    choices: ReadonlyArray<{ id: TValue; label: string; note?: string }>;
    chosen: TValue;
    onChoose: (value: TValue) => void;
    narrowKeys?: boolean;
}): ReactElement {
    return (
        <div className="max-w-[566px]">
            <DawKeySlot size="panel" role="group" aria-label={name} narrowKeys={narrowKeys}>
                {choices.map((choice) => {
                    const segment = (
                        <Button
                            key={choice.id}
                            type="button"
                            variant="segment"
                            size="panel-segment"
                            aria-pressed={chosen === choice.id}
                            onClick={() => onChoose(choice.id)}
                        >
                            {choice.label}
                        </Button>
                    );
                    if (choice.note === undefined) {
                        return segment;
                    }
                    return (
                        <Tooltip key={choice.id}>
                            <TooltipTrigger asChild>{segment}</TooltipTrigger>
                            <TooltipContent>{choice.note}</TooltipContent>
                        </Tooltip>
                    );
                })}
            </DawKeySlot>
        </div>
    );
}

const ModuleTypeRow = ({ panel, band }: BandModuleProps): ReactElement => {
    const bandIndex = panel.state.activeBand;
    const moduleId = panel.moduleMeta.id;
    if (moduleId === 'distortion') {
        return (
            <TypeKeys
                name="Drive type"
                narrowKeys
                choices={DISTORTION_CHOICES}
                chosen={band.distortionMode}
                onChoose={(value) => panel.choose({ bandIndex, key: 'distortionMode', value })}
            />
        );
    }
    if (moduleId === 'filter') {
        return (
            <TypeKeys
                name="Filter type"
                choices={FILTER_CHOICES}
                chosen={band.filterMode}
                onChoose={(value) => panel.choose({ bandIndex, key: 'filterMode', value })}
            />
        );
    }
    if (moduleId === 'convolution') {
        return <TypeKeys name="Body" choices={BODY_CHOICES} chosen={band.convolutionIr} onChoose={panel.chooseBody} />;
    }
    // Keeps the knobs at one height from module to module while the panel is wide.
    return <div aria-hidden="true" className="hidden h-7 @xl/bacteria-controls:block" />;
};

/** The chosen module of the chosen band, drawn on the panel. */
export const BandModuleControls = ({ panel, band }: BandModuleProps): ReactElement => {
    const { id, label } = panel.moduleMeta;
    const { switchKey, freezeKey, knobs } = BAND_MODULES[id];
    const bandIndex = panel.state.activeBand;
    const { shownBand, showPreview } = useShownBand(band, `${panel.deviceId}:band${bandIndex}_${id}`);
    const needsRecordedAudio =
        id === 'granular' &&
        band.granularEnabled &&
        band.grainPosOffset === 0 &&
        (band.grainPitch > 0 || band.grainFreeze);

    return (
        <div
            role="group"
            aria-label={`Band ${bandIndex + 1} ${label}`}
            // The picture and the knob arcs take the colour of the band they belong to.
            className={cn(
                'flex flex-col gap-3 @[39rem]/bacteria-controls:flex-row @[39rem]/bacteria-controls:items-start @[39rem]/bacteria-controls:gap-6',
                BAND_COLOUR_CLASS_NAMES[bandIndex]
            )}
        >
            <ModuleScreen moduleId={id} band={shownBand} enabled={band[switchKey] && !panel.state.patch.bypass} />
            <div className="flex min-w-0 flex-col gap-3 @[39rem]/bacteria-controls:flex-1">
                <div className="flex max-w-[566px] items-center gap-2.5">
                    <SwitchKey panel={panel} band={band} switchKey={switchKey} label={label} className="min-w-24" />
                    <span className="text-xs text-text-tertiary">Band {bandIndex + 1}</span>
                    {freezeKey === undefined ? null : (
                        <SwitchKey panel={panel} band={band} switchKey={freezeKey} label="Freeze" className="ml-auto" />
                    )}
                </div>
                <ModuleTypeRow panel={panel} band={band} />
                {/* Beside the routes, six fixed places share the width, so every module's knobs stand in the same ones. */}
                <div className="flex flex-wrap gap-x-7 gap-y-3 pt-2 @xl/bacteria-controls:gap-x-[46px] @xl/bacteria-controls:pt-[23px] @[70rem]/bacteria-controls:grid @[70rem]/bacteria-controls:max-w-[566px] @[70rem]/bacteria-controls:grid-cols-[repeat(6,56px)] @[70rem]/bacteria-controls:justify-between @[70rem]/bacteria-controls:gap-x-0">
                    {knobs.map((knobKey) => {
                        const mountKey = `${panel.deviceId}:band${bandIndex}_${knobKey}`;
                        const knob = (
                            <BacteriaBandKnob
                                key={mountKey}
                                deviceId={panel.deviceId}
                                bandIndex={bandIndex}
                                knobKey={knobKey}
                                committedValue={band[knobKey]}
                                reason={getBacteriaBandKnobReason(id, knobKey, band)}
                                onPreview={(value) => showPreview(knobKey, value)}
                            />
                        );
                        if (knobKey !== 'grainPosOffset') {
                            return knob;
                        }
                        // The wrapper stays with or without the note, so the knob keeps its drag and focus.
                        return (
                            <div key={mountKey} className="relative">
                                {knob}
                                {needsRecordedAudio ? (
                                    // Level with the ring, in the gap to the next knob, so no knob moves.
                                    <span className="absolute top-[21px] left-[59px] flex">
                                        <DawInfoTip about="Offset">
                                            At 0 ms, positive Pitch or Freeze can leave too little recorded audio for
                                            wet grains. Increase Offset.
                                        </DawInfoTip>
                                    </span>
                                ) : null}
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
};
