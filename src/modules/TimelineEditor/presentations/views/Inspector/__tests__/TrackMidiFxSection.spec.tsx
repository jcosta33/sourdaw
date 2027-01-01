import { type ReactElement } from 'react';

import { act, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { TRACK_MIDI_FX_PARAMETERS } from '#/utils/trackMidiFx/trackMidiFxDevice';

import { renderWithOpenRows as renderWithTestingLibrary } from '../../../../__tests__/foldRows';
import { TrackMidiFxSection } from '../TrackMidiFxSection';

import type { Track, MidiFx } from '../../../../models/TrackViewTypes';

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

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({ title, actions }: { title?: string; actions?: React.ReactNode }) => (
        <div data-testid="header-band">
            <span>{title}</span>
            {actions ? <div data-testid="header-actions">{actions}</div> : null}
        </div>
    ),
}));

vi.mock('lucide-react', () => ({
    Power: (props: { className?: string }) => <span data-testid="icon-power" className={props.className} />,
    Trash2: () => <span data-testid="icon-trash" />,
    Settings2: () => <span data-testid="icon-settings" />,
    ChevronDown: () => <span />,
    ChevronRight: () => <span />,
}));

const makeTrack = (midiFx: MidiFx[], kind: Track['kind'] = 'midi', id = 'track-1'): Track => ({
    id,
    name: 'Test Track',
    kind,
    muted: false,
    soloed: false,
    armed: false,
    gain: 1,
    pan: 0,
    color: '#ff0000',
    clips: [],
    devices: [],
    midiFx,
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

const arpFx: MidiFx = { id: 'fx-arp', name: 'Arpeggiator', type: 'arp', bypassed: false, parameterValues: {} };
const velocityFx: MidiFx = { id: 'fx-vel', name: 'Velocity', type: 'velocity', bypassed: false, parameterValues: {} };
const probabilityFx: MidiFx = {
    id: 'fx-prob',
    name: 'Probability',
    type: 'probability',
    bypassed: true,
    parameterValues: {},
};

const render = (ui: ReactElement) => renderWithTestingLibrary(ui, { wrapper: TooltipProvider });

describe('TrackMidiFxSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.executeUserAppAction.mockImplementation(() => Promise.resolve());
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('should render null for a non-midi track', () => {
        const { container } = render(<TrackMidiFxSection track={makeTrack([], 'audio')} />);
        expect(container).toBeEmptyDOMElement();
    });

    it('should render the MIDI FX header for a midi track', () => {
        render(<TrackMidiFxSection track={makeTrack([])} />);
        expect(screen.getByText('MIDI FX')).toBeInTheDocument();
    });

    it('should dispatch addMidiFx for an arpeggiator when + ARP is clicked', () => {
        render(<TrackMidiFxSection track={makeTrack([])} />);
        fireEvent.click(screen.getByRole('button', { name: '+ ARP' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'addMidiFx',
            payload: { trackId: 'track-1', fxType: 'arp', name: 'Arpeggiator' },
        });
    });

    it('should dispatch addMidiFx for a velocity fx when + VEL is clicked', () => {
        render(<TrackMidiFxSection track={makeTrack([])} />);
        fireEvent.click(screen.getByRole('button', { name: '+ VEL' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'addMidiFx',
            payload: { trackId: 'track-1', fxType: 'velocity', name: 'Velocity' },
        });
    });

    it('should dispatch addMidiFx for a probability fx when + PROB is clicked', () => {
        render(<TrackMidiFxSection track={makeTrack([])} />);
        fireEvent.click(screen.getByRole('button', { name: '+ PROB' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'addMidiFx',
            payload: { trackId: 'track-1', fxType: 'probability', name: 'Probability' },
        });
    });

    it('should render each midi fx name', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx, velocityFx])} />);
        expect(screen.getByText('Arpeggiator')).toBeInTheDocument();
        expect(screen.getByText('Velocity')).toBeInTheDocument();
    });

    it('qualifies MIDI effect parameter names with their device names and positions', () => {
        render(
            <TrackMidiFxSection
                track={makeTrack([
                    { ...arpFx, name: 'Lead Arp' },
                    { ...velocityFx, name: 'Lead Velocity' },
                    { ...probabilityFx, name: 'Lead Probability' },
                ])}
            />
        );

        for (const name of [
            'Lead Arp 1 rate',
            'Lead Velocity 2 scale',
            'Lead Velocity 2 offset',
            'Lead Probability 3 seed',
        ]) {
            expect(screen.getByRole('slider', { name })).toBeInTheDocument();
        }
        expect(screen.getByRole('combobox', { name: 'Lead Arp 1 mode' })).toBeInTheDocument();
    });

    it('distinguishes repeated instances of the same MIDI effect', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx, { ...arpFx, id: 'fx-arp-second' }])} />);

        expect(screen.getAllByText('Arpeggiator')).toHaveLength(2);
        expect(screen.getByRole('slider', { name: 'Arpeggiator 1 rate' })).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Arpeggiator 2 rate' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator, MIDI effect 1' })).toHaveAttribute(
            'aria-pressed',
            'false'
        );
        expect(screen.getByRole('button', { name: 'Remove Arpeggiator, MIDI effect 1' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator, MIDI effect 2' })).toHaveAttribute(
            'aria-pressed',
            'false'
        );
        expect(screen.getByRole('button', { name: 'Remove Arpeggiator, MIDI effect 2' })).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Arpeggiator 1 mode' })).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Arpeggiator 2 mode' })).toBeInTheDocument();
    });

    it('uses chain positions in mixed MIDI effect chains, updates on reorder, and removes the targeted effect', () => {
        const secondArp: MidiFx = { ...arpFx, id: 'fx-arp-second' };
        const { rerender } = render(<TrackMidiFxSection track={makeTrack([arpFx, velocityFx, secondArp])} />);

        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator, MIDI effect 1' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Velocity' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator, MIDI effect 3' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Remove Arpeggiator, MIDI effect 3' }));
        expect(mocks.executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'removeMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx-arp-second' },
        });

        rerender(<TrackMidiFxSection track={makeTrack([velocityFx, arpFx, secondArp])} />);
        expect(screen.getByRole('button', { name: 'Bypass Velocity' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator, MIDI effect 2' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator, MIDI effect 3' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Bypass Arpeggiator, MIDI effect 1' })).not.toBeInTheDocument();
    });

    it('labels the mode selector through its visible label', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);

        expect(screen.getByRole('combobox', { name: 'Arpeggiator 1 mode' })).toBe(screen.getByLabelText('Mode'));
    });

    it('should toggle bypass with the inverse of the current state', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);
        const bypassButton = screen.getByRole('button', { name: 'Bypass Arpeggiator' });
        expect(bypassButton).toHaveAttribute('aria-pressed', 'false');
        fireEvent.click(bypassButton);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'bypassMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx-arp', bypassed: true },
        });
    });

    it('should toggle bypass on for an already-bypassed fx', () => {
        render(<TrackMidiFxSection track={makeTrack([probabilityFx])} />);
        const bypassButton = screen.getByRole('button', { name: 'Enable Probability' });
        expect(bypassButton).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(bypassButton);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'bypassMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx-prob', bypassed: false },
        });
    });

    it('should remove the fx when the trash button is clicked', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);
        const removeButton = screen.getByRole('button', { name: 'Remove Arpeggiator' });
        fireEvent.click(removeButton);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'removeMidiFx',
            payload: { trackId: 'track-1', fxId: 'fx-arp' },
        });
    });

    it('should apply reduced opacity to a bypassed fx card', () => {
        render(<TrackMidiFxSection track={makeTrack([probabilityFx])} />);
        expect(screen.getByText('Probability').closest('.opacity-50')).not.toBeNull();
    });

    it('should default the arp rate knob, preview transiently, and dispatch on commit', async () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);
        const rateSlider = screen.getByRole('slider', { name: 'Arpeggiator 1 rate' });
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx-arp',
            paramId: 'rate',
            value: 0.375,
        });
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.375');

        fireEvent.pointerUp(rateSlider, { pointerId: 1 });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-arp', paramId: 'rate', value: 0.375 },
        });
        await vi.waitFor(() => {
            expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');
        });
    });

    it('should update the arp mode from the select', async () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);
        const select = screen.getByRole('combobox', { name: 'Arpeggiator 1 mode' });
        expect((select as HTMLSelectElement).value).toBe('0');
        fireEvent.change(select, { target: { value: '3' } });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-arp', paramId: 'mode', value: 3 },
        });
        await vi.waitFor(() => {
            expect(select).toHaveValue('0');
        });
    });

    it('should default and update the velocity scale and offset knobs', async () => {
        render(<TrackMidiFxSection track={makeTrack([velocityFx])} />);
        const scaleSlider = screen.getByRole('slider', { name: 'Velocity 1 scale' });
        const offsetSlider = screen.getByRole('slider', { name: 'Velocity 1 offset' });
        expect(scaleSlider).toHaveAttribute('aria-valuenow', '1');
        expect(offsetSlider).toHaveAttribute('aria-valuenow', '0');

        fireEvent.keyDown(scaleSlider, { key: 'ArrowRight' });
        fireEvent.keyUp(scaleSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-vel', paramId: 'scale', value: 1.05 },
        });
        fireEvent.keyDown(offsetSlider, { key: 'ArrowRight' });
        fireEvent.keyUp(offsetSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-vel', paramId: 'offset', value: 1 },
        });
        await vi.waitFor(() => {
            expect(scaleSlider).toHaveAttribute('aria-valuenow', '1');
            expect(offsetSlider).toHaveAttribute('aria-valuenow', '0');
        });
    });

    it('supports step and fineStep keyboard increments on arp rate and velocity offset', async () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx, velocityFx])} />);
        const rateSlider = screen.getByRole('slider', { name: 'Arpeggiator 1 rate' });
        const offsetSlider = screen.getByRole('slider', { name: 'Velocity 2 offset' });

        fireEvent.keyDown(rateSlider, { key: 'ArrowRight' });
        fireEvent.keyUp(rateSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-arp', paramId: 'rate', value: 0.375 },
        });

        fireEvent.keyDown(rateSlider, { key: 'ArrowRight', shiftKey: true });
        fireEvent.keyUp(rateSlider, { key: 'ArrowRight', shiftKey: true });
        expect(mocks.executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-arp', paramId: 'rate', value: 0.4 },
        });

        fireEvent.keyDown(offsetSlider, { key: 'ArrowRight' });
        fireEvent.keyUp(offsetSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-vel', paramId: 'offset', value: 1 },
        });
        await vi.waitFor(() => {
            expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');
            expect(offsetSlider).toHaveAttribute('aria-valuenow', '0');
        });
    });

    it('should default and update the probability chance and seed knobs', async () => {
        render(<TrackMidiFxSection track={makeTrack([probabilityFx])} />);
        const chanceSlider = screen.getByRole('slider', { name: 'Probability 1 chance' });
        const seedSlider = screen.getByRole('slider', { name: 'Probability 1 seed' });
        expect(chanceSlider).toHaveAttribute('aria-valuenow', '100');
        expect(seedSlider).toHaveAttribute('aria-valuenow', '12345');

        fireEvent.keyDown(chanceSlider, { key: 'ArrowLeft' });
        fireEvent.keyUp(chanceSlider, { key: 'ArrowLeft' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-prob', paramId: 'chance', value: 99 },
        });
        fireEvent.keyDown(seedSlider, { key: 'ArrowRight' });
        fireEvent.keyUp(seedSlider, { key: 'ArrowRight' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-prob', paramId: 'seed', value: 12346 },
        });
        await vi.waitFor(() => {
            expect(chanceSlider).toHaveAttribute('aria-valuenow', '100');
            expect(seedSlider).toHaveAttribute('aria-valuenow', '12345');
        });
    });

    it('should show the seed the engine plays for a stored zero, which it clamps to the minimum', () => {
        const zeroSeed: MidiFx = { ...probabilityFx, parameterValues: { seed: 0 } };
        render(<TrackMidiFxSection track={makeTrack([zeroSeed])} />);
        expect(screen.getByRole('slider', { name: 'Probability 1 seed' })).toHaveAttribute('aria-valuenow', '1');
    });

    it('should show a stored chance of zero, not the default', () => {
        const never: MidiFx = { ...probabilityFx, parameterValues: { chance: 0 } };
        render(<TrackMidiFxSection track={makeTrack([never])} />);
        expect(screen.getByRole('slider', { name: 'Probability 1 chance' })).toHaveAttribute('aria-valuenow', '0');
    });

    it('should honour existing arp parameter values over defaults', () => {
        const configured: MidiFx = { ...arpFx, parameterValues: { rate: 0.75, mode: 2 } };
        render(<TrackMidiFxSection track={makeTrack([configured])} />);
        expect(screen.getByRole('slider', { name: 'Arpeggiator 1 rate' })).toHaveAttribute('aria-valuenow', '0.75');
        expect(screen.getByRole('combobox')).toHaveValue('2');
    });

    it('passes TRACK_MIDI_FX_PARAMETERS fallback as defaultValue and resets to fallback on double-click', async () => {
        const { rerender } = render(
            <TrackMidiFxSection
                track={makeTrack([
                    { ...arpFx, parameterValues: { rate: 0.9 } },
                    { ...velocityFx, parameterValues: { scale: 1.8, offset: 0 } },
                    { ...probabilityFx, parameterValues: { chance: 40, seed: 999 } },
                ])}
            />
        );

        const offsetSlider = screen.getByRole('slider', { name: 'Velocity 2 offset' });
        fireEvent.keyDown(offsetSlider, { key: 'ArrowRight' });
        fireEvent.keyUp(offsetSlider, { key: 'ArrowRight' });
        rerender(
            <TrackMidiFxSection
                track={makeTrack([
                    { ...arpFx, parameterValues: { rate: 0.9 } },
                    { ...velocityFx, parameterValues: { scale: 1.8, offset: 1 } },
                    { ...probabilityFx, parameterValues: { chance: 40, seed: 999 } },
                ])}
            />
        );
        mocks.executeUserAppAction.mockClear();

        const expectedDefaults = [
            {
                label: 'Arpeggiator 1 rate',
                fxId: arpFx.id,
                paramId: 'rate',
                fallback: TRACK_MIDI_FX_PARAMETERS.arp.rate.fallback,
            },
            {
                label: 'Velocity 2 scale',
                fxId: velocityFx.id,
                paramId: 'scale',
                fallback: TRACK_MIDI_FX_PARAMETERS.velocity.scale.fallback,
            },
            {
                label: 'Velocity 2 offset',
                fxId: velocityFx.id,
                paramId: 'offset',
                fallback: TRACK_MIDI_FX_PARAMETERS.velocity.offset.fallback,
            },
            {
                label: 'Probability 3 chance',
                fxId: probabilityFx.id,
                paramId: 'chance',
                fallback: TRACK_MIDI_FX_PARAMETERS.probability.chance.fallback,
            },
            {
                label: 'Probability 3 seed',
                fxId: probabilityFx.id,
                paramId: 'seed',
                fallback: TRACK_MIDI_FX_PARAMETERS.probability.seed.fallback,
            },
        ];

        for (const { label, fxId, paramId, fallback } of expectedDefaults) {
            const knob = screen.getByRole('slider', { name: label });
            fireEvent.doubleClick(knob);
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'updateMidiFxParam',
                payload: { trackId: 'track-1', fxId, paramId, value: fallback },
            });
        }
        await vi.waitFor(() => {
            expect(screen.getByRole('slider', { name: 'Arpeggiator 1 rate' })).toHaveAttribute('aria-valuenow', '0.9');
            expect(screen.getByRole('slider', { name: 'Probability 3 seed' })).toHaveAttribute('aria-valuenow', '999');
        });
    });

    it('restores AudioEngine and display value when a transient drag commit is refused silently', async () => {
        const track = makeTrack([arpFx]);
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        mocks.executeUserAppAction.mockResolvedValue(undefined);

        render(<TrackMidiFxSection track={track} />);
        const rateSlider = screen.getByRole('slider', { name: 'Arpeggiator 1 rate' });
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.375');

        mocks.previewMidiFxParam.mockClear();
        fireEvent.pointerUp(rateSlider, { pointerId: 1 });
        await vi.waitFor(() => {
            expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
                trackId: 'track-1',
                fxId: 'fx-arp',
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

        const track = makeTrack([{ ...arpFx, parameterValues: { rate: 0.375 } }]);
        const rejections: unknown[] = [];
        const onUnhandledRejection = (reason: unknown): void => {
            rejections.push(reason);
        };
        process.on('unhandledRejection', onUnhandledRejection);

        try {
            const { unmount } = render(<TrackMidiFxSection track={track} />);
            const rateSlider = screen.getByRole('slider', { name: 'Arpeggiator 1 rate' });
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
                    fxId: 'fx-arp',
                    paramId: 'rate',
                    value: 0.375,
                });
            });
            expect(rejections).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandledRejection);
        }
    });

    it('restores AudioEngine on unmount if a transient drag never released', () => {
        const track = makeTrack([{ ...arpFx, parameterValues: { rate: 0.375 } }]);
        const { unmount } = render(<TrackMidiFxSection track={track} />);
        const rateSlider = screen.getByRole('slider', { name: 'Arpeggiator 1 rate' });

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
        mocks.previewMidiFxParam.mockClear();

        unmount();

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx-arp',
            paramId: 'rate',
            value: 0.375,
        });
    });

    it('cancels a transient drag without committing and isolates drafts when switching tracks mid-drag', () => {
        const track1 = makeTrack([{ ...arpFx, parameterValues: { rate: 0.5 } }], 'midi', 'track-1');
        const track2 = makeTrack([{ ...arpFx, parameterValues: { rate: 0.875 } }], 'midi', 'track-2');
        const audioTrack = makeTrack([], 'audio', 'track-3');

        const { rerender } = render(<TrackMidiFxSection track={track1} />);
        const track1Slider = screen.getByRole('slider', { name: 'Arpeggiator 1 rate' });

        fireEvent.pointerDown(track1Slider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(track1Slider, { pointerId: 1, clientY: 75 });
        expect(track1Slider).toHaveAttribute('aria-valuenow', '0.625');
        mocks.previewMidiFxParam.mockClear();
        mocks.executeUserAppAction.mockClear();

        rerender(<TrackMidiFxSection track={track2} />);

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx-arp',
            paramId: 'rate',
            value: 0.5,
        });

        const track2Slider = screen.getByRole('slider', { name: 'Arpeggiator 1 rate' });
        expect(track2Slider).toHaveAttribute('aria-valuenow', '0.875');

        // Switching back to track1 without dragging on track2 must not show the cancelled draft
        rerender(<TrackMidiFxSection track={track1} />);
        expect(screen.getByRole('slider', { name: 'Arpeggiator 1 rate' })).toHaveAttribute('aria-valuenow', '0.5');

        rerender(<TrackMidiFxSection track={track2} />);
        const track2SliderAgain = screen.getByRole('slider', { name: 'Arpeggiator 1 rate' });
        fireEvent.pointerDown(track2SliderAgain, { button: 0, pointerId: 2, clientY: 100 });
        fireEvent.pointerMove(track2SliderAgain, { pointerId: 2, clientY: 125 });
        expect(track2SliderAgain).toHaveAttribute('aria-valuenow', '0.75');
        mocks.previewMidiFxParam.mockClear();
        mocks.executeUserAppAction.mockClear();

        rerender(<TrackMidiFxSection track={audioTrack} />);

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.previewMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-2',
            fxId: 'fx-arp',
            paramId: 'rate',
            value: 0.875,
        });
    });

    it('restores AudioEngine when a transient drag commit is superseded by a keyboard edit and both are refused', async () => {
        const deferred1 = Promise.withResolvers<void>();
        const deferred2 = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockReturnValueOnce(deferred1.promise).mockReturnValueOnce(deferred2.promise);

        const track = makeTrack([arpFx]);
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });

        render(<TrackMidiFxSection track={track} />);
        const rateSlider = screen.getByRole('slider', { name: 'Arpeggiator 1 rate' });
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
                fxId: 'fx-arp',
                paramId: 'rate',
                value: 0.25,
            });
        });
    });
});
