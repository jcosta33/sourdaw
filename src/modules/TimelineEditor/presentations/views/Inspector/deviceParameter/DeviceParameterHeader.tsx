import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { MidiLearnButton } from '#/modules/ControlSurface/presentations/views';
import { cn } from '#/utils/Styles/cn';

import { type DeviceParameterView as DeviceParameter } from '../../../../models/PluginDescriptorViewTypes';
import { type Device } from '../../../../models/TrackViewTypes';
import {
    LEARN_KEY_LEADING_CLASS_NAME,
    LEARN_KEY_TRAILING_CLASS_NAME,
} from '../../../components/Inspector/learnKeyClassNames';
import { addAutomationLaneWithBaseValue } from '../../../helpers/addBuiltinAutomationLane';
import { removeAutomationLaneWithUndo } from '../../../helpers/removeAutomationLaneWithUndo';

import { type DeviceAutomationLane } from './deviceParameterValueModel';

type DeviceParameterActionsProps = {
    param: DeviceParameter;
    device: Device;
    trackId: string;
    targetId: string;
    activeLane: DeviceAutomationLane | undefined;
};

const DeviceParameterActions = ({
    param,
    device,
    trackId,
    targetId,
    activeLane,
}: DeviceParameterActionsProps): ReactElement => {
    const hasAutomation = !!activeLane;
    return (
        <>
            <MidiLearnButton targetType="deviceParam" trackId={trackId} deviceId={device.id} paramId={param.id} />
            {param.automatable ? (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="bare"
                            size="bare"
                            type="button"
                            className={cn(
                                'size-6 rounded-full border shrink-0 transition-colors cursor-pointer',
                                hasAutomation
                                    ? 'border-[var(--color-accent-peach)] bg-[var(--color-accent-peach)]/20'
                                    : 'border-muted-foreground/30 hover:bg-muted'
                            )}
                            onClick={() => {
                                if (activeLane) {
                                    removeAutomationLaneWithUndo(activeLane.id);
                                } else {
                                    addAutomationLaneWithBaseValue(trackId, targetId, param.name);
                                }
                            }}
                            aria-label={
                                hasAutomation ? `Remove automation for ${param.name}` : `Automate ${param.name}`
                            }
                            aria-pressed={hasAutomation}
                        >
                            <span
                                aria-hidden="true"
                                className={cn(
                                    'size-2 rounded-full',
                                    hasAutomation ? 'bg-[var(--color-accent-peach)]' : 'bg-muted-foreground/40'
                                )}
                            />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top">
                        {hasAutomation ? 'Remove automation lane' : 'Add automation lane'}
                    </TooltipContent>
                </Tooltip>
            ) : null}
        </>
    );
};

type DeviceParameterHeaderProps = {
    param: DeviceParameter;
    device: Device;
    trackId: string;
    display: { value: string; unit: string };
    isDiscrete: boolean;
    isStacked: boolean;
    targetId: string;
    activeLane: DeviceAutomationLane | undefined;
};

export const DeviceParameterHeader = ({
    param,
    device,
    trackId,
    display,
    isDiscrete,
    isStacked,
    targetId,
    activeLane,
}: DeviceParameterHeaderProps): ReactElement => {
    if (isStacked) {
        return (
            <Row justify="between" wrap gap={1} className="w-full">
                <label className="min-w-0 flex-1 truncate text-label font-medium text-foreground" title={param.name}>
                    {param.name}
                </label>
                {/* The automation key is drawn to the edge; without it the learn key ends the row. */}
                <Row
                    gap={1.5}
                    shrink={false}
                    className={cn('ml-auto mt-0.5', !param.automatable && LEARN_KEY_TRAILING_CLASS_NAME)}
                >
                    {isDiscrete ? null : (
                        <span className="shrink-0 font-mono text-value tabular-nums text-muted-foreground">
                            {display.value}
                            {display.unit ? ` ${display.unit}` : ''}
                        </span>
                    )}
                    <DeviceParameterActions
                        param={param}
                        device={device}
                        trackId={trackId}
                        targetId={targetId}
                        activeLane={activeLane}
                    />
                </Row>
            </Row>
        );
    }
    return (
        <Stack justify="center" grow gap={1.5} className="min-w-0">
            <label className="w-full min-w-0 truncate text-label font-medium text-foreground" title={param.name}>
                {param.name}
            </label>
            {!isDiscrete ? (
                <span className="min-w-0 truncate font-mono text-value tabular-nums text-muted-foreground">
                    {display.value}
                    {display.unit ? ` ${display.unit}` : ''}
                </span>
            ) : null}
            <Row gap={1.5} wrap className={cn('mt-0.5', LEARN_KEY_LEADING_CLASS_NAME)}>
                <DeviceParameterActions
                    param={param}
                    device={device}
                    trackId={trackId}
                    targetId={targetId}
                    activeLane={activeLane}
                />
            </Row>
        </Stack>
    );
};
