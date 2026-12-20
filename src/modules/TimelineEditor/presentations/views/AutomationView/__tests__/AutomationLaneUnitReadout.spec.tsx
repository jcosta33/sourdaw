/**
 * Automation lane readouts use the resolved descriptor unit rather than
 * treating every non-gain/pan value as a 0..100 percentage.
 *
 * The real AutomationLaneRow, AutomationLaneHeader, formatParameterValue and
 * Arrangement unit resolver run here; only view/store plumbing is replaced.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { type AutomationLane } from '../../../../models/AutomationViewTypes';
import { AutomationLaneRow } from '../AutomationLaneRow';

const {
    mockWorkspaceStoreRef,
    mockTimelineEditingStoreRef,
    mockWorkspaceState,
    mockTimelineEditingState,
    mockTransportState,
} = vi.hoisted(() => ({
    mockWorkspaceStoreRef: {},
    mockTimelineEditingStoreRef: {},
    mockWorkspaceState: { activeTool: 'pointer' },
    mockTimelineEditingState: { snapValue: 1 },
    mockTransportState: { playheadPosition: 0, isPlaying: false },
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store: unknown) => {
        if (store === mockWorkspaceStoreRef) {
            return mockWorkspaceState;
        }
        if (store === mockTimelineEditingStoreRef) {
            return mockTimelineEditingState;
        }
        return mockTransportState;
    }),
}));

vi.mock('#/modules/WorkspaceShell/stores', () => ({
    workspaceStore: mockWorkspaceStoreRef,
    defaultWorkspaceState: { activeTool: 'pointer' },
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    timelineEditingStore: mockTimelineEditingStoreRef,
}));

vi.mock('../../../helpers/automationViewHelpers', () => ({
    LANE_HEIGHT: 120,
    buildCurvePath: vi.fn(() => ''),
}));

/**
 * Cutoff lane: beat 0 is 440 Hz, beat 4 is 4400 Hz, so the beat-2 midpoint is
 * 2420 Hz ("2.4 kHz"). The last point carries a high value a mouse draw can
 * write; hovering it must show its real unit too.
 */
const cutoffLane: AutomationLane = {
    id: 'lane-filter-cutoff',
    trackId: 'track-1',
    parameterId: 'device-filter:filter-cutoff',
    parameterName: 'Filter → Cutoff',
    minValue: 20,
    maxValue: 20000,
    points: [
        { beat: 0, value: 440, curve: 'linear', tension: 0 },
        { beat: 4, value: 4400, curve: 'linear', tension: 0 },
        { beat: 6, value: 10335.76, curve: 'linear', tension: 0 },
    ],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
};

const laneProps = {
    lane: cutoffLane,
    trackColor: '#ff0000',
    pixelsPerBeat: 12,
    scrollX: 0,
    containerWidth: 800,
};

describe('AutomationLaneRow descriptor-unit readout', () => {
    let frameCallbacks: FrameRequestCallback[] = [];

    beforeEach(() => {
        frameCallbacks = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frameCallbacks.push(callback);
            return frameCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        mockTransportState.playheadPosition = 0;
        mockTransportState.isPlaying = false;
        playheadPositionRef.current = 0;

        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push({
            id: 'device-filter',
            name: 'Filter',
            type: 'builtin-filter',
            bypassed: false,
            parameterValues: { 'filter-cutoff': 440 },
        });
        trackStore.set({ tracks: [track], selectedTrackId: 'track-1', ghostClips: [] });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        playheadPositionRef.current = 0;
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('paints the initial cutoff readout in Hz', () => {
        render(<AutomationLaneRow {...laneProps} />);

        expect(screen.getByText('440 Hz')).toBeInTheDocument();
        expect(screen.queryByText('44000%')).not.toBeInTheDocument();
    });

    it('repaints the cutoff readout in kHz when a discrete seek moves the playhead', () => {
        const { rerender } = render(<AutomationLaneRow {...laneProps} />);
        expect(screen.getByText('440 Hz')).toBeInTheDocument();

        playheadPositionRef.current = 2;
        mockTransportState.playheadPosition = 2;
        act(() => {
            rerender(<AutomationLaneRow {...laneProps} />);
        });

        expect(screen.getByText('2.4 kHz')).toBeInTheDocument();
    });

    it('updates the cutoff readout from the high-frequency playhead ref while playing', () => {
        mockTransportState.isPlaying = true;
        render(<AutomationLaneRow {...laneProps} />);
        expect(screen.getByText('440 Hz')).toBeInTheDocument();

        playheadPositionRef.current = 2;
        act(() => {
            frameCallbacks[0]!(1000);
        });

        expect(screen.getByText('2.4 kHz')).toBeInTheDocument();
    });

    it('formats a stored or mouse-written point value in Hz on hover', () => {
        const { container } = render(<AutomationLaneRow {...laneProps} />);
        const pointGroups = container.querySelectorAll('[data-auto-point="true"]');
        expect(pointGroups).toHaveLength(3);

        const highPointHitTarget = pointGroups[2]!.querySelector('circle');
        expect(highPointHitTarget).not.toBeNull();
        fireEvent.mouseEnter(highPointHitTarget!);

        expect(screen.getByText('10.3 kHz')).toBeInTheDocument();
    });

    it('shows the Y-zoom range in Hz and kHz', () => {
        render(<AutomationLaneRow {...laneProps} lane={{ ...cutoffLane, viewMinValue: 20, viewMaxValue: 20000 }} />);

        expect(screen.getByText('Y:20 Hz–20.0 kHz')).toBeInTheDocument();
    });

    it('keeps the percent fallback when the resolved descriptor unit is empty', () => {
        const unitlessLane: AutomationLane = {
            ...cutoffLane,
            id: 'lane-filter-resonance',
            parameterId: 'device-filter:filter-resonance',
            parameterName: 'Filter → Resonance',
            minValue: 0.1,
            maxValue: 20,
            points: [
                { beat: 0, value: 0.5, curve: 'linear', tension: 0 },
                { beat: 4, value: 1, curve: 'linear', tension: 0 },
            ],
        };

        render(<AutomationLaneRow {...laneProps} lane={unitlessLane} />);

        expect(screen.getByText('50%')).toBeInTheDocument();
    });
});
