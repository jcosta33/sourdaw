import { act, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { MixerPanel } from '#/modules/MixerConsole/presentations/views';
import { InspectorPanel } from '#/modules/TimelineEditor/presentations/views';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { applyAutomation } from '../applyAutomation';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCurrentTime: () => 10,
    getCompensationDelay: () => 0,
    scheduleTrackGain: vi.fn(),
    scheduleTrackPan: vi.fn(),
}));

const TRACK_ID = 'playing-audio';

function lane(parameterId: 'gain' | 'pan', value: number): AutomationLane {
    return {
        id: `lane-${parameterId}`,
        trackId: TRACK_ID,
        parameterId,
        parameterName: parameterId,
        points: [{ beat: 0, value, curve: 'step', tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: parameterId === 'gain' ? -60 : -1,
        maxValue: parameterId === 'gain' ? 6 : 1,
    };
}

afterEach(() => {
    trackStore.set(defaultTrackState);
    automationStore.set({ lanes: [] });
    transportStore.set(defaultTransportState);
});

describe('playing audio track mixer automation display', () => {
    it('follows the delivered gain and pan on both surfaces and returns to base when lanes are disabled', async () => {
        const track = normalizeTrack({
            id: TRACK_ID,
            name: 'Playing audio',
            kind: 'audio',
            gain: 0.8,
            pan: 0,
            automationMode: 'read',
        });
        const lanes = [lane('gain', -6.0206), lane('pan', -0.6)];

        act(() => {
            trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID });
            automationStore.set({ lanes });
            transportStore.set({ ...defaultTransportState, isPlaying: false });
        });

        const view = render(
            <TooltipProvider>
                <div data-testid="mixer">
                    <MixerPanel />
                </div>
                <div data-testid="inspector">
                    <InspectorPanel />
                </div>
            </TooltipProvider>
        );
        const mixer = within(view.getByTestId('mixer'));
        const inspector = within(view.getByTestId('inspector'));
        const expectControls = (gain: number, pan: number): void => {
            expect(Number(mixer.getByRole('slider', { name: 'Playing audio gain' }).getAttribute('aria-valuenow'))).toBeCloseTo(gain, 5);
            expect(mixer.getByRole('slider', { name: 'Playing audio pan' })).toHaveAttribute('aria-valuenow', String(pan));
            expect(inspector.getByRole('slider', { name: 'Playing audio gain' })).toHaveAttribute(
                'aria-valuenow',
                String(Math.round(gain * 100))
            );
            expect(inspector.getByRole('slider', { name: 'Playing audio pan' })).toHaveAttribute('aria-valuenow', String(pan));
        };

        expectControls(0.8, 0);

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            applyAutomation(0);
        });
        await waitFor(() => expectControls(10 ** (-6.0206 / 20), -30), { timeout: 1500 });

        act(() => {
            automationStore.set({ lanes: lanes.map((item) => ({ ...item, enabled: false })) });
            applyAutomation(1);
        });
        await waitFor(() => expectControls(0.8, 0), { timeout: 1500 });
        expect(trackStore.value?.tracks[0]).toMatchObject({ gain: 0.8, pan: 0 });
    });
});
