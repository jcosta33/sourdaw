import { useEffect, useState } from 'react';

import { trackStore } from '#/modules/Arrangement/stores';
import { findYeastDevice } from '#/modules/Yeast/useCases';

import { type ShowDevicePanelGenericPayload } from '../../events/WorkspaceEvents';
import { type DevicePanelKind, devicePanelKindOf } from '../../models/DevicePanelByDeviceType';
import { onShowDevicePanel } from '../../useCases/panels/devicePanels/onShowDevicePanel';

/**
 * Unified active-device-panel state.
 *
 * Only one device panel can be open at a time — opening one must close any
 * other. That invariant is enforced by the type system (single discriminated
 * union) rather than by a hand-written setter chain across N useState slots.
 *
 * Track-scoping invariant: every panel opened while a track is selected
 * captures the owning `trackId` at open time, and the hook subscribes
 * directly to `trackStore`. When the current selection no longer matches the
 * captured `trackId`, the panel is closed. This catches any path that
 * mutates `selectedTrackId`, including code that bypasses `selectTrack`.
 * Panels opened with no active track (e.g. Levain from the sidebar
 * instruments browser, `trackId === null`) stay open across selection
 * changes, matching the "global" opening semantics.
 */
type DevicePanelIdentity =
    | { kind: 'fermenter'; deviceId: string; trackId: string | null }
    | { kind: 'toaster'; deviceId: string; trackId: string | null }
    | { kind: 'levain'; deviceId: string; trackId: string | null }
    | { kind: 'proofChamber'; deviceId: string; trackId: string | null }
    | { kind: 'gluten'; deviceId: string; trackId: string | null }
    | { kind: 'bacteria'; deviceId: string; trackId: string | null }
    | { kind: 'grinder'; deviceId: string; trackId: string | null }
    | { kind: 'scoring'; deviceId: string; trackId: string | null }
    | { kind: 'proof'; deviceId: string; trackId: string | null }
    | { kind: 'yeast'; deviceId: string | null; trackId: string | null }
    | { kind: 'crust'; deviceId: string; trackId: string | null }
    | { kind: 'sampler'; deviceId: string; trackId: string | null }
    | { kind: 'grandBoule'; deviceId: string; trackId: string | null };

export type ActiveDevicePanel = DevicePanelIdentity & {
    openingPointer?: ShowDevicePanelGenericPayload['openingPointer'];
};

type UseActiveDevicePanelResult = {
    activePanel: ActiveDevicePanel | null;
    closeActivePanel: () => void;
};

function containsPanelDevice(state: typeof trackStore.value, panel: ActiveDevicePanel): boolean {
    return (
        state?.tracks.some(
            (track) =>
                (panel.trackId === null || panel.trackId === track.id) &&
                track.devices.some((device) => device.id === panel.deviceId)
        ) ?? false
    );
}

export function useActiveDevicePanel(): UseActiveDevicePanelResult {
    const [activePanel, setActivePanel] = useState<ActiveDevicePanel | null>(null);

    useEffect(() => {
        type NeedsDeviceId = Exclude<DevicePanelKind, 'yeast'>;
        type DeviceVariant<Kind extends NeedsDeviceId> = Extract<DevicePanelIdentity, { kind: Kind }>;
        const currentTrackId = (): string | null => trackStore.value?.selectedTrackId ?? null;
        // Yeast rack state is per device instance (issue #2422), so the panel
        // must name its device: the event payload's deviceId when the opener
        // knows it, otherwise the selected track's Yeast device. `null` means
        // no instance to bind — the panel falls back to selection itself.
        const yeastDeviceIdForOpen = (deviceId: string | null): string | null => {
            if (deviceId !== null) {
                return deviceId;
            }
            const state = trackStore.value;
            const track = state?.tracks.find((candidate) => candidate.id === state?.selectedTrackId);
            return track ? (findYeastDevice(track.devices)?.id ?? null) : null;
        };
        // One builder per device-bearing kind. The mapped type forces an entry for
        // every `NeedsDeviceId` (add a kind → missing-key error here), and the
        // `satisfies` on each literal pins it to that kind's exact member shape, so
        // a future deviceId-less variant that slips into `NeedsDeviceId` fails with
        // an excess-property error instead of being silently widened by a cast.
        const devicePanelBuilders: {
            [Kind in NeedsDeviceId]: (deviceId: string) => DeviceVariant<Kind>;
        } = {
            fermenter: (deviceId) =>
                ({ kind: 'fermenter', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'fermenter'>,
            toaster: (deviceId) =>
                ({ kind: 'toaster', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'toaster'>,
            levain: (deviceId) =>
                ({ kind: 'levain', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'levain'>,
            proofChamber: (deviceId) =>
                ({ kind: 'proofChamber', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'proofChamber'>,
            gluten: (deviceId) =>
                ({ kind: 'gluten', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'gluten'>,
            bacteria: (deviceId) =>
                ({ kind: 'bacteria', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'bacteria'>,
            grinder: (deviceId) =>
                ({ kind: 'grinder', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'grinder'>,
            scoring: (deviceId) =>
                ({ kind: 'scoring', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'scoring'>,
            proof: (deviceId) =>
                ({ kind: 'proof', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'proof'>,
            crust: (deviceId) =>
                ({ kind: 'crust', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'crust'>,
            sampler: (deviceId) =>
                ({ kind: 'sampler', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'sampler'>,
            grandBoule: (deviceId) =>
                ({ kind: 'grandBoule', deviceId, trackId: currentTrackId() }) satisfies DeviceVariant<'grandBoule'>,
        };
        let previousTracks = trackStore.value;
        const subs = [
            onShowDevicePanel(({ deviceType, deviceId, openingPointer }) => {
                const kind = devicePanelKindOf(deviceType);
                if (kind === null) {
                    return;
                }
                let panel: DevicePanelIdentity;
                if (kind === 'yeast') {
                    panel = { kind, deviceId: yeastDeviceIdForOpen(deviceId), trackId: currentTrackId() };
                } else {
                    if (deviceId === null) {
                        setActivePanel(null);
                        return;
                    }
                    panel = devicePanelBuilders[kind](deviceId);
                }
                setActivePanel(openingPointer ? { ...panel, openingPointer } : panel);
            }),
            trackStore.subscribe((state) => {
                const before = previousTracks;
                previousTracks = state;
                const nextSelected = state?.selectedTrackId ?? null;
                setActivePanel((panel) => {
                    if (panel === null) {
                        return panel;
                    }
                    if (panel.trackId !== null && panel.trackId !== nextSelected) {
                        return null;
                    }
                    // Browser previews and Yeast's selection fallback may never have owned
                    // a chain slot. Only a transition out of a real slot is a removal.
                    if (
                        panel.deviceId !== null &&
                        containsPanelDevice(before, panel) &&
                        !containsPanelDevice(state, panel)
                    ) {
                        return null;
                    }
                    return panel;
                });
            }),
        ];
        return () => {
            for (const unsub of subs) {
                unsub();
            }
        };
    }, []);

    const closeActivePanel = (): void => {
        setActivePanel(null);
    };

    return { activePanel, closeActivePanel };
}
