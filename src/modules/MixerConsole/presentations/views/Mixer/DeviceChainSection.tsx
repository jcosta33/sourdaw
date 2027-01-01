import { type HTMLAttributes, type ReactElement, useId } from 'react';

import { logger } from '#/infra/logger/appLogger';
import {
    compileReorderDevicesAction,
    executeRemoveDeviceAction,
    selectDevice,
    selectTrack,
} from '#/modules/Arrangement/useCases';
import { executeUserAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { openInspector } from '#/modules/WorkspaceShell/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { labelChainItems } from '#/utils/UI/labelChainItems';

import { type Track } from '../../../models/TrackViewTypes';

import { InsertMenuRow } from './inserts/InsertMenuRow';
import { type InsertRowAction } from './inserts/InsertRowMenu';
import { InsertsAddMenu } from './inserts/InsertsAddMenu';
import { MidiFxSection } from './MidiFxSection';

type Device = Track['devices'][number];

type DeviceRowProps = {
    trackId: string;
    device: Device;
    accessibleName: string;
    previousId: string | undefined;
    nextId: string | undefined;
};

async function reorderDevice(trackId: string, deviceId: string, targetDeviceId: string): Promise<void> {
    const action = compileReorderDevicesAction(trackId, deviceId, targetDeviceId);
    if (!action) {
        return;
    }
    try {
        await executeUserAppAction(action);
    } catch (error) {
        logger.error(new Error('Failed to reorder devices', { cause: error }));

        if (isAppActionCommittedError(error)) {
            notifyUser('The device was moved in the project, but completion needs attention.', 'warning');
            return;
        }
        notifyUser('The device could not be moved in the project.', 'error');
    }
}

async function setDeviceBypass(deviceId: string, bypassed: boolean): Promise<void> {
    try {
        await executeUserAppAction({ type: 'bypassDevice', payload: { deviceId, bypassed } });
    } catch (error) {
        logger.error(new Error('Failed to change the device bypass', { cause: error }));

        if (isAppActionCommittedError(error)) {
            notifyUser('The device bypass was changed in the project, but completion needs attention.', 'warning');
            return;
        }
        notifyUser('The device bypass could not be changed in the project.', 'error');
    }
}

function deviceDragProps(
    trackId: string,
    deviceId: string
): Pick<HTMLAttributes<HTMLButtonElement>, 'draggable' | 'onDragStart' | 'onDragOver' | 'onDrop'> {
    return {
        draggable: true,
        onDragStart: (event) => {
            event.stopPropagation();
            event.dataTransfer.setData('text/plain', deviceId);
            event.dataTransfer.effectAllowed = 'move';
        },
        onDragOver: (event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
        },
        onDrop: (event) => {
            event.preventDefault();
            void reorderDevice(trackId, event.dataTransfer.getData('text/plain'), deviceId);
        },
    };
}

/** A step up or down, which the end of the chain has none of. */
function moveAction(id: 'move-up' | 'move-down', row: DeviceRowProps, targetId: string | undefined): InsertRowAction {
    return {
        id,
        label: id === 'move-up' ? 'Move Up' : 'Move Down',
        disabled: targetId === undefined,
        movesRow: true,
        onSelect: async () => {
            if (targetId !== undefined) {
                await reorderDevice(row.trackId, row.device.id, targetId);
            }
        },
    };
}

const DeviceRow = (row: DeviceRowProps): ReactElement => {
    const { trackId, device, accessibleName, previousId, nextId } = row;

    const inspect = (): void => {
        selectDevice(device.id);
        selectTrack(trackId);
        openInspector();
    };

    const toggleBypass = (): void => {
        void setDeviceBypass(device.id, !device.bypassed);
    };

    const remove = (): Promise<unknown> => executeRemoveDeviceAction(device.id);

    const actions: InsertRowAction[] = [
        { id: 'inspect', label: 'Open in Inspector', onSelect: inspect },
        { id: 'bypass', label: device.bypassed ? 'Enable' : 'Bypass', onSelect: toggleBypass },
        moveAction('move-up', row, previousId),
        moveAction('move-down', row, nextId),
        { id: 'remove', label: 'Remove', removesRow: true, onSelect: remove },
    ];

    return (
        <InsertMenuRow
            name={device.name}
            label={accessibleName}
            bypassed={device.bypassed}
            actions={actions}
            className="cursor-grab active:cursor-grabbing"
            title={`${accessibleName} — click to inspect, double-click to ${device.bypassed ? 'enable' : 'bypass'}`}
            onClick={(event) => {
                event.stopPropagation();
                inspect();
            }}
            onDoubleClick={(event) => {
                event.stopPropagation();
                toggleBypass();
            }}
            {...deviceDragProps(trackId, device.id)}
        />
    );
};

type DeviceChainSectionProps = {
    track: Track;
};

/** A strip's inserts: its MIDI effects first, then its devices. */
export const DeviceChainSection = ({ track }: DeviceChainSectionProps): ReactElement => {
    const headingId = useId();

    return (
        // Focusable from script and pointer only, so it needs no ring: Tab moves on from it and never back to it.
        <section
            data-inserts=""
            tabIndex={-1}
            aria-labelledby={headingId}
            className="flex min-h-[38px] w-full shrink basis-[98px] flex-col outline-none"
        >
            <div className="relative mb-0.5 flex h-4 shrink-0 items-center">
                <h3 id={headingId} className="text-[11px] leading-[14px] font-normal text-text-tertiary">
                    Inserts
                </h3>
                <InsertsAddMenu track={track} />
            </div>
            {/* The rows keep their place while the box that clips them starts a pixel left, clear of a lamp's ring. */}
            <div className="-ml-px flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto pl-px scrollbar-thin scrollbar-thumb-white/10">
                <MidiFxSection track={track} />
                {labelChainItems(track.devices, 'insert').map(({ item: device, accessibleName }, index) => (
                    <DeviceRow
                        key={device.id}
                        trackId={track.id}
                        device={device}
                        accessibleName={accessibleName}
                        previousId={track.devices[index - 1]?.id}
                        nextId={track.devices[index + 1]?.id}
                    />
                ))}
            </div>
        </section>
    );
};
