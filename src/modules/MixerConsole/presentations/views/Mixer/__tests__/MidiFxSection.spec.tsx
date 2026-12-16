import { act, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';

import { MidiFxSection } from '../MidiFxSection';

import type { Track } from '../../../../models/TrackViewTypes';

const mocks = vi.hoisted(() => ({
    previewMidiFxParam: vi.fn(() => true),
    executeUserAppAction: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    previewMidiFxParam: mocks.previewMidiFxParam,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));

const baseTrack: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'midi',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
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
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

const makeTrack = (overrides: Partial<Track> = {}): Track => ({ ...baseTrack, ...overrides });

describe('MidiFxSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.executeUserAppAction.mockImplementation(() => Promise.resolve());
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('renders nothing for a non-midi track', () => {
        const { container } = render(<MidiFxSection track={makeTrack({ kind: 'audio' })} />);

        expect(container).toBeEmptyDOMElement();
    });

    it('lists the names of the fx already on a midi track', () => {
        render(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [
                        { id: 'fx1', name: 'Arp One', type: 'arp', bypassed: false, parameterValues: {} },
                        { id: 'fx2', name: 'Vel Curve', type: 'velocity', bypassed: false, parameterValues: {} },
                    ],
                })}
            />
        );

        expect(screen.getByText(/Arp One/)).toBeInTheDocument();
        expect(screen.getByText(/Vel Curve/)).toBeInTheDocument();
    });

    it('shows the add-fx choices only after the add button is clicked', () => {
        render(<MidiFxSection track={makeTrack()} />);

        expect(screen.queryByText('+ Arpeggiator')).not.toBeInTheDocument();

        fireEvent.click(screen.getByText('+ add fx'));

        expect(screen.getByText('+ Arpeggiator')).toBeInTheDocument();
        expect(screen.getByText('+ Velocity')).toBeInTheDocument();
        expect(screen.getByText('+ Probability')).toBeInTheDocument();
    });

    it('dispatches addMidiFx with the track id, type, and label for the chosen fx', () => {
        render(<MidiFxSection track={makeTrack({ id: 'track-9' })} />);
        fireEvent.click(screen.getByText('+ add fx'));

        fireEvent.click(screen.getByText('+ Velocity'));

        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'addMidiFx',
            payload: { trackId: 'track-9', fxType: 'velocity', name: 'Velocity' },
        });
    });

    it('closes the add-fx choices after a choice is made', () => {
        render(<MidiFxSection track={makeTrack()} />);
        fireEvent.click(screen.getByText('+ add fx'));

        fireEvent.click(screen.getByText('+ Probability'));

        expect(screen.queryByText('+ Probability')).not.toBeInTheDocument();
        expect(screen.getByText('+ add fx')).toBeInTheDocument();
    });

    it('closes the add-fx choices on cancel without dispatching addMidiFx', () => {
        render(<MidiFxSection track={makeTrack()} />);
        fireEvent.click(screen.getByText('+ add fx'));

        fireEvent.click(screen.getByText('cancel'));

        expect(screen.queryByText('+ Arpeggiator')).not.toBeInTheDocument();
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('opens arpeggiator editor and dispatches committed params via executeUserAppAction', async () => {
        render(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [
                        {
                            id: 'fx1',
                            name: 'Arpeggiator',
                            type: 'arp',
                            bypassed: false,
                            parameterValues: { rate: 0.25, mode: 0 },
                        },
                    ],
                })}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));

        const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');

        const modeCombobox = screen.getByRole('combobox', { name: /Arpeggiator 1 mode/i });
        expect(modeCombobox).toHaveValue('0');

        fireEvent.keyDown(rateSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.375,
            },
        });
        expect(mocks.previewMidiFxParam).not.toHaveBeenCalled();

        fireEvent.change(modeCombobox, { target: { value: '3' } });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'mode',
                value: 3,
            },
        });
        await vi.waitFor(() => {
            expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');
            expect(modeCombobox).toHaveValue('0');
        });
    });

    it('previews knob drags transiently and commits once on release', async () => {
        render(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [
                        {
                            id: 'fx1',
                            name: 'Arpeggiator',
                            type: 'arp',
                            bypassed: false,
                            parameterValues: { rate: 0.25, mode: 0 },
                        },
                    ],
                })}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });

        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx1',
            paramId: 'rate',
            value: 0.375,
        });
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.375');

        fireEvent.pointerUp(rateSlider, { pointerId: 1 });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx1', paramId: 'rate', value: 0.375 },
        });
        await vi.waitFor(() => {
            expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');
        });
    });

    it('velocity editor supports scale and offset parameter adjustments', async () => {
        render(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [
                        {
                            id: 'fx2',
                            name: 'Velocity',
                            type: 'velocity',
                            bypassed: false,
                            parameterValues: { scale: 1, offset: 0 },
                        },
                    ],
                })}
            />
        );

        fireEvent.click(screen.getByText('♪ Velocity'));

        const scaleSlider = screen.getByRole('slider', { name: /Velocity 1 scale/i });
        expect(scaleSlider).toHaveAttribute('aria-valuenow', '1');

        const offsetSlider = screen.getByRole('slider', { name: /Velocity 1 offset/i });
        expect(offsetSlider).toHaveAttribute('aria-valuenow', '0');

        fireEvent.keyDown(scaleSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx2',
                paramId: 'scale',
                value: 1.05,
            },
        });

        fireEvent.keyDown(offsetSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx2',
                paramId: 'offset',
                value: 1,
            },
        });
        await vi.waitFor(() => {
            expect(scaleSlider).toHaveAttribute('aria-valuenow', '1');
            expect(offsetSlider).toHaveAttribute('aria-valuenow', '0');
        });
    });

    it('probability editor supports chance and seed adjustments with clamping and defaults', async () => {
        const { rerender } = render(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [
                        {
                            id: 'fx3',
                            name: 'Probability',
                            type: 'probability',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                })}
            />
        );

        fireEvent.click(screen.getByText('♪ Probability'));

        const chanceSlider = screen.getByRole('slider', { name: /Probability 1 chance/i });
        expect(chanceSlider).toHaveAttribute('aria-valuenow', '100');

        const seedSlider = screen.getByRole('slider', { name: /Probability 1 seed/i });
        expect(seedSlider).toHaveAttribute('aria-valuenow', '12345');

        fireEvent.keyDown(chanceSlider, { key: 'ArrowLeft' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx3',
                paramId: 'chance',
                value: 99,
            },
        });

        fireEvent.keyDown(seedSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx3',
                paramId: 'seed',
                value: 12346,
            },
        });

        await vi.waitFor(() => {
            expect(chanceSlider).toHaveAttribute('aria-valuenow', '100');
            expect(seedSlider).toHaveAttribute('aria-valuenow', '12345');
        });

        rerender(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [
                        {
                            id: 'fx3',
                            name: 'Probability',
                            type: 'probability',
                            bypassed: false,
                            parameterValues: { chance: 0, seed: 0 },
                        },
                    ],
                })}
            />
        );

        expect(screen.getByRole('slider', { name: /Probability 1 chance/i })).toHaveAttribute('aria-valuenow', '0');
        expect(screen.getByRole('slider', { name: /Probability 1 seed/i })).toHaveAttribute('aria-valuenow', '1');
    });

    it('bypass, double-click bypass, and remove dispatch executeUserAppAction appropriately', () => {
        render(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [
                        {
                            id: 'fx1',
                            name: 'Arpeggiator',
                            type: 'arp',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                })}
            />
        );

        const bypassButton = screen.getByRole('button', { name: /Bypass Arpeggiator/i });
        expect(bypassButton).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(bypassButton);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'bypassMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true },
        });

        mocks.executeUserAppAction.mockClear();
        fireEvent.doubleClick(screen.getByText('♪ Arpeggiator'));
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'bypassMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true },
        });

        const removeButton = screen.getByRole('button', { name: /Remove Arpeggiator/i });
        fireEvent.click(removeButton);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'removeMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1' },
        });
    });

    it('renders unique labels for multiple FX with the same name', () => {
        render(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [
                        {
                            id: 'fx1',
                            name: 'Arpeggiator',
                            type: 'arp',
                            bypassed: false,
                            parameterValues: { rate: 0.25 },
                        },
                        { id: 'fx2', name: 'Arpeggiator', type: 'arp', bypassed: true, parameterValues: { rate: 0.5 } },
                    ],
                })}
            />
        );

        expect(screen.getByRole('button', { name: 'Arpeggiator 1' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator 1' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove Arpeggiator 1' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Arpeggiator 2' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Enable Arpeggiator 2' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove Arpeggiator 2' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator 1' }));
        expect(screen.getByRole('slider', { name: /Arpeggiator 1 rate/i })).toHaveAttribute('aria-valuenow', '0.25');

        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator 2' }));
        expect(screen.getByRole('slider', { name: /Arpeggiator 2 rate/i })).toHaveAttribute('aria-valuenow', '0.5');
    });

    it('restores AudioEngine and display value when a transient drag commit is refused silently', async () => {
        const track = makeTrack({
            midiFx: [
                {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        mocks.executeUserAppAction.mockResolvedValue(undefined);

        render(<MidiFxSection track={track} />);
        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
        expect(mocks.previewMidiFxParam).toHaveBeenLastCalledWith({
            trackId: 'track-1',
            fxId: 'fx1',
            paramId: 'rate',
            value: 0.375,
        });

        mocks.previewMidiFxParam.mockClear();
        fireEvent.pointerUp(rateSlider, { pointerId: 1 });
        await vi.waitFor(() => {
            expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.25,
            });
            expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');
        });
    });

    it('catches non-conflict rejection after unmount without unhandled rejection and restores AudioEngine', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const deferred = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockReturnValue(deferred.promise);

        const track = makeTrack({
            midiFx: [
                {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: false,
                    parameterValues: { rate: 0.5 },
                },
            ],
        });

        const rejections: unknown[] = [];
        const onUnhandledRejection = (reason: unknown): void => {
            rejections.push(reason);
        };
        process.on('unhandledRejection', onUnhandledRejection);

        try {
            const { unmount } = render(<MidiFxSection track={track} />);
            fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
            const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });

            fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
            fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
            mocks.previewMidiFxParam.mockClear();

            fireEvent.pointerUp(rateSlider, { pointerId: 1 });
            unmount();

            deferred.reject(new Error('AppActionNotDispatchedError'));
            await vi.waitFor(() => {
                expect(errorSpy).toHaveBeenCalled();
                expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
                    trackId: 'track-1',
                    fxId: 'fx1',
                    paramId: 'rate',
                    value: 0.5,
                });
            });
            expect(rejections).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandledRejection);
        }
    });

    it('restores AudioEngine on unmount if a transient drag never released', () => {
        const track = makeTrack({
            midiFx: [
                {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: false,
                    parameterValues: { rate: 0.5 },
                },
            ],
        });

        const { unmount } = render(<MidiFxSection track={track} />);
        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
        mocks.previewMidiFxParam.mockClear();

        unmount();

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx1',
            paramId: 'rate',
            value: 0.5,
        });
    });

    it('cancels a transient drag and restores AudioEngine when the popover closes mid-drag', () => {
        const track = makeTrack({
            midiFx: [
                {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: false,
                    parameterValues: { rate: 0.5 },
                },
            ],
        });

        render(<MidiFxSection track={track} />);
        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.625');
        mocks.previewMidiFxParam.mockClear();

        fireEvent.keyDown(rateSlider, { key: 'Escape' });

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx1',
            paramId: 'rate',
            value: 0.5,
        });

        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        expect(screen.getByRole('slider', { name: /Arpeggiator 1 rate/i })).toHaveAttribute('aria-valuenow', '0.5');
    });

    it('cancels a transient drag and restores AudioEngine when the FX is removed mid-drag', () => {
        const track = makeTrack({
            midiFx: [
                {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: false,
                    parameterValues: { rate: 0.5 },
                },
            ],
        });

        const { rerender } = render(<MidiFxSection track={track} />);
        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
        mocks.previewMidiFxParam.mockClear();

        rerender(<MidiFxSection track={makeTrack({ midiFx: [] })} />);

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx1',
            paramId: 'rate',
            value: 0.5,
        });
    });

    it('restores AudioEngine when a transient drag commit is superseded by a keyboard edit and both are refused', async () => {
        const deferred1 = Promise.withResolvers<void>();
        const deferred2 = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockReturnValueOnce(deferred1.promise).mockReturnValueOnce(deferred2.promise);

        const track = makeTrack({
            midiFx: [
                {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });

        render(<MidiFxSection track={track} />);
        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.375');
        mocks.previewMidiFxParam.mockClear();

        fireEvent.pointerUp(rateSlider, { pointerId: 1 });
        fireEvent.keyDown(rateSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(2);

        await act(async () => {
            deferred1.resolve();
            await deferred1.promise;
        });

        // Superseded commit must not roll back or clear draft while deferred2 is still in flight
        expect(mocks.previewMidiFxParam).not.toHaveBeenCalled();
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.5');

        deferred2.resolve();
        await vi.waitFor(() => {
            expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');
            expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.25,
            });
        });
    });

    it('cancels a transient drag without committing and clears drafts when switching tracks and back', () => {
        const track1 = makeTrack({
            id: 'track-1',
            midiFx: [
                {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: false,
                    parameterValues: { rate: 0.5 },
                },
            ],
        });
        const track2 = makeTrack({
            id: 'track-2',
            midiFx: [
                {
                    id: 'fx1',
                    name: 'Arpeggiator',
                    type: 'arp',
                    bypassed: false,
                    parameterValues: { rate: 0.875 },
                },
            ],
        });

        const { rerender } = render(<MidiFxSection track={track1} />);
        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        const track1Slider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });

        fireEvent.pointerDown(track1Slider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(track1Slider, { pointerId: 1, clientY: 75 });
        expect(track1Slider).toHaveAttribute('aria-valuenow', '0.625');
        mocks.previewMidiFxParam.mockClear();
        mocks.executeUserAppAction.mockClear();

        rerender(<MidiFxSection track={track2} />);

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx1',
            paramId: 'rate',
            value: 0.5,
        });
        expect(screen.getByRole('slider', { name: /Arpeggiator 1 rate/i })).toHaveAttribute('aria-valuenow', '0.875');

        rerender(<MidiFxSection track={track1} />);
        expect(screen.getByRole('slider', { name: /Arpeggiator 1 rate/i })).toHaveAttribute('aria-valuenow', '0.5');
    });
});
