import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenKeyPlace } from '../components/GlutenKnobCell';
import { GlutenPickOne } from '../components/GlutenPickOne';
import { gateFor } from '../helpers/glutenPanelGates';

// A key shows its position's number. Its full name stays in one piece, so that it can be found and spoken.
const RECOVERY_POSITIONS = [1, 2, 3, 4, 5].map((position) => ({
    value: position,
    // Holds the hidden name inside its key.
    className: 'relative px-2',
    label: (
        <>
            <span className="sr-only">{`Recovery ${position}`}</span>
            <span aria-hidden="true">{position}</span>
        </>
    ),
}));

/** The diode bridge's fixed release times. */
export const GlutenDiodeControls = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => {
    const gate = gateFor(patch, GLUTEN_PARAM_IDS.recovery, 'Recovery');

    return (
        <div className="flex flex-col items-start">
            <GlutenKeyPlace>
                <GlutenPickOne
                    name="Recovery"
                    options={RECOVERY_POSITIONS}
                    chosen={patch.recovery}
                    onChoose={(position) => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.recovery, position)}
                    gate={gate}
                />
            </GlutenKeyPlace>
            {/* On one line with the knobs' names. */}
            <p
                className={cn(
                    'mt-3 text-[11px] leading-[13px] whitespace-nowrap text-text-tertiary',
                    gate.isInert && 'opacity-45'
                )}
            >
                Fixed release times: 50, 100, 400, 800 and 1500 ms.
            </p>
        </div>
    );
};
