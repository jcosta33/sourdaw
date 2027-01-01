import { act, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { createAppActionCommittedError } from '#/modules/Command/useCases';

import { MidiFxSection } from '../MidiFxSection';

import type { Track } from '../../../../models/TrackViewTypes';

const mocks = vi.hoisted(() => ({
    previewMidiFxParam: vi.fn(() => true),
    executeUserAppAction: vi.fn(() => Promise.resolve()),
    notifyUser: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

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

    it('opens the parameter editor from the row menu', () => {
        render(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [{ id: 'fx1', name: 'Arpeggiator', type: 'arp', bypassed: false, parameterValues: {} }],
                })}
            />
        );

        fireEvent.contextMenu(screen.getByRole('button', { name: 'Arpeggiator' }));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Edit Parameters' }));

        expect(screen.getByRole('slider', { name: /Arpeggiator 1 rate/i })).toBeInTheDocument();
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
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
        fireEvent.keyUp(rateSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: {
                trackId: 'track-1',
                fxId: 'fx1',
                paramId: 'rate',
                value: 0.375,
            },
        });
        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx1',
            paramId: 'rate',
            value: 0.375,
        });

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

        fireEvent.click(screen.getByRole('button', { name: 'Velocity' }));

        const scaleSlider = screen.getByRole('slider', { name: /Velocity 1 scale/i });
        expect(scaleSlider).toHaveAttribute('aria-valuenow', '1');

        const offsetSlider = screen.getByRole('slider', { name: /Velocity 1 offset/i });
        expect(offsetSlider).toHaveAttribute('aria-valuenow', '0');

        fireEvent.keyDown(scaleSlider, { key: 'ArrowRight' });
        fireEvent.keyUp(scaleSlider, { key: 'ArrowRight' });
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
        fireEvent.keyUp(offsetSlider, { key: 'ArrowRight' });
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

        fireEvent.click(screen.getByRole('button', { name: 'Probability' }));

        const chanceSlider = screen.getByRole('slider', { name: /Probability 1 chance/i });
        expect(chanceSlider).toHaveAttribute('aria-valuenow', '100');

        const seedSlider = screen.getByRole('slider', { name: /Probability 1 seed/i });
        expect(seedSlider).toHaveAttribute('aria-valuenow', '12345');

        fireEvent.keyDown(chanceSlider, { key: 'ArrowLeft' });
        fireEvent.keyUp(chanceSlider, { key: 'ArrowLeft' });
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
        fireEvent.keyUp(seedSlider, { key: 'ArrowRight' });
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

        const row = screen.getByRole('button', { name: 'Arpeggiator' });
        expect(row).toHaveAccessibleDescription('MIDI effect');

        fireEvent.contextMenu(row);
        fireEvent.click(screen.getByRole('menuitem', { name: 'Bypass' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'bypassMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true },
        });

        mocks.executeUserAppAction.mockClear();
        fireEvent.doubleClick(row);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'bypassMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1', bypassed: true },
        });

        fireEvent.contextMenu(row);
        fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'removeMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx1' },
        });
    });

    it.each([
        {
            entry: 'Remove',
            when: 'before the commit',
            failure: new Error('The storage refused the write.'),
            message: 'The MIDI effect could not be removed from the project.',
            level: 'error',
        },
        {
            entry: 'Remove',
            when: 'after the commit',
            failure: createAppActionCommittedError({ actionType: 'removeMidiFx', cause: new Error('receipt') }),
            message: 'The MIDI effect was removed from the project, but completion needs attention.',
            level: 'warning',
        },
        {
            entry: 'Bypass',
            when: 'before the commit',
            failure: new Error('The storage refused the write.'),
            message: 'The MIDI effect bypass could not be changed in the project.',
            level: 'error',
        },
        {
            entry: 'Bypass',
            when: 'after the commit',
            failure: createAppActionCommittedError({ actionType: 'bypassMidiFx', cause: new Error('receipt') }),
            message: 'The MIDI effect bypass was changed in the project, but completion needs attention.',
            level: 'warning',
        },
    ])('tells the person when $entry fails $when', async ({ entry, failure, message, level }) => {
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        mocks.executeUserAppAction.mockRejectedValue(failure);
        render(
            <MidiFxSection
                track={makeTrack({
                    midiFx: [{ id: 'fx1', name: 'Arpeggiator', type: 'arp', bypassed: false, parameterValues: {} }],
                })}
            />
        );

        fireEvent.contextMenu(screen.getByRole('button', { name: 'Arpeggiator' }));
        fireEvent.click(screen.getByRole('menuitem', { name: entry }));

        await vi.waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(message, level);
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

        expect(screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 1' })).toHaveAccessibleDescription(
            'MIDI effect'
        );
        expect(screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 2' })).toHaveAccessibleDescription(
            'MIDI effect Bypassed'
        );
        expect(screen.getAllByText('Arpeggiator')).toHaveLength(2);

        fireEvent.contextMenu(screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 1' }));
        expect(screen.getByRole('menu', { name: 'Arpeggiator, MIDI effect 1 actions' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Bypass' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeInTheDocument();
        fireEvent.keyDown(document, { key: 'Escape' });

        fireEvent.contextMenu(screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 2' }));
        expect(screen.getByRole('menu', { name: 'Arpeggiator, MIDI effect 2 actions' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Enable' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeInTheDocument();
        fireEvent.keyDown(document, { key: 'Escape' });

        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 1' }));
        expect(screen.getByRole('slider', { name: /Arpeggiator 1 rate/i })).toHaveAttribute('aria-valuenow', '0.25');

        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 2' }));
        expect(screen.getByRole('slider', { name: /Arpeggiator 2 rate/i })).toHaveAttribute('aria-valuenow', '0.5');
    });

    it('uses chain positions in mixed MIDI effect chains, names parameter popovers, and updates on reorder', () => {
        const arp1 = { id: 'fx1', name: 'Arpeggiator', type: 'arp' as const, bypassed: false, parameterValues: {} };
        const vel = { id: 'fx2', name: 'Velocity', type: 'velocity' as const, bypassed: false, parameterValues: {} };
        const arp2 = { id: 'fx3', name: 'Arpeggiator', type: 'arp' as const, bypassed: false, parameterValues: {} };

        const { rerender } = render(<MidiFxSection track={makeTrack({ midiFx: [arp1, vel, arp2] })} />);

        const firstArp = screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 1' });
        const velocity = screen.getByRole('button', { name: 'Velocity' });
        const thirdArp = screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 3' });
        expect(firstArp).toBeInTheDocument();
        expect(velocity).toBeInTheDocument();
        expect(thirdArp).toBeInTheDocument();
        expect(firstArp.getAttribute('title')).toMatch(/^Arpeggiator, MIDI effect 1 — /);
        expect(thirdArp.getAttribute('title')).toMatch(/^Arpeggiator, MIDI effect 3 — /);

        fireEvent.click(firstArp);
        expect(screen.getByRole('dialog', { name: 'Arpeggiator, MIDI effect 1 parameters' })).toBeInTheDocument();
        fireEvent.keyDown(document, { key: 'Escape' });

        fireEvent.click(thirdArp);
        expect(screen.getByRole('dialog', { name: 'Arpeggiator, MIDI effect 3 parameters' })).toBeInTheDocument();
        fireEvent.keyDown(document, { key: 'Escape' });

        fireEvent.contextMenu(thirdArp);
        fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
        expect(mocks.executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'removeMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx3' },
        });

        rerender(<MidiFxSection track={makeTrack({ midiFx: [vel, arp1, arp2] })} />);
        expect(screen.getByRole('button', { name: 'Velocity' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 2' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Arpeggiator, MIDI effect 3' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Arpeggiator, MIDI effect 1' })).not.toBeInTheDocument();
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
        fireEvent.keyUp(rateSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(2);
        mocks.previewMidiFxParam.mockClear();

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
