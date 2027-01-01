import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import {
    getCompensationDelay,
    getTrackPeakLevel,
    scheduleTrackGain,
    scheduleTrackPan,
} from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { MixerPanel } from '#/modules/MixerConsole/presentations/views';
import { InspectorPanel } from '#/modules/TimelineEditor/presentations/views';
import { FADER_MAX_GAIN, faderValueToPosition } from '#/utils/audioLevelLaw';

import { defaultTransportState, transportStore } from '../stores/transportStore';
import { applyAutomation } from '../useCases/scheduling/applyAutomation/applyAutomation';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCurrentTime: () => 10,
    getCompensationDelay: vi.fn(() => 0),
    getTrackPeakLevel: vi.fn(() => 0),
    scheduleTrackGain: vi.fn(),
    scheduleTrackPan: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(() => Promise.resolve()),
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
    vi.mocked(getTrackPeakLevel).mockReturnValue(0);
    vi.mocked(executeAppAction).mockImplementation(() => Promise.resolve());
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
                { gain: '−6.0', pan: 'L30' },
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
                { gain: '−3.0', pan: 'R30' },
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
                { gain: '−12.0', pan: null },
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
                { gain: '−6.0', pan: null },
                { gain: '-6.0 dB', pan: null },
            ])
        );
        expectBaseControls();
    });

    it.each([0.4, -0.4])('reads a set pan of %s, under half a unit off centre, as C on the strip', (pan) => {
        const track = normalizeTrack({
            id: TRACK_ID,
            name: 'Audio',
            kind: 'audio',
            gain: 0.8,
            pan,
            automationMode: 'read',
        });

        act(() => {
            trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID });
            transportStore.set({ ...defaultTransportState, isPlaying: false });
        });

        const view = render(
            <TooltipProvider>
                <MixerPanel />
            </TooltipProvider>
        );
        const strip = within(view.getByTestId(`channel-${TRACK_ID}`));

        expect(strip.getByText('C')).toBeInTheDocument();
        expect(strip.queryByText(/^[LR]0$/)).toBeNull();
    });

    it('shows what plays in the strip numbers and keeps the set values in tooltips and descriptions', async () => {
        const track = normalizeTrack({
            id: TRACK_ID,
            name: 'Playing audio',
            kind: 'audio',
            gain: 0.8,
            pan: 0,
            automationMode: 'read',
        });

        act(() => {
            trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID });
            automationStore.set({ lanes: [lane('gain', -6.0206, -3), lane('pan', -0.6, 0.6)] });
            transportStore.set({ ...defaultTransportState, isPlaying: false });
        });

        const view = render(
            <TooltipProvider>
                <MixerPanel />
            </TooltipProvider>
        );
        const strip = within(view.getByTestId(`channel-${TRACK_ID}`));
        const gainSlider = strip.getByRole('slider', { name: 'Playing audio gain' });
        const panSlider = strip.getByRole('slider', { name: 'Playing audio pan' });

        expect(strip.getByText('−1.9')).toBeInTheDocument();
        expect(strip.getByText('C')).toBeInTheDocument();
        expect(strip.queryByTitle(/^Base /)).toBeNull();
        expect(gainSlider).not.toHaveAccessibleDescription();
        expect(panSlider).not.toHaveAccessibleDescription();
        expect(strip.queryAllByTestId('automation-sign')).toHaveLength(0);

        /** What could move a number: its own classes and those of the two boxes around it. */
        const placeOf = (number: HTMLElement) => [
            number.className,
            number.parentElement?.className,
            number.parentElement?.parentElement?.className,
        ];
        const gainAtRest = placeOf(strip.getByText('−1.9'));
        const panAtRest = placeOf(strip.getByText('C'));

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            applyAutomation(0);
        });
        await waitFor(() => expect(strip.getByLabelText('Playing gain').textContent).toBe('−6.0'));
        await waitFor(() => expect(strip.getByLabelText('Playing pan').textContent).toBe('L30'));

        expect(strip.queryByText('−1.9')).toBeNull();
        // The only text naming a base value is the one a screen reader gets.
        expect(strip.queryByText(/Base (gain|pan)/, { ignore: '.sr-only' })).toBeNull();
        expect(strip.getByLabelText('Playing gain')).toHaveAttribute(
            'title',
            'Base gain −1.9 dB. The line on the fader shows the automated level.'
        );
        expect(strip.getByLabelText('Playing pan')).toHaveAttribute(
            'title',
            'Base pan C. The ring on the knob shows the automated pan.'
        );
        expect(gainSlider).toHaveAccessibleDescription(
            'Automation drives this gain. Base gain −1.9 dB. The line on the fader shows the automated level.'
        );
        expect(panSlider).toHaveAccessibleDescription(
            'Automation drives this pan. Base pan C. The ring on the knob shows the automated pan.'
        );
        expect(strip.getAllByTestId('automation-sign')).toHaveLength(2);
        // The sign is out of the flow and nothing else changes, so a driven number stands where it did.
        expect(placeOf(strip.getByLabelText('Playing gain'))).toEqual(gainAtRest);
        expect(placeOf(strip.getByLabelText('Playing pan'))).toEqual(panAtRest);
        for (const sign of strip.getAllByTestId('automation-sign')) {
            expect(sign).toHaveClass(
                'absolute',
                'size-1.5',
                'text-automation-sign',
                'in-data-selected:text-automation-sign-selected'
            );
        }

        const faderTrack = gainSlider.querySelector<HTMLElement>('[data-role="fader-track"]');
        if (!faderTrack) {
            throw new Error('The gain fader has no track to drag on');
        }
        vi.spyOn(faderTrack, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 40, 100));
        fireEvent.pointerDown(gainSlider, { button: 0, pointerId: 1, clientY: 100 });

        expect(strip.getByText('−∞')).toHaveAttribute(
            'title',
            'Base gain −∞ dB. The line on the fader shows the automated level.'
        );
        expect(strip.queryByLabelText('Playing gain')).toBeNull();

        fireEvent.pointerUp(gainSlider, { pointerId: 1 });
        await waitFor(() => expect(strip.getByLabelText('Playing gain').textContent).toBe('−6.0'));

        fireEvent.pointerDown(panSlider, { button: 0, pointerId: 2, clientY: 100 });
        fireEvent.pointerMove(panSlider, { pointerId: 2, clientY: 70 });

        expect(strip.getByText('R20')).toHaveAttribute(
            'title',
            'Base pan R20. The ring on the knob shows the automated pan.'
        );
        expect(strip.queryByLabelText('Playing pan')).toBeNull();

        fireEvent.pointerUp(panSlider, { pointerId: 2 });
        await waitFor(() => expect(strip.getByLabelText('Playing pan').textContent).toBe('L30'));

        vi.mocked(getTrackPeakLevel).mockReturnValue(1.5);
        await waitFor(() => expect(strip.getByText(/^\+3\.5/)).toBeInTheDocument());

        expect(strip.queryByLabelText('Playing gain')).toBeNull();
        expect(gainSlider).toHaveAccessibleDescription(
            'Automation drives this gain. Base gain −1.9 dB. The line on the fader shows the automated level.'
        );
        expect(strip.getAllByTestId('automation-sign')).toHaveLength(2);

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: false });
        });

        expect(gainSlider).not.toHaveAccessibleDescription();
        expect(panSlider).not.toHaveAccessibleDescription();
        expect(strip.queryByTitle(/^Base /)).toBeNull();
        expect(strip.queryAllByTestId('automation-sign')).toHaveLength(0);
    });

    it('draws the playing gain on the fader and the playing pan on the knob arc, only while driven', async () => {
        const track = normalizeTrack({
            id: TRACK_ID,
            name: 'Playing audio',
            kind: 'audio',
            gain: 0.8,
            pan: 0,
            automationMode: 'read',
        });

        act(() => {
            trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID });
            automationStore.set({ lanes: [lane('gain', -6.0206, -3), lane('pan', -0.6, 0.6)] });
            transportStore.set({ ...defaultTransportState, isPlaying: false });
        });
        const view = render(
            <TooltipProvider>
                <MixerPanel />
            </TooltipProvider>
        );
        const strip = within(view.getByTestId(`channel-${TRACK_ID}`));
        const gainSlider = strip.getByRole('slider', { name: 'Playing audio gain' });
        const panSlider = strip.getByRole('slider', { name: 'Playing audio pan' });
        const line = gainSlider.querySelector<HTMLElement>('[data-role="fader-driven"]');
        const cap = gainSlider.querySelector<HTMLElement>('[data-role="fader-cap"]');
        const well = panSlider.querySelector<HTMLElement>('[data-knob-well]');
        const pointer = well?.querySelector<HTMLElement>('[style*="rotate"]');
        if (!line || !cap || !well || !pointer) {
            throw new Error('The strip is missing a part of its fader or pan knob');
        }
        const linePercent = (): number => Number.parseFloat(line.style.bottom);
        const faderPercent = (gain: number): number => faderValueToPosition(gain, 0, FADER_MAX_GAIN, 'gain') * 100;
        const appliedGain = (): number => vi.mocked(scheduleTrackGain).mock.lastCall?.[1] ?? Number.NaN;
        const drivenArc = (): string => well.style.getPropertyValue('--knob-driven-arc');
        const capAtSetValue = cap.style.bottom;

        expect(line).not.toBeVisible();
        expect(drivenArc()).toBe('');
        expect(well.style.background).toContain('var(--knob-driven-arc,');

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            applyAutomation(0);
        });
        await waitFor(() => expect(line).toBeVisible());
        await waitFor(() =>
            expect(drivenArc()).toContain('var(--mixer-track-mark) 54deg, var(--mixer-track-mark) 135deg')
        );

        expect(linePercent()).toBeCloseTo(faderPercent(appliedGain()), 3);
        expect(linePercent()).not.toBeCloseTo(faderPercent(track.gain), 0);
        expect(line).toHaveAttribute('aria-hidden', 'true');
        expect(cap.style.bottom).toBe(capAtSetValue);
        expect(pointer.style.transform).toBe('rotate(0deg)');
        expect(gainSlider).toHaveAttribute('aria-valuenow', '0.8');
        expect(panSlider).toHaveAttribute('aria-valuenow', '0');

        await act(() => applyAutomation(4));
        await waitFor(() => expect(strip.getByLabelText('Playing gain').textContent).toBe('−3.0'));
        await waitFor(() => expect(strip.getByLabelText('Playing pan').textContent).toBe('R30'));

        expect(linePercent()).toBeCloseTo(faderPercent(appliedGain()), 3);
        expect(drivenArc()).toContain('var(--mixer-track-mark) 135deg, var(--mixer-track-mark) 216deg');

        // A drag renders the knob for its new set value, under an arc that stays on the playing one.
        fireEvent.pointerDown(panSlider, { button: 0, pointerId: 2, clientY: 100 });
        fireEvent.pointerMove(panSlider, { pointerId: 2, clientY: 130 });

        expect(panSlider).toHaveAttribute('aria-valuenow', '-20');
        expect(drivenArc()).toContain('var(--mixer-track-mark) 135deg, var(--mixer-track-mark) 216deg');

        fireEvent.pointerUp(panSlider, { pointerId: 2 });
        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: false });
        });

        expect(line).not.toBeVisible();
        expect(drivenArc()).toBe('');
    });

    it('keeps the set value on the strip while a key steps it, across the commit of each repeat', async () => {
        const track = normalizeTrack({
            id: TRACK_ID,
            name: 'Playing audio',
            kind: 'audio',
            gain: 0.8,
            pan: 0,
            automationMode: 'read',
        });
        const write = (change: { gain: number } | { pan: number }): void => {
            trackStore.set({ tracks: [{ ...track, ...change }], selectedTrackId: TRACK_ID });
        };
        vi.mocked(executeAppAction).mockImplementation((action) => {
            if (action.type === 'setTrackGain') {
                if (action.payload.gain === undefined) {
                    throw new Error('The fader key step wrote no linear gain');
                }
                write({ gain: action.payload.gain });
            }
            if (action.type === 'setTrackPan') {
                write({ pan: action.payload.pan });
            }
            return Promise.resolve();
        });
        const commitLands = (count: number) =>
            act(() => vi.waitFor(() => expect(executeAppAction).toHaveBeenCalledTimes(count)));

        act(() => {
            trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID });
            automationStore.set({ lanes: [lane('gain', -6.0206, -3), lane('pan', -0.6, 0.6)] });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            applyAutomation(0);
        });
        const view = render(
            <TooltipProvider>
                <MixerPanel />
            </TooltipProvider>
        );
        const strip = within(view.getByTestId(`channel-${TRACK_ID}`));
        const gainSlider = strip.getByRole('slider', { name: 'Playing audio gain' });
        const panSlider = strip.getByRole('slider', { name: 'Playing audio pan' });
        const playing = (parameter: 'gain' | 'pan') =>
            strip.queryByLabelText(`Playing ${parameter}`)?.textContent ?? null;
        await waitFor(() => expect(playing('gain')).toBe('−6.0'));
        await waitFor(() => expect(playing('pan')).toBe('L30'));

        fireEvent.keyDown(gainSlider, { key: 'ArrowUp' });
        expect(executeAppAction).not.toHaveBeenCalled();
        expect(strip.getByText('−1.8')).toBeInTheDocument();
        expect(playing('gain')).toBeNull();

        fireEvent.keyDown(gainSlider, { key: 'ArrowUp', repeat: true });
        fireEvent.keyUp(gainSlider, { key: 'Shift' });
        expect(executeAppAction).not.toHaveBeenCalled();
        expect(strip.getByText('−1.7')).toBeInTheDocument();
        expect(playing('gain')).toBeNull();

        fireEvent.keyUp(gainSlider, { key: 'ArrowUp' });
        await commitLands(1);
        expect(playing('gain')).toBe('−6.0');

        fireEvent.keyDown(panSlider, { key: 'End' });
        expect(executeAppAction).toHaveBeenCalledTimes(1);
        expect(strip.getByText('R50')).toBeInTheDocument();
        expect(playing('pan')).toBeNull();

        fireEvent.blur(panSlider);
        await commitLands(2);
        expect(playing('pan')).toBe('L30');
    });

    it('marks nothing on a strip that leaves Read for Touch while playing', async () => {
        const track = normalizeTrack({
            id: TRACK_ID,
            name: 'Playing audio',
            kind: 'audio',
            gain: 0.8,
            pan: 0,
            automationMode: 'read',
        });

        act(() => {
            trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID });
            automationStore.set({ lanes: [lane('gain', -6.0206, -3), lane('pan', -0.6, 0.6)] });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            applyAutomation(0);
        });
        const view = render(
            <TooltipProvider>
                <MixerPanel />
            </TooltipProvider>
        );
        const strip = within(view.getByTestId(`channel-${TRACK_ID}`));
        await waitFor(() => expect(strip.getAllByTestId('automation-sign')).toHaveLength(2));

        // No tick follows, so the values applied under Read are still on record.
        act(() => {
            trackStore.set({ tracks: [{ ...track, automationMode: 'touch' }], selectedTrackId: TRACK_ID });
        });

        expect(strip.queryAllByTestId('automation-sign')).toHaveLength(0);
        expect(strip.queryByTitle(/^Base /)).toBeNull();
        expect(strip.getByRole('slider', { name: 'Playing audio gain' })).not.toHaveAccessibleDescription();
        expect(strip.getByRole('slider', { name: 'Playing audio pan' })).not.toHaveAccessibleDescription();
        expect(strip.queryByLabelText('Playing gain')).toBeNull();
        expect(strip.queryByLabelText('Playing pan')).toBeNull();
        expect(strip.getByText('−1.9')).toBeInTheDocument();
        expect(strip.getByText('C')).toBeInTheDocument();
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
