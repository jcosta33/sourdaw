import { type CSSProperties, type ReactElement, useState } from 'react';

import { X } from 'lucide-react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { ScrollArea } from '#/components/ui/scroll-area';
import { useStore } from '#/infra/store/useStore';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultDeviceSelectionState,
    deviceSelectionStore,
} from '#/modules/Arrangement/stores';
import {
    clearClipSelection,
    clearDeviceSelection,
    selectClipWithFocus,
    selectDevice,
} from '#/modules/Arrangement/useCases';
import { toggleInspector } from '#/modules/WorkspaceShell/useCases';

import { useDeviceViewFocus } from '../hooks/useDeviceViewFocus';
import { useTracks } from '../hooks/useTracks';

import { ClipInspector } from './Inspector/ClipInspector';
import { DeviceInspector } from './Inspector/DeviceInspector';
import { TrackInspector } from './Inspector/TrackInspector';

type InspectorPanelProps = {
    style?: CSSProperties;
};

const numericStyleSize = (value: CSSProperties['width'] | CSSProperties['minWidth']): number | undefined => {
    return typeof value === 'number' ? value : undefined;
};

const inspectorSlotWidth = ({ style, isDeviceView }: { style?: CSSProperties; isDeviceView: boolean }): number => {
    const slotWidth = numericStyleSize(style?.width);
    const slotMinWidth = numericStyleSize(style?.minWidth);
    const slotLocked = slotWidth !== undefined && slotMinWidth === slotWidth;
    if (isDeviceView && !slotLocked) {
        return Math.max(slotWidth ?? 260, 320);
    }
    if (slotWidth !== undefined) {
        return slotWidth;
    }
    return isDeviceView ? 320 : 260;
};

const inspectorSlotMinWidth = ({ style, isDeviceView }: { style?: CSSProperties; isDeviceView: boolean }): number => {
    return numericStyleSize(style?.minWidth) ?? (isDeviceView ? 300 : 200);
};

export const InspectorPanel = ({ style }: InspectorPanelProps): ReactElement => {
    const { tracks, selectedTrackId } = useTracks();
    const [signalFlowExpanded, setSignalFlowExpanded] = useState(false);
    const masterTrack = tracks.find((time) => time.kind === 'master');

    const selectedTrack =
        (selectedTrackId ? tracks.find((time) => time.id === selectedTrackId) : null) ?? masterTrack ?? null;
    const wsSelectedClipId = useStore(clipSelectionStore, defaultClipSelectionState).selectedClipId;
    const { selectedDeviceId } = useStore(deviceSelectionStore, defaultDeviceSelectionState);

    const selectedClip = selectedTrack?.clips.find((context) => context.id === wsSelectedClipId) ?? null;
    const selectedDevice = selectedTrack?.devices.find((data) => data.id === selectedDeviceId) ?? null;
    const openDevice = useDeviceViewFocus({ clipId: wsSelectedClipId, device: selectedDevice }, selectDevice);

    const isDeviceView = !!selectedDevice;
    const renderInspectorContent = (): ReactElement => {
        if (selectedDevice && selectedTrack) {
            return <DeviceInspector device={selectedDevice} trackId={selectedTrack.id} onBack={clearDeviceSelection} />;
        }
        if (selectedClip && selectedTrack) {
            // Keyed by clip id: ClipInspector owns local rename-draft state that
            // must not survive a selection change, and remounting is the only
            // way to guarantee that without the component resyncing on every
            // clip prop it renders from.
            return (
                <ClipInspector
                    key={selectedClip.id}
                    clip={selectedClip}
                    trackId={selectedTrack.id}
                    trackName={selectedTrack.name}
                    onBack={clearClipSelection}
                />
            );
        }
        if (selectedTrack) {
            // Keyed by track id: every section keeps local preview and gesture state
            // that belongs to the track it started on, so a switch must remount them.
            // Panel-wide view state (the Signal Flow disclosure) lives above the key.
            return (
                <TrackInspector
                    key={selectedTrack.id}
                    track={selectedTrack}
                    allTracks={tracks}
                    onSelectClip={selectClipWithFocus}
                    onSelectDevice={openDevice}
                    signalFlowExpanded={signalFlowExpanded}
                    onSignalFlowExpandedChange={setSignalFlowExpanded}
                />
            );
        }
        if (masterTrack) {
            return (
                <TrackInspector
                    key={masterTrack.id}
                    track={masterTrack}
                    allTracks={tracks}
                    onSelectClip={selectClipWithFocus}
                    onSelectDevice={openDevice}
                    signalFlowExpanded={signalFlowExpanded}
                    onSignalFlowExpandedChange={setSignalFlowExpanded}
                />
            );
        }
        return (
            <Row justify="center" className="h-full p-6">
                <div className="max-w-64">
                    <DawBlockedState
                        eyebrow="Inspector"
                        title="No track selected"
                        description="Pick a track, clip, or device to inspect its details."
                        summary="The inspector follows the current selection and switches between track, clip, and device detail."
                    />
                </div>
            </Row>
        );
    };

    return (
        <DawPanelSurface
            as="aside"
            tone="tray"
            className="transition-[width,min-width] duration-200 ease-out"
            style={{
                ...style,
                width: inspectorSlotWidth({ style, isDeviceView }),
                minWidth: inspectorSlotMinWidth({ style, isDeviceView }),
            }}
            aria-label="Inspector panel"
            data-onboarding="inspector"
        >
            <DawHeaderBand
                title="Inspector"
                tone="strong"
                actions={
                    <Button variant="ghost" size="icon-xs" onClick={toggleInspector} aria-label="Close inspector">
                        <X className="size-3.5" />
                    </Button>
                }
            />
            <ScrollArea className="flex-1 min-h-0">{renderInspectorContent()}</ScrollArea>
        </DawPanelSurface>
    );
};
