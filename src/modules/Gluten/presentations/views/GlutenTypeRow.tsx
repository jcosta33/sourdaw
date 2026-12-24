import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch, type GlutenStyle } from '../../models/GlutenPatch';
import { loadGlutenPatchWithAudio } from '../../useCases/glutenParamBridge/loadGlutenPatchWithAudio';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenTypeCards } from '../components/GlutenTypeCards';
import { buildStylePatch, STYLE_META, STYLES } from '../helpers/glutenTypeAndStyle';

/** The compressor type over the style, at the head of the reduction column. */
export const GlutenTypeRow = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => {
    function applyStyle(style: GlutenStyle): void {
        loadGlutenPatchWithAudio(deviceId, buildStylePatch(style, patch));
    }

    return (
        <div className="@container flex min-w-0 flex-col gap-3.5">
            <GlutenTypeCards
                chosen={patch.topology}
                onChoose={(topology) => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.topology, topology)}
            />
            <div className="flex flex-wrap items-center gap-2.5">
                <div className="min-w-0 flex-[1_1_16rem]">
                    <DawKeySlot size="panel" fullWidth role="group" aria-label="Compressor style">
                        {STYLES.map((style) => (
                            <Button
                                key={style}
                                type="button"
                                variant="segment"
                                size="panel-segment"
                                aria-pressed={patch.style === style}
                                onClick={() => applyStyle(style)}
                            >
                                {STYLE_META[style].label}
                            </Button>
                        ))}
                    </DawKeySlot>
                </div>
            </div>
        </div>
    );
};
