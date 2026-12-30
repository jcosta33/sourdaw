import { act, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { getCompensationDelay, scheduleTrackGain, scheduleTrackPan } from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { MixerPanel } from '#/modules/MixerConsole/presentations/views';
import { InspectorPanel } from '#/modules/TimelineEditor/presentations/views';

import { defaultTransportState, transportStore } from '../stores/transportStore';
import { applyAutomation } from '../useCases/scheduling/applyAutomation/applyAutomation';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCurrentTime: () => 10,
    getCompensationDelay: vi.fn(() => 0),
    scheduleTrackGain: vi.fn(),
    scheduleTrackPan: vi.fn(),
}));

const TRACK_ID = 'playing-audio';

function lane(parameterId: 'gain' | 'pan', first: number, second: number): AutomationLane {
    return {
        id: `lane-${parameterId}`,
        trackId: TRACK_ID,
        parameterId,
        parameterName: parameterId,
        points: [
            { beat: 0, value: first, curve: 'step', tension: 0 },
            { beat: 4, value: second, curve: 'step', tension: 0 },
        ],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: parameterId === 'gain' ? -60 : -1,
        maxValue: parameterId === 'gain' ? 6 : 1,
    };
}

beforeEach(() => {
    fillAudioEngineToken();
    vi.clearAllMocks();
    vi.mocked(getCompensationDelay).mockReturnValue(0);
});

afterEach(() => {
    trackStore.set(defaultTrackState);
    automationStore.set({ lanes: [] });
    transportStore.set(defaultTransportState);
});

