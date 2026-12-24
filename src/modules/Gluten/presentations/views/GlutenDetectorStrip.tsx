import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenControlReason } from '../components/GlutenControlReason';
import { GlutenDividedGroup, GlutenDividedRow } from '../components/GlutenDividedRow';
import { gateFor } from '../helpers/glutenPanelGates';

const DETECTIONS = [
    { mode: 'rms', label: 'RMS' },
    { mode: 'peak', label: 'PEAK' },
] as const;

/** In the order of the engine's numbers. */
const THRUST_LEVELS = ['off', 'med', 'loud'];

/** How the detector reads the level and how it weighs the low end. */
export const GlutenDetectorStrip = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => {
    const thrustGate = gateFor(patch, GLUTEN_PARAM_IDS.thrust, 'Thrust');

    return (
        <GlutenDividedRow>
            <GlutenDividedGroup>
                <DawKeySlot size="panel" role="group" aria-label="Detection">
                    {DETECTIONS.map(({ mode, label }) => (
                        <Button
                            key={mode}
                            type="button"
                            variant="segment"
                            size="panel-segment"
                            aria-pressed={patch.detection === mode}
                            onClick={() => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.detection, mode)}
                        >
                            {label}
                        </Button>
                    ))}
                </DawKeySlot>
            </GlutenDividedGroup>
            <GlutenDividedGroup>
                <div className="flex items-center gap-2">
                    {/* The group and each key say the word already. */}
                    <span aria-hidden="true" className="text-[11px] whitespace-nowrap text-text-tertiary">
                        Thrust
                    </span>
                    <GlutenControlReason reason={thrustGate.explanation}>
                        {(reasonId) => (
                            <DawKeySlot size="panel" role="group" aria-label="Thrust">
                                {THRUST_LEVELS.map((level, thrust) => (
                                    <Button
                                        key={level}
                                        type="button"
                                        variant="segment"
                                        size="panel-segment"
                                        className="aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                                        aria-pressed={patch.thrust === thrust}
                                        aria-disabled={thrustGate.isInert || undefined}
                                        aria-describedby={reasonId}
                                        onClick={() => {
                                            if (thrustGate.isInert) {
                                                return;
                                            }
                                            setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.thrust, thrust);
                                        }}
                                    >
                                        {/* The space stands outside both spans, where a name keeps it. */}
                                        <span className="sr-only">Thrust</span>{' '}
                                        <span className="capitalize">{level}</span>
                                    </Button>
                                ))}
                            </DawKeySlot>
                        )}
                    </GlutenControlReason>
                </div>
            </GlutenDividedGroup>
        </GlutenDividedRow>
    );
};
