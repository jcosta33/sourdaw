/**
 * EQ Layout — Interactive 3-band parametric equalizer.
 * All controls visible — 9 params is manageable without collapsing.
 */
import { type ReactElement } from 'react';

import { EQCurve } from '#/components/daw/visualizers/EQCurve';
import { Stack } from '#/components/layout';

import { SurfaceCard } from '../../../components/Inspector/SurfaceCard';
import { useDeviceParameterGroupGesture } from '../../../hooks/useDeviceParameterGroupGesture';
import { type DeviceLayoutProps, filterParams, registerDeviceLayout } from '../deviceLayoutRegistry';
import { DeviceParameterControl } from '../DeviceParameterControl';
import { FitWidth } from '../FitWidth';
import { ParamCardGrid } from '../ParamCardGrid';
import { SectionHeader } from '../SectionHeader';

type P = DeviceLayoutProps['parameters'][number];
const BAND_PARAM_IDS = new Set([
    'eq-low-gain',
    'eq-low-freq',
    'eq-mid-gain',
    'eq-mid-freq',
    'eq-high-gain',
    'eq-high-freq',
]);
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
    const bandParameters = parameters.filter((param) => BAND_PARAM_IDS.has(param.id));
    const gesture = useDeviceParameterGroupGesture({
        device,
        trackId,
        params: bandParameters,
        groupLabel: 'Change EQ band',
    });
    const graphValue = (id: string, fallback: number): number => gesture.previews[id] ?? pv[id] ?? fallback;

    return (
        <Stack gap={3}>
            <div>
                <SectionHeader title="Frequency Response" />
                <FitWidth fallbackWidth={240}>
                    {(width) => (
                        <EQCurve
                            lowGain={graphValue('eq-low-gain', 0)}
                            lowFreq={graphValue('eq-low-freq', 100)}
                            lowQ={pv['eq-low-q'] ?? 1}
                            midGain={graphValue('eq-mid-gain', 0)}
                            midFreq={graphValue('eq-mid-freq', 1000)}
                            midQ={pv['eq-mid-q'] ?? 1}
                            highGain={graphValue('eq-high-gain', 0)}
                            highFreq={graphValue('eq-high-freq', 8000)}
                            highQ={pv['eq-high-q'] ?? 1}
                            width={width}
                            height={100}
                            onParamChange={gesture.change}
                            onGestureStart={gesture.startGesture}
                            isGestureCurrent={gesture.isGestureCurrent}
                            onGestureCommit={gesture.settleGesture}
                            onGestureCancel={gesture.cancel}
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
