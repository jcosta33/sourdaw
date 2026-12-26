import { render, screen, within, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createDefaultPatch } from '../../../models/LevainPatch';
import { sendMicParamToEngine } from '../../../useCases/levainParamBridge/sendMicParamToEngine';
import { setLevainParamWithAudio } from '../../../useCases/levainParamBridge/setLevainParamWithAudio';
import { setMacroWithAudio } from '../../../useCases/levainParamBridge/setMacroWithAudio';
import { loadInstrument } from '../../../useCases/loadPreset';
import { selectLevainArticulation } from '../../../useCases/selectLevainArticulation';
import { setLevainPanelUiLevel } from '../../../useCases/setLevainPanelUiLevel';
import { LevainPanel } from '../LevainPanel';

// Mutable state the mocked store returns, keyed by deviceId. Tests tweak it
// before rendering. LevainPanel reads an instances map keyed by deviceId.
type PanelState = Record<string, unknown>;
let panelState: PanelState;

// Per-index mic state the patch persists. The Stage card labels and truncates
// this from `loadedMicPositions`; the underlying entry's own `type` here is
// irrelevant to what renders — only its index and volume/pan/enabled survive.
function basePatchMicPositions(): unknown[] {
    return [
        {
            type: 'close',
            name: 'Close',
            volume: 0.8,
            pan: 0,
            delayMs: 0,
            enabled: true,
            stereoWidth: 1,
            phaseInvert: false,
        },
        {
            type: 'decca-tree',
            name: 'Decca Tree',
            volume: 0.6,
            pan: 0,
            delayMs: 0,
            enabled: true,
            stereoWidth: 1,
            phaseInvert: false,
        },
        {
            type: 'room',
            name: 'Room',
            volume: 0.3,
            pan: 0,
            delayMs: 0,
            enabled: false,
            stereoWidth: 1,
            phaseInvert: false,
        },
    ];
}

function baseState(): PanelState {
    const defaultPatch = createDefaultPatch('violin-1');
    return {
        patch: {
            instrumentId: 'violin-1',
            instrumentFamily: 'Strings',
            articulations: defaultPatch.articulations,
            currentArticulation: defaultPatch.currentArticulation,
            expression: {},
            legato: { enabled: false },
            humanize: { amount: 0 },
            micPositions: basePatchMicPositions(),
            macros: defaultPatch.macros,
            macroLabels: defaultPatch.macroLabels,
            masterGain: 0.8,
            releaseTriggers: { enabled: false, dynamicScale: false },
        },
        uiLevel: 6,
        engineReady: true,
        sampleLoadProgress: null,
        sampleLoadError: null,
        activeVoices: 0,
        peakL: 0,
        peakR: 0,
        currentArticulationDisplay: 'Long',
        loadedMicPositions: null,
    };
}

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(() => ({ 'test-device': panelState, 'other-device': panelState })),
}));

vi.mock('../../../stores/levainStore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../stores/levainStore')>()),
    defaultLevainState: { patch: { instrumentId: 'violin-1' } },
    levainStore: { name: 'levainStore', value: null },
    setCurrentArticulation: vi.fn(),
    updateMicPosition: vi.fn(),
}));

vi.mock('../../../useCases/setLevainPanelUiLevel', () => ({ setLevainPanelUiLevel: vi.fn() }));

vi.mock('../../../useCases/selectLevainArticulation', () => ({ selectLevainArticulation: vi.fn() }));

vi.mock('../../../useCases/loadPreset', () => ({
    loadInstrument: vi.fn(),
}));

vi.mock('../../../useCases/levainParamBridge/setMacroWithAudio', () => ({
    setMacroWithAudio: vi.fn(),
}));

vi.mock('../../../useCases/levainParamBridge/setLevainParamWithAudio', () => ({
    setLevainParamWithAudio: vi.fn(),
}));

vi.mock('../../../useCases/levainParamBridge/sendMicParamToEngine', () => ({
    sendMicParamToEngine: vi.fn(),
}));

vi.mock('#/components/daw/DawReadoutRow', () => ({
    DawReadoutRow: ({ label, value }: any) => (
        <div data-testid="readout-row">
            <span>{label}</span>
            <span>{value}</span>
        </div>
    ),
}));