describe('playing audio track mixer automation display', () => {
    it('shows changing scheduled values without moving the base edit controls', async () => {
        const track = normalizeTrack({
            id: TRACK_ID,
            name: 'Playing audio',
            kind: 'audio',
            gain: 0.8,
            pan: 0,
            automationMode: 'read',
        });
        const lanes = [lane('gain', -6.0206, -3), lane('pan', -0.6, 0.6)];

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
        const surfaces = [mixer, inspector];

        const expectBaseControls = (): void => {
            expect(mixer.getByRole('slider', { name: 'Playing audio gain' })).toHaveAttribute('aria-valuenow', '0.8');
            expect(mixer.getByRole('slider', { name: 'Playing audio pan' })).toHaveAttribute('aria-valuenow', '0');
            expect(inspector.getByRole('spinbutton', { name: 'Playing audio volume' })).toHaveAttribute(
                'aria-valuetext',
                '-1.9 dB'
            );
            expect(inspector.getByRole('spinbutton', { name: 'Playing audio pan' })).toHaveAttribute(
                'aria-valuenow',
                '0'
            );
        };

        const readPlaying = () =>
            surfaces.map((surface) => ({
                gain: surface.queryByLabelText('Playing gain')?.textContent ?? null,
                pan: surface.queryByLabelText('Playing pan')?.textContent ?? null,
            }));

        expectBaseControls();
        expect(readPlaying()).toEqual([
            { gain: null, pan: null },
            { gain: null, pan: null },
        ]);

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            applyAutomation(0);
        });
        expect(vi.mocked(scheduleTrackGain).mock.lastCall?.[1]).toBeCloseTo(0.5, 5);
        expect(scheduleTrackPan).toHaveBeenLastCalledWith(TRACK_ID, -30, 10);
        await waitFor(() =>
            expect(readPlaying()).toEqual([
                { gain: '-6.0 dB', pan: 'L30' },
                { gain: '-6.0 dB', pan: 'L30' },
            ])
        );
        expectBaseControls();

        act(() => {
            applyAutomation(4);
        });
        expect(vi.mocked(scheduleTrackGain).mock.lastCall?.[1]).toBeCloseTo(10 ** (-3 / 20), 5);
        expect(scheduleTrackPan).toHaveBeenLastCalledWith(TRACK_ID, 30, 10);
        await waitFor(() =>
            expect(readPlaying()).toEqual([
                { gain: '-3.0 dB', pan: 'R30' },
                { gain: '-3.0 dB', pan: 'R30' },
            ])
        );
        expectBaseControls();

        act(() => {
            automationStore.set({ lanes: lanes.map((item) => ({ ...item, enabled: false })) });
            applyAutomation(5);
        });
        await waitFor(() =>
            expect(readPlaying()).toEqual([
                { gain: null, pan: null },
                { gain: null, pan: null },
            ])
        );
        expectBaseControls();
        expect(trackStore.value?.tracks[0]).toMatchObject({ gain: 0.8, pan: 0 });

        const firstGain = lane('gain', -6.0206, -3);
        const lastGain = { ...lane('gain', -12, -9), id: 'lane-gain-last' };
        act(() => {
            automationStore.set({ lanes: [firstGain, lastGain] });
            applyAutomation(0);
        });
        expect(vi.mocked(scheduleTrackGain).mock.lastCall?.[1]).toBeCloseTo(10 ** (-12 / 20), 5);
        await waitFor(() =>
            expect(readPlaying()).toEqual([
                { gain: '-12.0 dB', pan: null },
                { gain: '-12.0 dB', pan: null },
            ])
        );

        act(() => {
            automationStore.set({ lanes: [firstGain, { ...lastGain, enabled: false }] });
            applyAutomation(1);
        });
        expect(vi.mocked(scheduleTrackGain).mock.lastCall?.[1]).toBeCloseTo(0.5, 5);
        await waitFor(() =>
            expect(readPlaying()).toEqual([
                { gain: '-6.0 dB', pan: null },
                { gain: '-6.0 dB', pan: null },
            ])
        );
        expectBaseControls();
    });

    it.each([
        { parameterId: 'gain', first: -6, last: -12, base: 0.65, retirement: 'disable' },
        { parameterId: 'pan', first: -0.6, last: 0.4, base: 17, retirement: 'remove' },
    ] as const)(
        'keeps the surviving $parameterId lane when the later winner is disabled, then restores once on $retirement',
        ({ parameterId, first, last, base, retirement }) => {
            const track = normalizeTrack({
                id: TRACK_ID,
                name: 'Playing audio',
                kind: 'audio',
                gain: 0.8,
                pan: 0,
                automationMode: 'read',
            });
            const survivor = lane(parameterId, first, first + 0.2);
            const winner = { ...lane(parameterId, last, last + 0.2), id: `lane-${parameterId}-last` };
            const schedule = vi.mocked(parameterId === 'gain' ? scheduleTrackGain : scheduleTrackPan);
            const engineValue = (value: number): number => {
                if (parameterId === 'gain') {
                    return 10 ** (value / 20);
                }
                return value * 50;
            };
            const sampleRate = 48000;
            const compensationFrames = 2400;
            const landingFrame = 10 * sampleRate + compensationFrames;
            vi.mocked(getCompensationDelay).mockReturnValue(compensationFrames / sampleRate);
            trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID });
            automationStore.set({ lanes: [survivor, winner] });

            applyAutomation(0);

            expect(schedule.mock.calls).toEqual([
                [TRACK_ID, engineValue(first), landingFrame / sampleRate],
                [TRACK_ID, engineValue(last), landingFrame / sampleRate],
            ]);
            expect(trackStore.value?.tracks[0]).toEqual(track);
            schedule.mockClear();
            const disabledWinner = { ...winner, enabled: false };
            automationStore.set({ lanes: [survivor, disabledWinner] });

            applyAutomation(1);

            expect(schedule.mock.calls).toEqual([[TRACK_ID, engineValue(first), landingFrame / sampleRate]]);
            expect(trackStore.value?.tracks[0]).toEqual(track);
            schedule.mockClear();
            const editedTrack = { ...track, [parameterId]: base };
            trackStore.set({ tracks: [editedTrack], selectedTrackId: TRACK_ID });
            const remainingLanes =
                retirement === 'disable' ? [{ ...survivor, enabled: false }, disabledWinner] : [disabledWinner];
            automationStore.set({ lanes: remainingLanes });

            applyAutomation(2);
            applyAutomation(3);

            expect(schedule.mock.calls).toEqual([[TRACK_ID, base, landingFrame / sampleRate]]);
            expect(trackStore.value?.tracks[0]).toEqual(editedTrack);
        }
    );
});
