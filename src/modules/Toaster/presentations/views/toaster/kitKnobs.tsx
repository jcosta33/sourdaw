import { type ReactElement } from 'react';

import { Grid } from '#/components/layout';

import { type ToasterKit } from '../../../models/ToasterKit';
import { setToasterKitParam } from '../../../useCases/toasterParamBridge/setToasterKitParam';
import { MasterKnob } from '../MasterKnob';

import { PanelKnob } from './panelKnob';

type KitGroupProps = { deviceId: string; kit: ToasterKit };

const percent = (value: number): string => `${Math.round(value * 100)}%`;

export const KitGroup = ({ deviceId, kit }: KitGroupProps): ReactElement => {
    const write = (key: 'swing' | 'reverbMix' | 'delayMix' | 'lofiBits' | 'lofiMix') => (value: number) => {
        setToasterKitParam(deviceId, key, value);
    };
    return (
        <section aria-label="Kit" className="flex min-w-[276px] flex-1 flex-col gap-3">
            <h2 className="text-xs leading-4 font-[450] text-text-primary">Whole kit</h2>
            <Grid cols={6} className="max-w-[396px]">
                <PanelKnob
                    name="Swing"
                    value={kit.swing}
                    valueText={percent(kit.swing)}
                    onChange={write('swing')}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                />
                <PanelKnob
                    name="Space"
                    value={kit.reverbMix}
                    valueText={percent(kit.reverbMix)}
                    onChange={write('reverbMix')}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.15}
                />
                <PanelKnob
                    name="Spray"
                    value={kit.delayMix}
                    valueText={percent(kit.delayMix)}
                    onChange={write('delayMix')}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                />
                <PanelKnob
                    name="Bits"
                    value={kit.lofiBits}
                    valueText={`${kit.lofiBits.toFixed(0)} bit`}
                    onChange={write('lofiBits')}
                    min={4}
                    max={16}
                    step={1}
                    defaultValue={16}
                />
                <PanelKnob
                    name="Dust"
                    value={kit.lofiMix}
                    valueText={percent(kit.lofiMix)}
                    onChange={write('lofiMix')}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                />
                <MasterKnob deviceId={deviceId} value={kit.masterGain} />
            </Grid>
        </section>
    );
};