vi.mock('../../components/ArticulationList', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../components/ArticulationList')>()),
    ArticulationList: () => <div data-testid="articulation-list">Articulation List</div>,
}));

vi.mock('../../components/ExpressionPanel', () => ({
    ExpressionPanel: () => <div data-testid="expression-panel">Expression Panel</div>,
}));

vi.mock('../../components/HumanizePanel', () => ({
    HumanizePanel: () => <div data-testid="humanize-panel">Humanize Panel</div>,
}));

vi.mock('../../components/LegatoTuning', () => ({
    LegatoTuning: () => <div data-testid="legato-tuning">Legato Tuning</div>,
}));

// MicBlendSlider itself is NOT mocked here: the acceptance behaviour under
// test — which mic rows render, their labels, and which index a change
// writes to — lives inside that component, driven by the `micPositions`
// array LevainPanel computes from `loadedMicPositions`.
vi.mock('#/components/daw/DawPluginToggle', () => ({
    DawPluginToggle: ({ children, onClick, pressed }: any) => (
        <button type="button" data-testid="mic-toggle" data-pressed={pressed} onClick={onClick}>
            {children}
        </button>
    ),
}));

vi.mock('#/components/daw/Fader', () => ({
    Fader: ({ value, onChange, ...rest }: any) => (
        <input
            type="range"
            data-testid="fader"
            aria-label={rest['aria-label']}
            value={value}
            onChange={(e: any) => onChange(Number(e.target.value))}
        />
    ),
}));

function openSection(section: string): void {
    fireEvent.change(screen.getByRole('combobox', { name: 'Levain section' }), { target: { value: section } });
}

