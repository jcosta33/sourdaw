import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';

import { type SixteenLevelsTarget } from '../../../models/SixteenLevelsTarget';

import type { getToasterPadCapabilities } from '../../../useCases/getToasterPadCapabilities';

export type PadCapabilities = ReturnType<typeof getToasterPadCapabilities> | null;

export function getEffectiveTarget(target: SixteenLevelsTarget, capabilities: PadCapabilities): SixteenLevelsTarget {
    if ((target === 'tune' && !capabilities?.tune) || (target === 'decay' && !capabilities?.hit)) {
        return 'velocity';
    }
    return target;
}

export function SixteenLevelsTargetSelect({
    value,
    capabilities,
    onChange,
}: {
    value: SixteenLevelsTarget;
    capabilities: PadCapabilities;
    onChange: (target: SixteenLevelsTarget) => void;
}): ReactElement {
    return (
        <DawCompactSelect
            size="panel"
            value={value}
            onChange={(event) => onChange(event.target.value as SixteenLevelsTarget)}
            aria-label="16 Levels target"
        >
            <option value="tune" disabled={!capabilities?.tune}>
                Tune{!capabilities?.tune ? ' (unavailable for this pad)' : ''}
            </option>
            <option value="velocity">Velocity</option>
            <option value="decay" disabled={!capabilities?.hit}>
                Decay{!capabilities?.hit ? ' (unavailable for this pad)' : ''}
            </option>
            <option value="filter">Filter</option>
        </DawCompactSelect>
    );
}
