import { act, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { TRACK_MIDI_FX_PARAMETERS } from '#/utils/trackMidiFx/trackMidiFxDevice';

import { TrackMidiFxSection } from '../TrackMidiFxSection';

import type { Track, MidiFx } from '../../../../models/TrackViewTypes';

const mocks = vi.hoisted(() => ({
    updateMidiFxParam: vi.fn(() => true),
    executeUserAppAction: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    updateMidiFxParam: mocks.updateMidiFxParam,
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

vi.mock('#/components/daw/RotaryKnob', () => ({
    RotaryKnob: ({
        value,
        defaultValue,
        onChange,
        'aria-label': ariaLabel,
    }: {
        value: number;
        defaultValue?: number;
        onChange: (v: number, isTransient?: boolean) => void;
        'aria-label'?: string;
    }) => (
        <div data-testid="knob-wrapper">
            <button
                aria-label={ariaLabel}
                data-testid="knob"
                data-value={value}
                data-default-value={defaultValue}
                onClick={() => onChange(0.5)}
                onDoubleClick={() => onChange(defaultValue ?? 50)}
            >
                knob
            </button>
            <button
                aria-label={ariaLabel ? `${ariaLabel} transient` : 'transient'}
                data-testid="knob-transient"
                onClick={() => onChange(0.75, true)}
            >
                drag
            </button>
        </div>
    ),
}));

vi.mock('lucide-react', () => ({
    Power: (props: { className?: string }) => <span data-testid="icon-power" className={props.className} />,
    Trash2: () => <span data-testid="icon-trash" />,
    Settings2: () => <span data-testid="icon-settings" />,
}));

const makeTrack = (midiFx: MidiFx[], kind: Track['kind'] = 'midi'): Track => ({
    id: 'track-1',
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
            expect(screen.getByRole('button', { name })).toBeInTheDocument();
        }
        expect(screen.getByRole('combobox', { name: 'Lead Arp 1 mode' })).toBeInTheDocument();
    });

    it('distinguishes repeated instances of the same MIDI effect', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx, { ...arpFx, id: 'fx-arp-second' }])} />);

        expect(screen.getByRole('button', { name: 'Arpeggiator 1 rate' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Arpeggiator 2 rate' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator 1' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove Arpeggiator 1' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator 2' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove Arpeggiator 2' })).toBeInTheDocument();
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
        const knob = screen.getByTestId('knob');
        expect(knob.getAttribute('data-value')).toBe('0.25');

        fireEvent.click(screen.getByTestId('knob-transient'));
        expect(mocks.updateMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx-arp',
            paramId: 'rate',
            value: 0.75,
            transient: true,
        });
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(knob.getAttribute('data-value')).toBe('0.75');

        fireEvent.click(knob);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-arp', paramId: 'rate', value: 0.5 },
        });
        await act(async () => {
            await Promise.resolve();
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
        await act(async () => {
            await Promise.resolve();
        });
    });

    it('should default and update the velocity scale and offset knobs', async () => {
        render(<TrackMidiFxSection track={makeTrack([velocityFx])} />);
        const knobs = screen.getAllByTestId('knob');
        expect(knobs[0]?.getAttribute('data-value')).toBe('1');
        expect(knobs[1]?.getAttribute('data-value')).toBe('0');
        fireEvent.click(knobs[0] as HTMLElement);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-vel', paramId: 'scale', value: 0.5 },
        });
        fireEvent.click(knobs[1] as HTMLElement);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-vel', paramId: 'offset', value: 0.5 },
        });
        await act(async () => {
            await Promise.resolve();
        });
    });

    it('should default and update the probability chance and seed knobs', async () => {
        render(<TrackMidiFxSection track={makeTrack([probabilityFx])} />);
        const [chanceKnob, seedKnob] = screen.getAllByTestId('knob');
        expect(chanceKnob?.getAttribute('data-value')).toBe('100');
        expect(seedKnob?.getAttribute('data-value')).toBe('12345');
        fireEvent.click(chanceKnob as HTMLElement);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-prob', paramId: 'chance', value: 0.5 },
        });
        fireEvent.click(seedKnob as HTMLElement);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateMidiFxParam',
            payload: { trackId: 'track-1', fxId: 'fx-prob', paramId: 'seed', value: 0.5 },
        });
        await act(async () => {
            await Promise.resolve();
        });
    });

    it('should show the seed the engine plays for a stored zero, which it clamps to the minimum', () => {
        const zeroSeed: MidiFx = { ...probabilityFx, parameterValues: { seed: 0 } };
        render(<TrackMidiFxSection track={makeTrack([zeroSeed])} />);
        expect(screen.getAllByTestId('knob')[1]?.getAttribute('data-value')).toBe('1');
    });

    it('should show a stored chance of zero, not the default', () => {
        const never: MidiFx = { ...probabilityFx, parameterValues: { chance: 0 } };
        render(<TrackMidiFxSection track={makeTrack([never])} />);
        expect(screen.getAllByTestId('knob')[0]?.getAttribute('data-value')).toBe('0');
    });

    it('should honour existing arp parameter values over defaults', () => {
        const configured: MidiFx = { ...arpFx, parameterValues: { rate: 0.75, mode: 2 } };
        render(<TrackMidiFxSection track={makeTrack([configured])} />);
        expect(screen.getByTestId('knob').getAttribute('data-value')).toBe('0.75');
        expect(screen.getByRole('combobox')).toHaveValue('2');
    });

    it('passes TRACK_MIDI_FX_PARAMETERS fallback as defaultValue and resets to fallback on double-click', async () => {
        render(
            <TrackMidiFxSection
                track={makeTrack([
                    { ...arpFx, parameterValues: { rate: 0.9 } },
                    { ...velocityFx, parameterValues: { scale: 1.8, offset: 24 } },
                    { ...probabilityFx, parameterValues: { chance: 40, seed: 999 } },
                ])}
            />
        );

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
            const knob = screen.getByRole('button', { name: label });
            expect(knob.getAttribute('data-default-value')).toBe(String(fallback));
            fireEvent.doubleClick(knob);
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'updateMidiFxParam',
                payload: { trackId: 'track-1', fxId, paramId, value: fallback },
            });
        }
        await act(async () => {
            await Promise.resolve();
        });
    });

    it('restores AudioEngine and display value when a transient drag commit is refused silently', async () => {
        const track = makeTrack([arpFx]);
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        mocks.executeUserAppAction.mockResolvedValue(undefined);

        render(<TrackMidiFxSection track={track} />);
        const knob = screen.getByTestId('knob');
        expect(knob.getAttribute('data-value')).toBe('0.25');

        fireEvent.click(screen.getByTestId('knob-transient'));
        expect(knob.getAttribute('data-value')).toBe('0.75');

        mocks.updateMidiFxParam.mockClear();
        fireEvent.click(knob);
        await act(async () => {
            await Promise.resolve();
        });

        expect(mocks.updateMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx-arp',
            paramId: 'rate',
            value: 0.25,
            transient: true,
        });
        expect(knob.getAttribute('data-value')).toBe('0.25');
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
            fireEvent.click(screen.getByTestId('knob-transient'));
            mocks.updateMidiFxParam.mockClear();

            fireEvent.click(screen.getByTestId('knob'));
            unmount();

            await act(async () => {
                deferred.reject(new Error('AppActionNotDispatchedError'));
                await Promise.resolve();
                await Promise.resolve();
            });

            expect(rejections).toEqual([]);
            expect(errorSpy).toHaveBeenCalled();
            expect(mocks.updateMidiFxParam).toHaveBeenCalledWith({
                trackId: 'track-1',
                fxId: 'fx-arp',
                paramId: 'rate',
                value: 0.375,
                transient: true,
            });
        } finally {
            process.off('unhandledRejection', onUnhandledRejection);
        }
    });

    it('restores AudioEngine on unmount if a transient drag never released', () => {
        const track = makeTrack([{ ...arpFx, parameterValues: { rate: 0.375 } }]);
        const { unmount } = render(<TrackMidiFxSection track={track} />);

        fireEvent.click(screen.getByTestId('knob-transient'));
        mocks.updateMidiFxParam.mockClear();

        unmount();

        expect(mocks.updateMidiFxParam).toHaveBeenCalledWith({
            trackId: 'track-1',
            fxId: 'fx-arp',
            paramId: 'rate',
            value: 0.375,
            transient: true,
        });
    });
});