describe('LevainPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        panelState = baseState();
    });

    it('opens a keyboard-focusable section and connects the Dynamics tails control', () => {
        render(<LevainPanel deviceId="test-device" />);
        openSection('Output');
        const output = screen.getByRole('region', { name: 'Output' });
        expect(output.tabIndex).toBe(0);
        output.focus();
        expect(output).toHaveFocus();

        const dynamicTails = within(output).getByRole('button', { name: 'Dynamic tails' });
        expect(dynamicTails).toBeEnabled();
        dynamicTails.focus();
        expect(dynamicTails).toHaveFocus();
        fireEvent.click(dynamicTails);
        expect(setLevainParamWithAudio).toHaveBeenCalledWith('test-device', 'releaseTriggers', {
            enabled: false,
            dynamicScale: true,
        });
    });

    it('exposes the active instrument and its family filter through the browser', () => {
        render(<LevainPanel deviceId="test-device" />);
        fireEvent.click(screen.getByRole('button', { name: 'Browse instruments' }));
        const group = screen.getByRole('radiogroup', { name: /family/i });
        expect(within(group).getByRole('radio', { name: 'All', checked: true })).toBeInTheDocument();
        const active = screen.getByRole('button', { name: /^Solo Violin/ });
        expect(active).toHaveAttribute('aria-current', 'true');
        expect(active).toHaveAttribute('aria-pressed', 'true');
    });

    it('keeps engine and sample load status accessible without inventing voice telemetry', () => {
        render(<LevainPanel deviceId="test-device" />);
        const engine = screen.getByRole('status', { name: 'Engine ready' });
        expect(engine).toHaveTextContent('Ready');
        expect(engine).toHaveAttribute('aria-live', 'polite');
        expect(screen.getByRole('status', { name: 'Samples' })).toHaveAttribute('aria-live', 'polite');
        expect(screen.queryByText(/voices/i)).not.toBeInTheDocument();
        expect(screen.queryByText('violin 1')).not.toBeInTheDocument();
    });

    it('keeps the header, macros, browser entries and search mounted across load and empty search', () => {
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        const browse = screen.getByRole('button', { name: 'Browse instruments' });
        fireEvent.click(browse);
        const detail = screen.getByRole('region', { name: 'Selection detail' });
        const results = screen.getByRole('region', { name: 'Instrument results' });
        const search = screen.getByRole('searchbox', { name: 'Search Levain instruments' });
        const dynamics = screen.getByRole('slider', { name: 'Dynamics' });

        fireEvent.change(search, { target: { value: 'no such instrument' } });
        expect(within(results).getByRole('status')).toHaveTextContent('No instruments match.');
        expect(screen.getByRole('searchbox', { name: 'Search Levain instruments' })).toBe(search);
        fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
        fireEvent.click(within(results).getByRole('button', { name: /^Cellos/ }));
        expect(loadInstrument).toHaveBeenCalledWith('test-device', 'cello', 'Cellos');

        panelState = { ...panelState, sampleLoadProgress: 0.27, loadedMicPositions: null };
        rerender(<LevainPanel deviceId="test-device" />);
        expect(screen.getByRole('status', { name: 'Samples' })).toHaveTextContent('Samples: 27%');

        panelState = { ...panelState, sampleLoadError: 'Failed to fetch manifest', sampleLoadProgress: null };
        rerender(<LevainPanel deviceId="test-device" />);
        expect(screen.getByRole('status', { name: 'Samples' })).toHaveTextContent('Samples: Error');
        expect(within(results).getByText('Failed to fetch manifest')).toBeInTheDocument();

        panelState = {
            ...panelState,
            patch: { ...createDefaultPatch('cello'), currentArticulation: 'staccato' },
            loadedMicPositions: ['room'],
            sampleLoadError: null,
            currentArticulationDisplay: 'Staccato',
        };
        rerender(<LevainPanel deviceId="test-device" />);
        expect(detail).toHaveTextContent('Cellos');
        expect(within(detail).getByRole('combobox', { name: 'Selected patch articulation' })).toHaveValue('staccato');
        expect(screen.getByRole('status', { name: 'Samples' })).toHaveTextContent('Samples: Ready');
        expect(screen.getByRole('region', { name: 'Selection detail' })).toBe(detail);
        expect(screen.getByRole('region', { name: 'Instrument results' })).toBe(results);
        expect(screen.getByRole('searchbox', { name: 'Search Levain instruments' })).toBe(search);
        expect(screen.getByRole('button', { name: 'Browse instruments' })).toBe(browse);
        expect(screen.getByRole('slider', { name: 'Dynamics' })).toBe(dynamics);
    });

    describe('Mics shows only the microphone positions the loaded bank carries', () => {
        it('renders exactly one row, labelled Close, with a "1 mic" readout, for a single-mic bank', () => {
            panelState = { ...baseState(), loadedMicPositions: ['close'] };
            render(<LevainPanel deviceId="test-device" />);
            openSection('Mics');

            expect(screen.getAllByTestId('fader')).toHaveLength(1);
            expect(screen.getByText('Close')).toBeInTheDocument();
            expect(screen.queryByText('Decca Tree')).not.toBeInTheDocument();
            expect(screen.queryByText('Room')).not.toBeInTheDocument();
            const rows = screen.getAllByTestId('readout-row');
            const spaceRow = rows.find((row) => row.textContent?.includes('Mics'));
            // Exact match: "1 mic" and "1 mics" (an always-plural readout)
            // must not both satisfy this assertion.
            expect(within(spaceRow as HTMLElement).getByText('1 mic', { exact: true })).toBeInTheDocument();
        });

        it('renders three rows in bank order with a "3 mics" readout, for a three-mic bank', () => {
            panelState = { ...baseState(), loadedMicPositions: ['close', 'decca-tree', 'room'] };
            render(<LevainPanel deviceId="test-device" />);
            openSection('Mics');

            expect(screen.getAllByTestId('fader')).toHaveLength(3);
            expect(screen.getByText('Close')).toBeInTheDocument();
            expect(screen.getByText('Decca Tree')).toBeInTheDocument();
            expect(screen.getByText('Room')).toBeInTheDocument();
            const rows = screen.getAllByTestId('readout-row');
            const spaceRow = rows.find((row) => row.textContent?.includes('Mics'));
            expect(spaceRow?.textContent).toContain('3 mics');
        });

        it('labels row 0 Room and row 1 Close, and sends mic_1_volume when row 1 changes', () => {
            panelState = { ...baseState(), loadedMicPositions: ['room', 'close'] };
            render(<LevainPanel deviceId="test-device" />);
            openSection('Mics');

            const faders = screen.getAllByTestId('fader');
            expect(faders).toHaveLength(2);
            expect(faders[0]).toHaveAttribute('aria-label', 'Room level');
            expect(faders[1]).toHaveAttribute('aria-label', 'Close level');

            fireEvent.change(faders[1]!, { target: { value: '6' } });

            expect(sendMicParamToEngine).toHaveBeenCalledWith('test-device', 1, 'volume', expect.any(Number));
        });

        it('shows only Room and writes engine mic 1 for a sparse room-only bank', () => {
            panelState = { ...baseState(), loadedMicPositions: [null, 'room'] };
            render(<LevainPanel deviceId="test-device" />);
            openSection('Mics');

            const faders = screen.getAllByTestId('fader');
            expect(faders).toHaveLength(1);
            expect(faders[0]).toHaveAttribute('aria-label', 'Room level');
            expect(screen.queryByText('Close')).not.toBeInTheDocument();
            const spaceRow = screen.getAllByTestId('readout-row').find((row) => row.textContent?.includes('Mics'));
            expect(within(spaceRow as HTMLElement).getByText('1 mic', { exact: true })).toBeInTheDocument();

            fireEvent.change(faders[0]!, { target: { value: '6' } });
            expect(sendMicParamToEngine).toHaveBeenCalledWith('test-device', 1, 'volume', expect.any(Number));
            expect(sendMicParamToEngine).not.toHaveBeenCalledWith(
                'test-device',
                0,
                expect.anything(),
                expect.anything()
            );
        });

        it('renders no mic rows while no bank is committed', () => {
            panelState = { ...baseState(), loadedMicPositions: null };
            render(<LevainPanel deviceId="test-device" />);
            openSection('Mics');

            expect(screen.queryAllByTestId('fader')).toHaveLength(0);
            expect(screen.getByText('No microphones available.')).toBeInTheDocument();
            const rows = screen.getAllByTestId('readout-row');
            const spaceRow = rows.find((row) => row.textContent?.includes('Mics'));
            // Exact match: guards against a stale "3 mics" (or any other
            // count) surviving a rewrite of the no-bank fallback text.
            expect(within(spaceRow as HTMLElement).getByText('0 mics', { exact: true })).toBeInTheDocument();
        });
    });

    describe('Space macro availability follows the loaded bank', () => {
        function dragSpace(knob: HTMLElement): void {
            for (const [type, clientY] of [
                ['pointerdown', 100],
                ['pointermove', 80],
                ['pointerup', 80],
            ] as const) {
                const event = new MouseEvent(type, { bubbles: true, button: 0, clientY });
                Object.defineProperty(event, 'pointerId', { value: 1 });
                fireEvent(knob, event);
            }
        }

        it.each([
            ['unloaded positions', undefined],
            ['no committed bank', null],
            ['empty bank', []],
            ['sparse bank without Room', [null, 'close']],
            ['reordered bank without Room', ['decca-tree', 'close']],
        ])('marks Space unavailable for %s', (_description, loadedMicPositions) => {
            panelState = { ...baseState(), loadedMicPositions };
            if (loadedMicPositions === undefined) {
                delete panelState.loadedMicPositions;
            }
            render(<LevainPanel deviceId="test-device" />);
            const spaceKnob = screen.getByRole('slider', { name: 'Space' });

            expect(spaceKnob).toHaveAttribute('aria-disabled', 'true');
            expect(spaceKnob).toHaveAttribute('title', 'Space requires a loaded Room microphone position.');
            expect(spaceKnob).toHaveClass('cursor-not-allowed', 'opacity-45');
            expect(screen.getByText('Requires a Room mic')).toBeInTheDocument();

            fireEvent.keyDown(spaceKnob, { key: 'ArrowUp' });
            expect(setMacroWithAudio).not.toHaveBeenCalled();
            const capture = vi.spyOn(spaceKnob, 'setPointerCapture');
            dragSpace(spaceKnob);
            expect(setMacroWithAudio).not.toHaveBeenCalled();
            expect(capture).not.toHaveBeenCalled();
        });

        it('enables Space and sends its macro change when Room loads in any position', () => {
            panelState = baseState();
            const { rerender } = render(<LevainPanel deviceId="test-device" />);
            expect(screen.getByRole('slider', { name: 'Space' })).toHaveAttribute('aria-disabled', 'true');

            panelState = { ...baseState(), loadedMicPositions: ['decca-tree', 'room', 'close'] };
            rerender(<LevainPanel deviceId="test-device" />);
            const spaceKnob = screen.getByRole('slider', { name: 'Space' });

            expect(spaceKnob).not.toHaveAttribute('aria-disabled', 'true');
            expect(screen.queryByText('Requires a Room mic')).not.toBeInTheDocument();
            fireEvent.keyDown(spaceKnob, { key: 'ArrowUp' });
            expect(setMacroWithAudio).toHaveBeenCalledWith('test-device', 4, 0.51);
            vi.mocked(setMacroWithAudio).mockClear();
            const capture = vi.spyOn(spaceKnob, 'setPointerCapture');
            dragSpace(spaceKnob);
            expect(capture).toHaveBeenCalledWith(1);
            expect(setMacroWithAudio).toHaveBeenCalledWith('test-device', 4, 0.63);
        });
    });
});

