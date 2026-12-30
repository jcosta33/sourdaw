import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch, type GlutenStyle, type GlutenTopology } from '../../models/GlutenPatch';
import { glutenBlendStage, glutenControlGate, isGlutenStageTwoRaised } from '../../models/GlutenTopologyGating';
import { cancelGlutenStageTwoAmountPreview } from '../../useCases/glutenParamBridge/cancelGlutenStageTwoAmountPreview';
import { loadGlutenPatchWithAudio } from '../../useCases/glutenParamBridge/loadGlutenPatchWithAudio';
import { raiseGlutenStageTwo } from '../../useCases/glutenParamBridge/raiseGlutenStageTwo';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenThenInto } from '../components/GlutenThenInto';
import { GlutenTypeCards } from '../components/GlutenTypeCards';
import { buildStylePatch, STYLE_META, STYLES } from '../helpers/glutenTypeAndStyle';

/** The compressor type over the style and the second stage, at the head of the reduction column. */
export const GlutenTypeRow = ({
    deviceId,
    patch,
    savedParameterValues,
}: {
    deviceId: string;
    patch: GlutenPatch;
    savedParameterValues: Readonly<Record<string, number>> | undefined;
}): ReactElement => {
    const savedStage = `${String(savedParameterValues?.blendTopology)}:${String(savedParameterValues?.blendAmount)}`;
    const runningStage = glutenBlendStage(patch);

    // Said in words, since the menu reads Nothing for a stage the engine skips.
    let skippedStageNotice: string | null = null;
    if (isGlutenStageTwoRaised(patch) && runningStage === null) {
        const gate = glutenControlGate({ patch, paramKey: 'blendAmount', controlLabel: 'The second stage' });
        skippedStageNotice = gate.explanation;
    }

    function applyStyle(style: GlutenStyle): void {
        loadGlutenPatchWithAudio(deviceId, buildStylePatch(style, patch));
    }

    function chooseStageTwo(topology: GlutenTopology | null): void {
        if (topology === null) {
            setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.blendAmount, 0);
            return;
        }
        if (runningStage !== null) {
            setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.blendTopology, topology);
            return;
        }
        void raiseGlutenStageTwo(deviceId, topology);
    }

    return (
        <div className="contents @[510px]:flex @[510px]:min-w-0 @[510px]:flex-col @[510px]:gap-3.5">
            <div className="@container">
                <GlutenTypeCards
                    chosen={patch.topology}
                    onChoose={(topology) => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.topology, topology)}
                />
            </div>
            <div className="contents @[510px]:flex @[510px]:flex-wrap @[510px]:items-center @[510px]:gap-2.5">
                <div className="min-w-0 flex-[1_1_16rem]">
                    <DawKeySlot size="panel" fullWidth role="group" aria-label="Compressor style">
                        {STYLES.map((style) => (
                            <Tooltip key={style}>
                                <TooltipTrigger asChild>
                                    <Button
                                        type="button"
                                        variant="segment"
                                        size="panel-segment"
                                        aria-pressed={patch.style === style}
                                        onClick={() => applyStyle(style)}
                                    >
                                        {STYLE_META[style].label}
                                    </Button>
                                </TooltipTrigger>
                                <TooltipContent>{STYLE_META[style].detail}</TooltipContent>
                            </Tooltip>
                        ))}
                    </DawKeySlot>
                </div>
                <GlutenThenInto
                    patch={patch}
                    onChoose={chooseStageTwo}
                    onAmountChange={(amount) => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.blendAmount, amount)}
                    onAmountPreview={(amount) =>
                        setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.blendAmount, amount, true)
                    }
                    onAmountPreviewCancel={() => cancelGlutenStageTwoAmountPreview(deviceId)}
                    savedStage={savedStage}
                />
            </div>
            {skippedStageNotice === null ? null : (
                <p className="text-compact leading-snug wrap-anywhere text-muted-foreground">{skippedStageNotice}</p>
            )}
        </div>
    );
};
