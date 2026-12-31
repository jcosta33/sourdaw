import { type ReactElement } from 'react';

import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BacteriaInputGainKnob, BacteriaOutputGainKnob } from './BacteriaInputGainKnob';
import { BacteriaMixKnob } from './BacteriaMixKnob';

/** What the whole signal goes through: in, the share of wet, out. */
export const BacteriaLevels = ({ panel }: { panel: BacteriaPanelModel }): ReactElement => {
    const { deviceId } = panel;
    const { patch } = panel.state;

    return (
        <>
            <BacteriaInputGainKnob key={`${deviceId}:in`} deviceId={deviceId} committedValue={patch.inputGain} />
            <BacteriaMixKnob key={`${deviceId}:mix`} deviceId={deviceId} committedValue={patch.mix} />
            <BacteriaOutputGainKnob key={`${deviceId}:out`} deviceId={deviceId} committedValue={patch.outputGain} />
        </>
    );
};
