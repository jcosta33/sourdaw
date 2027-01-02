import { type ReactNode } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SignalFlowSection } from '../Inspector/SignalFlowSection';
import { TrackLevelSection } from '../Inspector/TrackLevelSection';
import { InspectorPanel } from '../InspectorPanel';

import type { Track } from '../../../models/TrackViewTypes';

const mockExecuteAppAction = vi.fn<(action: unknown) => Promise<void>>(() => Promise.resolve());
const mockSetTrackGain = vi.fn<(...args: unknown[]) => void>();
const mockUseTracks = vi.fn((): { tracks: Track[]; selectedTrackId: string | null } => ({
    tracks: [],
    selectedTrackId: null,
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: () => ({ selectedClipId: null, selectedDeviceId: null }),
}));
vi.mock('../../hooks/useTracks', () => ({ useTracks: () => mockUseTracks() }));
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    adjustmentLayerStore: { value: { layers: [] }, subscribe: vi.fn() },
    clampDeviceParamWrite: vi.fn(),
    clipHasActiveGainEnvelope: vi.fn(),
    clipSelectionStore: {},
    defaultClipSelectionState: { selectedClipId: null, selectedClipIds: [], marqueeSelection: null },
    deriveEffectiveAudibility: vi.fn(() => true),
    deriveVcaMultiplier: vi.fn(() => 1),
    deviceSelectionStore: {},
    defaultDeviceSelectionState: { selectedDeviceId: null },
    findActiveVcaTrack: vi.fn(),
    gainEnvelopeStore: { value: { envelopes: {} }, subscribe: vi.fn() },
    getGainEnvelopeSeries: vi.fn(),
    getTrackEligibility: vi.fn(),
    readSoloPadWithholding: () => ({
        withheldPadTrackIds: new Set<string>(),
        withheldPadHostTrackIds: new Set<string>(),
    }),
    shouldCreateLiveTrackStrip: vi.fn(() => false),
    soloModeStore: { value: null, subscribe: vi.fn(() => () => {}) },
    takeLaneStore: { value: { lanes: [] }, subscribe: vi.fn() },
    trackStore: { value: null },
}));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    selectClipWithFocus: vi.fn(),
    clearClipSelection: vi.fn(),
    clearDeviceSelection: vi.fn(),
    selectDevice: vi.fn(),
    setTrackGain: (...args: unknown[]) => mockSetTrackGain(...args),
    setTrackPan: vi.fn(),
}));
vi.mock('#/modules/WorkspaceShell/useCases', () => ({ toggleInspector: vi.fn() }));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    describeAppActionRefusal: vi.fn(),
    executeAppAction: (action: unknown) => mockExecuteAppAction(action),
    executeUserAppAction: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    isAppActionConflictError: vi.fn(() => false),
    resetActionReplayAuthority: vi.fn(),
}));
vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    buildOfflineModulatorPlans: vi.fn(),
    getAutomationLaneCeiling: vi.fn(),
    isRecordingIntoPlayingLane: vi.fn(() => false),
    releaseTouchAutomation: vi.fn(),
}));
vi.mock('#/modules/ControlSurface/presentations/views', () => ({
    MidiLearnContextMenu: ({
        children,
    }: {
        children: (learn: { describedBy: string; mappingStatus: null }) => ReactNode;
    }) => children({ describedBy: '', mappingStatus: null }),
}));
vi.mock('../Inspector/ClipInspector', () => ({ ClipInspector: () => null }));
vi.mock('../Inspector/DeviceInspector', () => ({ DeviceInspector: () => null }));
// The real TrackInspector mounts a dozen store-backed sections; the level
// section carries the in-flight gesture this spec is about.
vi.mock('#/modules/Routing/presentations/views', () => ({ RoutingGraph: () => <div data-testid="routing-graph" /> }));
vi.mock('../Inspector/TrackInspector', () => ({
    TrackInspector: ({
        track,
        signalFlowExpanded,
        onSignalFlowExpandedChange,
    }: {
        track: Track;
        signalFlowExpanded: boolean;
        onSignalFlowExpandedChange: (expanded: boolean) => void;
    }) => (
        <>
            <TrackLevelSection track={track} />
            <SignalFlowSection
                track={track}
                expanded={signalFlowExpanded}
                onExpandedChange={onSignalFlowExpandedChange}
            />
        </>
    ),
}));

const makeTrack = (id: string, name: string, gain: number): Track => ({
    id,
    name,
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain,
    pan: 0,
    color: '#ff0000',
    clips: [],
    devices: [],
    midiFx: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 100,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
});

const trackA = makeTrack('track-a', 'Track A', 0.2);
const trackB = makeTrack('track-b', 'Track B', 0.8);
const master: Track = { ...makeTrack('master', 'Master', 1), kind: 'master' };

const selectTrack = (selected: Track): void => {
    mockUseTracks.mockReturnValue({ tracks: [trackA, trackB, master], selectedTrackId: selected.id });
};

describe('InspectorPanel track switch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('drops a half-finished gain drag on its own track when the selection moves', () => {
        selectTrack(trackA);
        const view = render(<InspectorPanel />);
        const controlA = screen.getByRole('spinbutton', { name: 'Track A volume' });
        fireEvent.pointerDown(controlA, { pointerId: 1, button: 0, clientY: 100 });
        fireEvent.pointerMove(controlA, { pointerId: 1, clientY: 80 });
        expect(controlA).toHaveAttribute('aria-valuenow', '40');
        expect(mockSetTrackGain).toHaveBeenLastCalledWith('track-a', expect.closeTo(0.338, 3), true);

        selectTrack(trackB);
        view.rerender(<InspectorPanel />);

        const controlB = screen.getByRole('spinbutton', { name: 'Track B volume' });
        const restore = ['track-a', 0.2, true, { automationRecordingPolicy: 'suppressed' }];
        expect(controlB).toHaveAttribute('aria-valuetext', '-1.9 dB');
        expect(mockSetTrackGain.mock.lastCall).toEqual(restore);

        fireEvent.pointerUp(controlB, { pointerId: 1 });
        fireEvent.lostPointerCapture(controlB, { pointerId: 1 });
        expect(mockExecuteAppAction).not.toHaveBeenCalled();
        expect(mockSetTrackGain.mock.lastCall).toEqual(restore);
        expect(controlB).toHaveAttribute('aria-valuetext', '-1.9 dB');
    });

    it('keeps the Signal Flow disclosure open when the selection moves between tracks and to master', () => {
        selectTrack(trackA);
        const view = render(<InspectorPanel />);
        fireEvent.click(screen.getByRole('button', { name: /Signal Flow/ }));
        expect(screen.getByRole('button', { name: /Signal Flow/ })).toHaveAttribute('aria-expanded', 'true');

        selectTrack(trackB);
        view.rerender(<InspectorPanel />);
        expect(screen.getByRole('button', { name: /Signal Flow/ })).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByTestId('routing-graph')).toBeInTheDocument();

        selectTrack(master);
        view.rerender(<InspectorPanel />);
        expect(screen.getByRole('button', { name: /Signal Flow/ })).toHaveAttribute('aria-expanded', 'true');
    });
});
