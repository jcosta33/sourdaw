/**
 * EQ Layout — Interactive 3-band parametric equalizer.
 * All controls visible — 9 params is manageable without collapsing.
 */
import { type ReactElement } from 'react';

import { EQCurve } from '#/components/daw/visualizers/EQCurve';
import { Stack } from '#/components/layout';
import { setDeviceParameter } from '#/modules/Arrangement/useCases';

import { SurfaceCard } from '../../../components/Inspector/SurfaceCard';
import { type DeviceLayoutProps, filterParams, registerDeviceLayout } from '../deviceLayoutRegistry';
import { DeviceParameterControl } from '../DeviceParameterControl';
import { FitWidth } from '../FitWidth';
import { ParamCardGrid } from '../ParamCardGrid';
import { SectionHeader } from '../SectionHeader';

type P = DeviceLayoutProps['parameters'][number];
const Param = ({
    param,
    device,
    trackId,
}: {
    param: P;
    device: DeviceLayoutProps['device'];
    trackId: string;
}): ReactElement => (
    <SurfaceCard className="rounded-md bg-surface-base p-2 w-full">
        <DeviceParameterControl param={param} device={device} trackId={trackId} />
    </SurfaceCard>
);

const EQLayout = ({ device, trackId, parameters }: DeviceLayoutProps): ReactElement => {
    const pv = device.parameterValues;
    const change = (id: string, value: number): void => {
        setDeviceParameter(device.id, id, value);
    };

    return (
        <Stack gap={3}>
            <div>
                <SectionHeader title="Frequency Response" />
                <FitWidth fallbackWidth={240}>
                    {(width) => (
                        <EQCurve
                            lowGain={pv['eq-low-gain'] ?? 0}
                            lowFreq={pv['eq-low-freq'] ?? 100}
                            lowQ={pv['eq-low-q'] ?? 1}
                            midGain={pv['eq-mid-gain'] ?? 0}
                            midFreq={pv['eq-mid-freq'] ?? 1000}
                            midQ={pv['eq-mid-q'] ?? 1}
                            highGain={pv['eq-high-gain'] ?? 0}
                            highFreq={pv['eq-high-freq'] ?? 8000}
                            highQ={pv['eq-high-q'] ?? 1}
                            width={width}
                            height={100}
                            onParamChange={change}
                        />
                    )}
                </FitWidth>
            </div>
            <div>
                <SectionHeader title="Low Band" />
                <Stack gap={3}>
                    <ParamCardGrid>
                        {filterParams(parameters, ['eq-low-gain', 'eq-low-freq']).map((param) => (
                            <Param key={param.id} param={param} device={device} trackId={trackId} />
                        ))}
                    </ParamCardGrid>
                    {filterParams(parameters, ['eq-low-q']).map((param) => (
                        <Param key={param.id} param={param} device={device} trackId={trackId} />
                    ))}
                </Stack>
            </div>
            <div>
                <SectionHeader title="Mid Band" />
                <Stack gap={3}>
                    <ParamCardGrid>
                        {filterParams(parameters, ['eq-mid-gain', 'eq-mid-freq']).map((param) => (
                            <Param key={param.id} param={param} device={device} trackId={trackId} />
                        ))}
                    </ParamCardGrid>
                    {filterParams(parameters, ['eq-mid-q']).map((param) => (
                        <Param key={param.id} param={param} device={device} trackId={trackId} />
                    ))}
                </Stack>
            </div>
            <div>
                <SectionHeader title="High Band" />
                <Stack gap={3}>
                    <ParamCardGrid>
                        {filterParams(parameters, ['eq-high-gain', 'eq-high-freq']).map((param) => (
                            <Param key={param.id} param={param} device={device} trackId={trackId} />
                        ))}
                    </ParamCardGrid>
                    {filterParams(parameters, ['eq-high-q']).map((param) => (
                        <Param key={param.id} param={param} device={device} trackId={trackId} />
                    ))}
                </Stack>
            </div>
        </Stack>
    );
};

registerDeviceLayout('builtin-eq', EQLayout);
