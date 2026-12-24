import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenDividedGroup, GlutenDividedRow } from '../components/GlutenDividedRow';
import { gateFor } from '../helpers/glutenPanelGates';

const DETECTIONS = [
    { mode: 'rms', label: 'RMS' },
    { mode: 'peak', label: 'PEAK' },
] as const;

/** In the order of the engine's numbers. */
const THRUST_LABELS = ['Thrust off', 'Thrust med', 'Thrust loud'];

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
                <DeviceControlReason reason={thrustGate.explanation}>
                    {(reasonId) => (
                        <DawKeySlot size="panel" role="group" aria-label="Thrust">
                            {THRUST_LABELS.map((label, thrust) => (
                                <Button
                                    key={label}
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
                                    {label}
                                </Button>
                            ))}
                        </DawKeySlot>
                    )}
                </DeviceControlReason>
            </GlutenDividedGroup>
        </GlutenDividedRow>
    );
};
