import { type ReactElement } from 'react';

import {
    CURVE_MAX_DB,
    CURVE_MIN_DB,
    curvePercentX,
    curvePercentY,
    type GlutenCurveSettings,
    glutenOutputDb,
} from '../helpers/glutenTransferCurve';
import { useGlutenMeters } from '../hooks/useGlutenMeters';

/** The measured input level, marked on the curve. With no signal there is no mark. */
export const GlutenLevelDot = ({
    deviceId,
    settings,
}: {
    deviceId: string;
    settings: GlutenCurveSettings;
}): ReactElement | null => {
    const { inputDb } = useGlutenMeters(deviceId);
    if (inputDb <= CURVE_MIN_DB) {
        return null;
    }

    const level = Math.min(CURVE_MAX_DB, inputDb);

    return (
        <circle
            data-slot="curve-level"
            cx={curvePercentX(level)}
            cy={curvePercentY(glutenOutputDb(level, settings))}
            r={5}
            className="fill-lit forced-colors:fill-[Highlight]"
        />
    );
};
