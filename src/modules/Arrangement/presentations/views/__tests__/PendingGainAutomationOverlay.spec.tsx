import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { automationStore, type AutomationLane, type AutomationStoreState } from '#/modules/Automation/stores';
import {
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { buildTimelineRenderModel } from '../../../useCases/buildTimelineRenderModel';
import { setAutomationSubLanes } from '../../../useCases/timelineEditing/setAutomationSubLanes';
import { PendingGainAutomationOverlay } from '../PendingGainAutomationOverlay';

const preview = vi.hoisted(() => ({
    confirmationId: 'gain-confirmation',
    trackId: 'bass',
    laneId: 'gain-lane',
    points: [
        { beat: 0, value: 0.5 },
        { beat: 2, value: 1.5 },
    ],
    valueAtBeat: (beat: number) => 0.5 + beat / 2,
}));

vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/useCases')>()),
    getPendingGainAutomationPreviewSource: () => ({
        getSnapshot: () => preview,
        subscribeReact: () => () => {},
    }),
}));

afterEach(() => {
    cleanup();
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
});

it('hides the pending gain curve with its own sublane and restores it below the same track’s pan lane', () => {
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('gain preview visibility');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();

    const trackId = preview.trackId;
    const pan: AutomationLane = {
        id: 'pan-lane',
        trackId,
        parameterId: 'pan',
        parameterName: 'Pan',
        minValue: -1,
        maxValue: 1,
        points: [{ beat: 0, value: -0.75, curve: 'linear', tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
    };
    const gain: AutomationLane = {
        ...pan,
        id: preview.laneId,
        parameterId: 'gain',
        parameterName: 'Gain',
        minValue: 0,
        maxValue: 2,
        points: [{ beat: 0, value: 0.25, curve: 'linear', tension: 0 }],
    };
    trackStore.set({ ...defaultTrackState, tracks: [TrackDummy.create({ id: trackId })] });
    automationStore.set({ lanes: [pan, gain] });
    flushAutomergeStorageWrites();

    timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 4, viewportWidth: 8, autoScrollEnabled: false });
    timelineEditingStore.set({ ...defaultTimelineEditingState, automationVisibility: 'overlay' });
    setAutomationSubLanes(trackId, ['pan', 'gain']);
    const committedLanes = () => getCrdtDoc<{ automation: AutomationStoreState }>('root')?.automation.lanes;
    expect(committedLanes()).toMatchObject([pan, gain]);
    const revision = captureProjectRevision();

    render(<PendingGainAutomationOverlay />);
    const overlayId = 'pending-gain-automation-overlay';
    const shownTrack = buildTimelineRenderModel().tracks.find(({ id }) => id === trackId);
    expect(shownTrack?.automationLanes?.map(({ id }) => id)).toEqual([pan.id, gain.id]);
    const expectGainCurve = () => {
        const overlay = screen.getByTestId(overlayId);
        expect(overlay.style.top).toBe(`${(shownTrack?.height ?? 0) + 40}px`);
        expect(overlay.querySelector('path')).toHaveAttribute('d', 'M 0 29 L 4 20 L 8 11');
    };
    expectGainCurve();

    act(() => setAutomationSubLanes(trackId, ['pan']));

    const hiddenTrack = buildTimelineRenderModel().tracks.find(({ id }) => id === trackId);
    expect(hiddenTrack?.automationLanes?.map(({ id }) => id)).toEqual([pan.id]);
    expect(hiddenTrack?.automationLanes?.[0]?.valueAtBeat(0)).toBe(-0.75);
    expect(screen.queryByTestId(overlayId)).not.toBeInTheDocument();
    flushAutomergeStorageWrites();
    expect(captureProjectRevision()).toBe(revision);
    expect(committedLanes()).toMatchObject([pan, gain]);

    act(() => setAutomationSubLanes(trackId, ['pan', 'gain']));

    expectGainCurve();
    flushAutomergeStorageWrites();
    expect(captureProjectRevision()).toBe(revision);
    expect(committedLanes()).toMatchObject([pan, gain]);
});
