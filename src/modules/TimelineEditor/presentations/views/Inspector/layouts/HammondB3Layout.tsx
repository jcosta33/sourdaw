import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';
import { Slider } from '#/components/ui/slider';
import { setDeviceParameter } from '#/modules/Arrangement/useCases';
import { HAMMOND_B3_DRAWBAR_FOOTAGES } from '#/modules/PluginHost/useCases';

import { SurfaceCard } from '../../../components/Inspector/SurfaceCard';
import { type DeviceLayoutProps, registerDeviceLayout } from '../deviceLayoutRegistry';
import { DeviceParameterControl } from '../DeviceParameterControl';
import { ParamCardGrid } from '../ParamCardGrid';

const DRAWBAR_IDS = [
    'drawbar_16',
    'drawbar_513',
    'drawbar_8',
    'drawbar_4',
    'drawbar_223',
    'drawbar_2',
    'drawbar_135',
    'drawbar_113',
    'drawbar_1',
] as const;

const DRAWBAR_ID_SET: ReadonlySet<string> = new Set(DRAWBAR_IDS);

export const HammondB3Layout = ({ device, trackId, parameters }: DeviceLayoutProps): ReactElement | null => {
    if (!device) {
        return null;
    }

    const drawbarParams = DRAWBAR_IDS.flatMap((id) => {
        const param = parameters.find((candidate) => candidate.id === id);
        return param === undefined ? [] : [{ id, param }];
    });

    const otherParams = parameters.filter((param) => !DRAWBAR_ID_SET.has(param.id));

    return (
        <Stack gap={6}>
            <Stack gap={2}>
                <h3 className="text-xs font-semibold text-foreground/80 uppercase px-1">Drawbars</h3>
                <Row
                    wrap
                    align="stretch"
                    justify="between"
                    className="bg-surface-raised p-4 rounded-md border border-border/50 gap-y-3"
                >
                    {drawbarParams.map(({ id, param }) => {
                        const val = device.parameterValues[param.id] ?? param.value;
                        const footage = HAMMOND_B3_DRAWBAR_FOOTAGES[id];
                        return (
                            <Stack align="center" gap={2} key={param.id} className="w-6 shrink-0">
                                <div className="h-44 relative w-6">
                                    <Slider
                                        orientation="vertical"
                                        min={param.minValue}
                                        max={param.maxValue}
                                        step={1}
                                        value={[8 - val]}
                                        className="h-44 w-6"
                                        trackClassName="data-[orientation=vertical]:my-1"
                                        rangeClassName="bg-control-fill-peach"
                                        thumbClassName="size-5"
                                        aria-label={footage}
                                        onValueChange={(values) => {
                                            const nextValue = values[0];
                                            if (nextValue !== undefined) {
                                                setDeviceParameter(device.id, param.id, 8 - nextValue);
                                            }
                                        }}
                                    />
                                </div>
                                <span
                                    className="text-[10px] font-mono font-medium text-foreground/60 whitespace-nowrap"
                                >
                                    {footage}
                                </span>
                                <span className="text-[10px] font-mono text-foreground/80">{Math.round(val)}</span>
                            </Stack>
                        );
                    })}
                </Row>
            </Stack>
            {otherParams.length > 0 ? (
                <Stack gap={2} className="border-t border-border/40 pt-4">
                    <h3 className="text-xs font-semibold text-foreground/80 uppercase px-1">Controls</h3>
                    <ParamCardGrid gap={4}>
                        {otherParams.map((param) => (
                            <SurfaceCard key={param.id} className="p-2">
                                <DeviceParameterControl param={param} device={device} trackId={trackId} />
                            </SurfaceCard>
                        ))}
                    </ParamCardGrid>
                </Stack>
            ) : null}
        </Stack>
    );
};

registerDeviceLayout('faust-hammond-b3', HammondB3Layout);
