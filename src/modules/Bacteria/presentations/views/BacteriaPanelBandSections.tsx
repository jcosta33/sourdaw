import { type ReactElement } from 'react';

import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BandModuleControls } from './BacteriaPanelBandModuleSections';

type BandsSectionProps = { panel: BacteriaPanelModel };

export const BandsDeck = ({ panel }: BandsSectionProps): ReactElement | null => {
    const { patch } = panel.state;
    const band = patch.bands[panel.state.activeBand] ?? patch.bands[0];
    return band ? <BandModuleControls panel={panel} band={band} /> : null;
};
