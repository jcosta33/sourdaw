import { type ReactElement } from 'react';

import { useGlutenMeters } from '../hooks/useGlutenMeters';

import { GlutenNeedleMeter } from './GlutenNeedleMeter';

/** The meter listens to the readings itself, so a tick redraws it and not the panel around it. */
export const GlutenReductionMeter = ({ deviceId, label }: { deviceId: string; label: string }): ReactElement => {
    const { grDb } = useGlutenMeters(deviceId);

    return <GlutenNeedleMeter grDb={grDb} label={label} />;
};
