import { type ReactElement } from 'react';

import { render as renderWithTestingLibrary, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { TrackMidiFxSection } from '../TrackMidiFxSection';

import type { Track, MidiFx } from '../../../../models/TrackViewTypes';

const mockAddMidiFx = vi.fn<(trackId: string, type: string, name: string) => void>();
const mockRemoveMidiFx = vi.fn<(trackId: string, fxId: string) => void>();
const mockBypassMidiFx = vi.fn<(trackId: string, fxId: string, bypassed: boolean) => void>();
const mockUpdateMidiFxParam = vi.fn<(trackId: string, fxId: string, paramId: string, value: number) => void>();

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        addMidiFx: (trackId: string, type: string, name: string): void => {
            mockAddMidiFx(trackId, type, name);
        },
        removeMidiFx: (trackId: string, fxId: string): void => {
            mockRemoveMidiFx(trackId, fxId);
        },
        bypassMidiFx: (trackId: string, fxId: string, bypassed: boolean): void => {
            mockBypassMidiFx(trackId, fxId, bypassed);
        },
        updateMidiFxParam: (trackId: string, fxId: string, paramId: string, value: number): void => {
            mockUpdateMidiFxParam(trackId, fxId, paramId, value);
        },
    };
});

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
        onChange,
        'aria-label': ariaLabel,
    }: {
        value: number;
        onChange: (v: number) => void;
        'aria-label'?: string;
    }) => (
        <button aria-label={ariaLabel} data-testid="knob" data-value={value} onClick={() => onChange(0.5)}>
            knob
        </button>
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

const render = (ui: ReactElement) => renderWithTestingLibrary(ui, { wrapper: TooltipProvider });

describe('TrackMidiFxSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render null for a non-midi track', () => {
        const { container } = render(<TrackMidiFxSection track={makeTrack([], 'audio')} />);
        expect(container).toBeEmptyDOMElement();
    });

    it('should render the MIDI FX header for a midi track', () => {
        render(<TrackMidiFxSection track={makeTrack([])} />);
        expect(screen.getByText('MIDI FX')).toBeInTheDocument();
    });

    it('should add an arpeggiator when + ARP is clicked', () => {
        render(<TrackMidiFxSection track={makeTrack([])} />);
        fireEvent.click(screen.getByRole('button', { name: '+ ARP' }));
        expect(mockAddMidiFx).toHaveBeenCalledWith('track-1', 'arp', 'Arpeggiator');
    });

    it('should add a velocity fx when + VEL is clicked', () => {
        render(<TrackMidiFxSection track={makeTrack([])} />);
        fireEvent.click(screen.getByRole('button', { name: '+ VEL' }));
        expect(mockAddMidiFx).toHaveBeenCalledWith('track-1', 'velocity', 'Velocity');
    });

    it('should add a probability fx when + PROB is clicked', () => {
        render(<TrackMidiFxSection track={makeTrack([])} />);
        fireEvent.click(screen.getByRole('button', { name: '+ PROB' }));
        expect(mockAddMidiFx).toHaveBeenCalledWith('track-1', 'probability', 'Probability');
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
    });

    it('distinguishes repeated instances of the same MIDI effect', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx, { ...arpFx, id: 'fx-arp-second' }])} />);

        expect(screen.getByRole('button', { name: 'Arpeggiator 1 rate' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Arpeggiator 2 rate' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator 1' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Bypass Arpeggiator 2' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('combobox', { name: 'Arpeggiator 1 mode' })).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Arpeggiator 2 mode' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Remove Arpeggiator 2' }));
        expect(mockRemoveMidiFx).toHaveBeenCalledWith('track-1', 'fx-arp-second');

        fireEvent.change(screen.getByRole('combobox', { name: 'Arpeggiator 2 mode' }), { target: { value: '3' } });
        expect(mockUpdateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx-arp-second', 'mode', 3);
    });

    it.each(['Bypass Arpeggiator 1', 'Remove Arpeggiator 1'])('names the %s action', (name) => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);

        expect(screen.getByRole('button', { name })).toBeInTheDocument();
    });

    it('names the arpeggiator mode selector', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);

        expect(screen.getByRole('combobox', { name: 'Arpeggiator 1 mode' })).toBe(screen.getByLabelText('Mode'));
    });

    it('should toggle bypass with the inverse of the current state', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);
        const bypassButton = screen.getByRole('button', { name: 'Bypass Arpeggiator 1', pressed: false });
        fireEvent.click(bypassButton);
        expect(mockBypassMidiFx).toHaveBeenCalledWith('track-1', 'fx-arp', true);
    });

    it('should toggle bypass on for an already-bypassed fx', () => {
        render(<TrackMidiFxSection track={makeTrack([probabilityFx])} />);
        const bypassButton = screen.getByRole('button', { name: 'Bypass Probability 1', pressed: true });
        fireEvent.click(bypassButton);
        expect(mockBypassMidiFx).toHaveBeenCalledWith('track-1', 'fx-prob', false);
    });

    it('should remove the fx when the trash button is clicked', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);
        const removeButton = screen.getByRole('button', { name: 'Remove Arpeggiator 1' });
        fireEvent.click(removeButton);
        expect(mockRemoveMidiFx).toHaveBeenCalledWith('track-1', 'fx-arp');
    });

    it('should apply reduced opacity to a bypassed fx card', () => {
        render(<TrackMidiFxSection track={makeTrack([probabilityFx])} />);
        expect(screen.getByText('Probability').closest('.opacity-50')).not.toBeNull();
    });

    it('should default the arp rate knob and update it on change', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);
        const knob = screen.getByTestId('knob');
        expect(knob.getAttribute('data-value')).toBe('0.25');
        fireEvent.click(knob);
        expect(mockUpdateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx-arp', 'rate', 0.5);
    });

    it('should update the arp mode from the select', () => {
        render(<TrackMidiFxSection track={makeTrack([arpFx])} />);
        const select = screen.getByRole('combobox');
        expect((select as HTMLSelectElement).value).toBe('0');
        fireEvent.change(select, { target: { value: '3' } });
        expect(mockUpdateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx-arp', 'mode', 3);
    });

    it('should default and update the velocity scale and offset knobs', () => {
        render(<TrackMidiFxSection track={makeTrack([velocityFx])} />);
        const knobs = screen.getAllByTestId('knob');
        expect(knobs[0]?.getAttribute('data-value')).toBe('1');
        expect(knobs[1]?.getAttribute('data-value')).toBe('0');
        fireEvent.click(knobs[0] as HTMLElement);
        expect(mockUpdateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx-vel', 'scale', 0.5);
        fireEvent.click(knobs[1] as HTMLElement);
        expect(mockUpdateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx-vel', 'offset', 0.5);
    });

    it('should default and update the probability chance and seed knobs', () => {
        render(<TrackMidiFxSection track={makeTrack([probabilityFx])} />);
        const [chanceKnob, seedKnob] = screen.getAllByTestId('knob');
        expect(chanceKnob?.getAttribute('data-value')).toBe('100');
        expect(seedKnob?.getAttribute('data-value')).toBe('12345');
        fireEvent.click(chanceKnob as HTMLElement);
        expect(mockUpdateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx-prob', 'chance', 0.5);
        fireEvent.click(seedKnob as HTMLElement);
        expect(mockUpdateMidiFxParam).toHaveBeenCalledWith('track-1', 'fx-prob', 'seed', 0.5);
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
});