it.each([1, 6])('reaches every section and keeps the original macro routes at legacy tier %i', (uiLevel) => {
    vi.clearAllMocks();
    const macroControls = [
        ['Dynamics', 0.2, 0.21],
        ['Expression', 0.8, 0.81],
        ['Vibrato', 0.1, 0.11],
        ['Tightness', 0.3, 0.31],
        ['Space', 0.4, 0.41],
        ['Tone', 0.6, 0.61],
        ['Attack', 0.7, 0.71],
        ['Release', 0.9, 0.91],
    ] as const;
    panelState = {
        ...baseState(),
        patch: {
            ...createDefaultPatch('violin-1'),
            micPositions: basePatchMicPositions(),
            macros: macroControls.map(([, value]) => value),
        },
        uiLevel,
        loadedMicPositions: [null, 'room', 'close'],
    };
    const { rerender } = render(<LevainPanel deviceId="test-device" />);
    for (const [section, id] of [
        ['Expression', 'expression-panel'],
        ['Articulations', 'articulation-list'],
        ['Humanize', 'humanize-panel'],
        ['Legato', 'legato-tuning'],
    ] as const) {
        openSection(section);
        expect(within(screen.getByRole('region', { name: section })).getByTestId(id)).toBeVisible();
    }

    openSection('Output');
    expect(screen.getByRole('slider', { name: 'Master' })).toBeVisible();
    openSection('Instruments');
    expect(screen.getByRole('button', { name: /^Solo Violin/ })).toHaveAttribute('aria-current', 'true');
    openSection('Mics');
    expect(screen.getByRole('slider', { name: 'Room level' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Select Room mic' }));
    expect(screen.getByRole('region', { name: 'Mics' })).toHaveTextContent('Selected micRoom');
    fireEvent.click(screen.getByRole('button', { name: 'Select Close mic' }));
    expect(screen.getByRole('region', { name: 'Mics' })).toHaveTextContent('Selected micClose');
    expect(sendMicParamToEngine).not.toHaveBeenCalled();
    expect(setLevainPanelUiLevel).not.toHaveBeenCalled();
    expect(selectLevainArticulation).not.toHaveBeenCalled();
    expect(setLevainParamWithAudio).not.toHaveBeenCalled();
    expect(loadInstrument).not.toHaveBeenCalled();
    expect(setMacroWithAudio).not.toHaveBeenCalled();

    const detail = screen.getByRole('region', { name: 'Selection detail' });
    expect(detail).toHaveTextContent('Selected patch articulation');
    expect(within(detail).getByRole('combobox', { name: 'Selected patch articulation' })).toHaveValue('sustain');
    panelState = {
        ...panelState,
        patch: {
            ...createDefaultPatch('violin-1'),
            micPositions: basePatchMicPositions(),
            macros: macroControls.map(([, value]) => value),
            currentArticulation: 'tremolo',
        },
        uiLevel: uiLevel === 1 ? 6 : 1,
        currentArticulationDisplay: 'Tremolo',
    };
    rerender(<LevainPanel deviceId="test-device" />);
    expect(within(detail).getByRole('combobox', { name: 'Selected patch articulation' })).toHaveValue('tremolo');
    expect(screen.getByRole('region', { name: 'Mics' })).toHaveTextContent('Selected micClose');

    for (const [index, [name, value, nextValue]] of macroControls.entries()) {
        const knob = screen.getByRole('slider', { name });
        expect(knob).toHaveAttribute('aria-valuenow', String(value));
        expect(knob).not.toHaveAttribute('aria-disabled', 'true');
        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        expect(setMacroWithAudio).toHaveBeenNthCalledWith(index + 1, 'test-device', index, nextValue);
    }
    expect(setMacroWithAudio).toHaveBeenCalledTimes(8);
});

it('keeps the selected-articulation readout while its section moves from loading to unavailable', () => {
    panelState = {
        ...baseState(),
        patch: { ...createDefaultPatch('violin-1'), articulations: [] },
        currentArticulationDisplay: '',
        sampleLoadProgress: 0.2,
    };
    const { rerender } = render(<LevainPanel deviceId="test-device" />);
    openSection('Articulations');
    const detail = screen.getByRole('region', { name: 'Selection detail' });
    const section = screen.getByRole('region', { name: 'Articulations' });
    expect(detail).toHaveTextContent('Unavailable');
    expect(within(section).getByRole('status')).toHaveTextContent('Loading articulations…');

    panelState = { ...panelState, sampleLoadProgress: null };
    rerender(<LevainPanel deviceId="test-device" />);
    expect(detail).toHaveTextContent('Unavailable');
    expect(within(section).getByRole('status')).toHaveTextContent('No articulations available.');
});

it('has no fictional selected microphone without a committed bank', () => {
    panelState = { ...baseState(), uiLevel: 1, loadedMicPositions: null };
    render(<LevainPanel deviceId="test-device" />);
    openSection('Mics');
    expect(screen.getByRole('region', { name: 'Mics' })).toHaveTextContent('No loaded mic');
});

it.each(['bank', 'instrument', 'device'])(
    'clears explicit mic selection across %s replacement instead of reviving it',
    (replacement) => {
        vi.clearAllMocks();
        panelState = { ...baseState(), uiLevel: 6, loadedMicPositions: [null, 'room', 'close'] };
        const original = panelState;
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        openSection('Mics');
        const detail = screen.getByRole('region', { name: 'Mics' });
        fireEvent.click(screen.getByRole('button', { name: 'Select Room mic' }));
        expect(detail).toHaveTextContent('Selected micRoom');
        if (replacement === 'bank') {
            panelState = { ...original, loadedMicPositions: [null, 'room', 'close'] };
        } else if (replacement === 'instrument') {
            panelState = { ...original, patch: createDefaultPatch('cello') };
        }
        rerender(<LevainPanel deviceId={replacement === 'device' ? 'other-device' : 'test-device'} />);
        expect(detail).not.toHaveTextContent('Selected micRoom');
        panelState = original;
        rerender(<LevainPanel deviceId="test-device" />);
        expect(detail).toHaveTextContent('No mic selected');
        expect(sendMicParamToEngine).not.toHaveBeenCalled();
    }
);

it.each([1, 6])('keeps Space unavailable and the other macro routes connected without Room at tier %i', (uiLevel) => {
    vi.clearAllMocks();
    panelState = {
        ...baseState(),
        patch: { ...createDefaultPatch('violin-1'), macros: Array<number>(8).fill(0.5) },
        uiLevel,
        loadedMicPositions: ['close'],
    };
    render(<LevainPanel deviceId="test-device" />);
    const space = screen.getByRole('slider', { name: 'Space' });
    expect(space).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(space, { key: 'ArrowUp' });
    expect(setMacroWithAudio).not.toHaveBeenCalled();
    const names = ['Dynamics', 'Expression', 'Vibrato', 'Tightness', 'Space', 'Tone', 'Attack', 'Release'];
    for (const [index, name] of names.entries()) {
        if (name === 'Space') {
            continue;
        }
        const knob = screen.getByRole('slider', { name });
        expect(knob).not.toHaveAttribute('aria-disabled', 'true');
        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        expect(setMacroWithAudio).toHaveBeenLastCalledWith('test-device', index, expect.any(Number));
    }
    expect(setMacroWithAudio).toHaveBeenCalledTimes(7);
});

it('routes the persistent articulation selector to the device without writing on navigation', () => {
    render(<LevainPanel deviceId="test-device" />);
    const selector = screen.getByRole('combobox', { name: 'Selected patch articulation' });
    expect(selector).toHaveValue('sustain');
    openSection('Articulations');
    expect(selectLevainArticulation).not.toHaveBeenCalled();
    fireEvent.change(selector, { target: { value: 'staccato' } });
    expect(selectLevainArticulation).toHaveBeenCalledWith('test-device', 'staccato');
});
