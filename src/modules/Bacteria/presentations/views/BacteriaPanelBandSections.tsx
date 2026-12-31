import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BandModuleControls } from './BacteriaPanelBandModuleSections';

type BandsSectionProps = { panel: BacteriaPanelModel };

export const BandsDeck = ({ panel }: BandsSectionProps): ReactElement => {
    const { patch } = panel.state;
    const band = patch.bands[panel.state.activeBand] ?? patch.bands[0];
    return <Stack className="p-2.5">{band ? <BandModuleControls panel={panel} band={band} /> : null}</Stack>;
};
