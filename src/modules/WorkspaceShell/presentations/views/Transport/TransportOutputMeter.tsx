import { type ReactElement, useRef } from 'react';

import { OutputMeter } from '../../components/Transport/OutputMeter';
import { createMasterLevelPainter } from '../../helpers/masterLevelPainters';
import { useMasterLevel } from '../../hooks/useMasterLevel';

export const TransportOutputMeter = (): ReactElement => {
    const scaleRef = useRef<HTMLDivElement>(null);
    const levelRef = useRef<HTMLSpanElement>(null);
    useMasterLevel(scaleRef, levelRef, createMasterLevelPainter);

    return <OutputMeter scaleRef={scaleRef} levelRef={levelRef} />;
};
