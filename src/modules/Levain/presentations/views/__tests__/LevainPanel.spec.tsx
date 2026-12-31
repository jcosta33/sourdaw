import { render, screen, within, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createDefaultPatch, type ArticulationType } from '../../../models/LevainPatch';
import { setCurrentArticulation, updateMicPosition } from '../../../stores/levainStore';
import { sendMicParamToEngine } from '../../../useCases/levainParamBridge/sendMicParamToEngine';
import { setLevainParamWithAudio } from '../../../useCases/levainParamBridge/setLevainParamWithAudio';
import { setMacroWithAudio } from '../../../useCases/levainParamBridge/setMacroWithAudio';
import { loadInstrument } from '../../../useCases/loadPreset';
import { selectLevainArticulation } from '../../../useCases/selectLevainArticulation';
import { LevainPanel } from '../LevainPanel';

import type { LevainBankSummary } from '../../../models/LevainBankSummary';

// Mutable state the mocked store returns, keyed by deviceId. Tests tweak it
// before rendering. LevainPanel reads an instances map keyed by deviceId.
type PanelState = Record<string, unknown>;
let panelState: PanelState;

type ArticulationListMockProps = { current: ArticulationType; onSelect: (type: ArticulationType) => void };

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
        loadedBank: null,
        loadedBankSounds: false,
    };
}

/** Three recordings of violin-1: two loudness layers of Long and one Pizzicato. */
const VIOLIN_BANK: LevainBankSummary = {
    instrumentId: 'violin-1',
    recordings: [
        { articulationId: 0, rootNote: 60, loKey: 60, hiKey: 61, loVel: 0, hiVel: 63, take: 0 },
        { articulationId: 0, rootNote: 60, loKey: 60, hiKey: 61, loVel: 64, hiVel: 127, take: 0 },
        { articulationId: 10, rootNote: 60, loKey: 60, hiKey: 61, loVel: 0, hiVel: 127, take: 0 },
    ],
};

const VIOLIN_HALL_NAME = '3 recordings of Solo Violin by key, articulation and dynamic layer';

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

vi.mock('../../components/ArticulationList', () => ({
    ArticulationList: ({ current, onSelect }: ArticulationListMockProps) => (
        <button
            type="button"
            data-testid="articulation-list"
            data-current={current}
            onClick={() => onSelect('staccato')}
        >
            Articulation List
        </button>
    ),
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

function openTab(tab: 'Stage' | 'Playing'): void {
    fireEvent.click(screen.getByRole('tab', { name: tab }));
}

function openInstrumentList(): HTMLElement {
    fireEvent.click(screen.getByRole('button', { name: 'Instruments' }));
    return screen.getByRole('dialog', { name: 'Levain instruments' });
}

function instrumentRows(list: HTMLElement): HTMLElement[] {
    return within(within(list).getByRole('group', { name: 'Instruments' })).getAllByRole('button');
}

/** The instruments with recordings, in the order the list shows them. */
const LISTED_INSTRUMENTS = [
    ['violin-1', 'Solo Violin'],
    ['violin-2', 'Violins II'],
    ['viola', 'Violas'],
    ['cello', 'Cellos'],
    ['double-bass', 'Basses'],
    ['trumpet', 'Trumpets'],
    ['horn', 'Horns'],
    ['trombone', 'Trombones'],
    ['tuba', 'Tuba'],
    ['flute', 'Flutes'],
    ['piccolo', 'Piccolo'],
    ['oboe', 'Oboes'],
    ['clarinet', 'Clarinets'],
    ['bassoon', 'Bassoons'],
    ['timpani', 'Timpani'],
    ['glockenspiel', 'Glockenspiel'],
    ['marimba', 'Marimba'],
] as const;

function stateFor(instrumentId: Parameters<typeof createDefaultPatch>[0]): PanelState {
    return { ...baseState(), patch: createDefaultPatch(instrumentId) };
}

describe('LevainPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        panelState = baseState();
    });

    it('keeps the Playing tab keyboard-focusable and connects both tails controls', () => {
        render(<LevainPanel deviceId="test-device" />);
        openTab('Playing');
        const playing = screen.getByRole('tabpanel', { name: 'Playing' });
        expect(playing.tabIndex).toBe(0);
        playing.focus();
        expect(playing).toHaveFocus();

        const dynamicTails = within(playing).getByRole('button', { name: 'Dynamic tails' });
        expect(dynamicTails).toBeEnabled();
        dynamicTails.focus();
        expect(dynamicTails).toHaveFocus();
        fireEvent.click(dynamicTails);
        expect(setLevainParamWithAudio).toHaveBeenCalledWith('test-device', 'releaseTriggers', {
            enabled: false,
            dynamicScale: true,
        });

        fireEvent.click(within(playing).getByRole('button', { name: 'Release tails' }));
        expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'releaseTriggers', {
            enabled: true,
            dynamicScale: false,
        });
    });

    it('shows each tab its own controls', () => {
        render(<LevainPanel deviceId="test-device" />);
        const stage = screen.getByRole('tabpanel', { name: 'Stage' });
        expect(screen.getByRole('tab', { name: 'Stage' })).toHaveAttribute('aria-selected', 'true');
        for (const name of ['Articulations', 'Legato', 'Mics', 'Output']) {
            expect(within(stage).getByRole('region', { name })).toBeInTheDocument();
        }
        expect(within(stage).getByRole('status', { name: 'Samples' })).toBeInTheDocument();
        expect(within(stage).getByRole('slider', { name: 'Dynamics' })).toBeInTheDocument();
        expect(within(stage).getByRole('slider', { name: 'Master' })).toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Expression' })).not.toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Humanize' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Release tails' })).not.toBeInTheDocument();

        openTab('Playing');

        const playing = screen.getByRole('tabpanel', { name: 'Playing' });
        expect(screen.getByRole('tab', { name: 'Playing' })).toHaveAttribute('aria-selected', 'true');
        expect(within(playing).getByTestId('expression-panel')).toBeInTheDocument();
        expect(within(playing).getByTestId('humanize-panel')).toBeInTheDocument();
        expect(within(playing).getByRole('button', { name: 'Release tails' })).toBeInTheDocument();
        expect(within(playing).getByRole('button', { name: 'Dynamic tails' })).toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Master' })).not.toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Dynamics' })).not.toBeInTheDocument();
        expect(screen.queryByTestId('articulation-list')).not.toBeInTheDocument();
        expect(screen.queryByTestId('legato-tuning')).not.toBeInTheDocument();
    });

    it('colours the Legato group as a held note and sets no part colour on the other groups', () => {
        render(<LevainPanel deviceId="test-device" />);
        const coloured = '[class*="--part-color"]';

        expect(screen.getByRole('region', { name: 'Legato' })).toHaveClass('[--part-color:var(--color-part-sage)]');
        for (const name of ['Articulations', 'Mics', 'Output']) {
            expect(screen.getByRole('region', { name }).closest(coloured), name).toBeNull();
        }
        expect(screen.getByRole('slider', { name: 'Dynamics' }).closest(coloured)).toBeNull();

        openTab('Playing');

        for (const name of ['Expression', 'Humanize']) {
            expect(screen.getByRole('region', { name }).closest(coloured), name).toBeNull();
        }
    });

    it("keeps each tab's scrollbar clear of the window's width handle", () => {
        render(<LevainPanel deviceId="test-device" />);
        expect(screen.getByRole('tabpanel', { name: 'Stage' })).toHaveClass('device-window-scroller');

        openTab('Playing');

        expect(screen.getByRole('tabpanel', { name: 'Playing' })).toHaveClass('device-window-scroller');
    });

    it('steps through the instruments in list order and wraps from the last to the first', () => {
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        const slot = screen.getByRole('group', { name: 'Instrument' });

        for (const [index, [instrumentId, name]] of LISTED_INSTRUMENTS.entries()) {
            panelState = stateFor(instrumentId);
            rerender(<LevainPanel deviceId="test-device" />);
            expect(within(slot).getByText(name)).toBeInTheDocument();

            fireEvent.click(within(slot).getByRole('button', { name: 'Next instrument' }));

            const [nextId, nextName] = LISTED_INSTRUMENTS[(index + 1) % LISTED_INSTRUMENTS.length]!;
            expect(loadInstrument).toHaveBeenLastCalledWith('test-device', nextId, nextName);
        }
    });

    it.each([
        ['violin-1', 'marimba', 'Marimba'],
        ['violin-2', 'violin-1', 'Solo Violin'],
        ['trumpet', 'double-bass', 'Basses'],
    ] as const)('steps back from %s to %s', (instrumentId, previousId, previousName) => {
        panelState = stateFor(instrumentId);
        render(<LevainPanel deviceId="test-device" />);

        fireEvent.click(screen.getByRole('button', { name: 'Previous instrument' }));

        expect(loadInstrument).toHaveBeenCalledWith('test-device', previousId, previousName);
    });

    it.each([
        ['Next instrument', 'violin-1', 'Solo Violin'],
        ['Previous instrument', 'marimba', 'Marimba'],
    ])('names the unlisted harp and takes %s to %s', (key, instrumentId, name) => {
        panelState = stateFor('harp');
        render(<LevainPanel deviceId="test-device" />);
        const slot = screen.getByRole('group', { name: 'Instrument' });
        expect(within(slot).getByText('Harp')).toBeInTheDocument();

        fireEvent.click(within(slot).getByRole('button', { name: key }));

        expect(loadInstrument).toHaveBeenCalledWith('test-device', instrumentId, name);
    });

    it('lists the instruments with recordings by family, without Harp', () => {
        render(<LevainPanel deviceId="test-device" />);
        const list = openInstrumentList();

        expect(instrumentRows(list).map((row) => row.textContent)).toEqual(LISTED_INSTRUMENTS.map(([, name]) => name));
        for (const family of ['Strings', 'Brass', 'Woodwinds', 'Percussion']) {
            expect(within(list).getByRole('group', { name: family })).toBeInTheDocument();
        }
        expect(within(list).getByText('17 instruments')).toBeInTheDocument();
        expect(within(list).queryByRole('button', { name: 'Harp' })).not.toBeInTheDocument();

        fireEvent.change(within(list).getByRole('searchbox', { name: 'Search Levain instruments' }), {
            target: { value: 'harp' },
        });
        expect(within(list).getByRole('status')).toHaveTextContent('No instruments match.');
    });

    it('loads the instrument chosen from the list', () => {
        render(<LevainPanel deviceId="test-device" />);
        const list = openInstrumentList();

        fireEvent.click(within(list).getByRole('button', { name: 'Tuba' }));

        expect(vi.mocked(loadInstrument).mock.calls).toEqual([['test-device', 'tuba', 'Tuba']]);
    });

    it('exposes the active instrument and its family filter through the list', () => {
        render(<LevainPanel deviceId="test-device" />);
        const list = openInstrumentList();
        const families = within(list).getByRole('group', { name: 'Filter instruments by family' });
        expect(within(families).getByRole('button', { name: 'All', pressed: true })).toBeInTheDocument();
        expect(within(list).getByRole('button', { name: 'Solo Violin' })).toHaveAttribute('aria-pressed', 'true');
        expect(within(list).getByRole('button', { name: 'Violins II' })).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(within(families).getByRole('button', { name: 'Brass' }));

        expect(within(families).getByRole('button', { name: 'Brass' })).toHaveAttribute('aria-pressed', 'true');
        expect(instrumentRows(list).map((row) => row.textContent)).toEqual(['Trumpets', 'Horns', 'Trombones', 'Tuba']);
        expect(loadInstrument).not.toHaveBeenCalled();
    });

    it.each(['Previous instrument', 'Next instrument', 'Instruments'])(
        'keeps focus on %s while the instrument changes under it',
        (name) => {
            const { rerender } = render(<LevainPanel deviceId="test-device" />);
            const key = screen.getByRole('button', { name });
            key.focus();

            panelState = stateFor('cello');
            rerender(<LevainPanel deviceId="test-device" />);

            expect(screen.getByRole('button', { name })).toBe(key);
            expect(key).toHaveFocus();
        }
    );

    it('keeps focus on a macro while the instrument changes and changes back', () => {
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        const dynamics = screen.getByRole('slider', { name: 'Dynamics' });
        dynamics.focus();

        panelState = stateFor('cello');
        rerender(<LevainPanel deviceId="test-device" />);
        panelState = baseState();
        rerender(<LevainPanel deviceId="test-device" />);

        expect(screen.getByRole('slider', { name: 'Dynamics' })).toBe(dynamics);
        expect(dynamics).toHaveFocus();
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

    it('reports the samples, the engine and a load error while Playing is open', () => {
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        openTab('Playing');

        panelState = { ...panelState, sampleLoadError: 'Failed to fetch manifest' };
        rerender(<LevainPanel deviceId="test-device" />);

        expect(screen.getByRole('status', { name: 'Samples' })).toHaveTextContent('Samples failed');
        expect(screen.getByRole('status', { name: 'Engine ready' })).toHaveTextContent('Ready');
        expect(screen.getByText('Failed to fetch manifest')).toBeVisible();
    });

    it('shows the status once, in the hall on Stage and above the scrolling body on Playing', () => {
        panelState = { ...baseState(), loadedBank: VIOLIN_BANK, sampleLoadError: 'Failed to fetch manifest' };
        render(<LevainPanel deviceId="test-device" />);
        const shownStatus = (): HTMLElement[] => [
            screen.getByRole('status', { name: 'Samples' }),
            screen.getByRole('status', { name: 'Engine ready' }),
            screen.getByText('Failed to fetch manifest'),
        ];
        const hall = screen.getByRole('img', { name: VIOLIN_HALL_NAME }).parentElement;

        for (const shown of shownStatus()) {
            expect(hall).toContainElement(shown);
        }

        openTab('Playing');

        const playing = screen.getByRole('tabpanel', { name: 'Playing' });
        for (const shown of shownStatus()) {
            expect(playing).not.toContainElement(shown);
            expect(shown.compareDocumentPosition(playing)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        }
    });

    it('keeps the title row, macros, list and search mounted across load and empty search', () => {
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        const instruments = screen.getByRole('button', { name: 'Instruments' });
        const list = openInstrumentList();
        const slot = screen.getByRole('group', { name: 'Instrument' });
        const stage = screen.getByRole('tabpanel', { name: 'Stage' });
        const search = within(list).getByRole('searchbox', { name: 'Search Levain instruments' });
        const dynamics = screen.getByRole('slider', { name: 'Dynamics' });

        fireEvent.change(search, { target: { value: 'no such instrument' } });
        expect(within(list).getByRole('status')).toHaveTextContent('No instruments match.');
        expect(screen.getByRole('searchbox', { name: 'Search Levain instruments' })).toBe(search);
        fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
        fireEvent.click(within(list).getByRole('button', { name: 'Cellos' }));
        expect(loadInstrument).toHaveBeenCalledWith('test-device', 'cello', 'Cellos');

        panelState = { ...panelState, sampleLoadProgress: 0.27, loadedMicPositions: null };
        rerender(<LevainPanel deviceId="test-device" />);
        expect(screen.getByRole('status', { name: 'Samples' })).toHaveTextContent('Samples 27%');

        panelState = { ...panelState, sampleLoadError: 'Failed to fetch manifest', sampleLoadProgress: null };
        rerender(<LevainPanel deviceId="test-device" />);
        expect(screen.getByRole('status', { name: 'Samples' })).toHaveTextContent('Samples failed');
        expect(within(stage).getByText('Failed to fetch manifest')).toBeVisible();

        panelState = {
            ...panelState,
            patch: { ...createDefaultPatch('cello'), currentArticulation: 'staccato' },
            loadedMicPositions: ['room'],
            sampleLoadError: null,
            currentArticulationDisplay: 'Staccato',
        };
        rerender(<LevainPanel deviceId="test-device" />);
        expect(slot).toHaveTextContent('Cellos');
        expect(screen.getByTestId('articulation-list')).toHaveAttribute('data-current', 'staccato');
        expect(screen.getByRole('status', { name: 'Samples' })).toHaveTextContent('Samples ready');
        expect(screen.queryByText('Failed to fetch manifest')).not.toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Instrument' })).toBe(slot);
        expect(screen.getByRole('tabpanel', { name: 'Stage' })).toBe(stage);
        expect(screen.getByRole('searchbox', { name: 'Search Levain instruments' })).toBe(search);
        expect(screen.getByRole('button', { name: 'Instruments' })).toBe(instruments);
        expect(screen.getByRole('slider', { name: 'Dynamics' })).toBe(dynamics);
    });

    it('pictures the loaded bank as a hall on Stage and not on Playing', () => {
        panelState = { ...baseState(), loadedBank: VIOLIN_BANK };
        render(<LevainPanel deviceId="test-device" />);
        const stage = screen.getByRole('tabpanel', { name: 'Stage' });
        expect(within(stage).getByRole('img', { name: VIOLIN_HALL_NAME })).toBeInTheDocument();

        openTab('Playing');

        expect(screen.queryByRole('img', { name: VIOLIN_HALL_NAME })).not.toBeInTheDocument();
    });

    it('names the hall after the bank it pictures when the patch names another instrument', () => {
        panelState = { ...stateFor('cello'), loadedBank: VIOLIN_BANK, sampleLoadError: 'Failed to fetch manifest' };
        render(<LevainPanel deviceId="test-device" />);

        expect(within(screen.getByRole('group', { name: 'Instrument' })).getByText('Cellos')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: VIOLIN_HALL_NAME })).toBeInTheDocument();
    });

    it('names the blocks and the reading when the patch names an instrument without them', () => {
        const patch = { ...createDefaultPatch('oboe'), currentArticulation: 'flutter-tongue' as const };
        panelState = { ...baseState(), patch, loadedBank: VIOLIN_BANK };
        render(<LevainPanel deviceId="test-device" />);
        const hall = screen.getByRole('img', { name: VIOLIN_HALL_NAME });

        expect(within(hall).getByText('Pizzicato')).toBeInTheDocument();
        expect(within(hall).queryByText('pizzicato')).not.toBeInTheDocument();
        expect(within(hall).getByText('Flutter')).toBeInTheDocument();
    });

    it('chooses the articulation of a clicked hall block and writes nothing else', () => {
        panelState = { ...baseState(), loadedBank: VIOLIN_BANK };
        render(<LevainPanel deviceId="test-device" />);
        const hall = screen.getByRole('img', { name: VIOLIN_HALL_NAME });

        fireEvent.click(within(hall).getByText('Pizzicato'));

        expect(vi.mocked(selectLevainArticulation).mock.calls).toEqual([['test-device', 'pizzicato']]);
        for (const write of [
            setCurrentArticulation,
            setLevainParamWithAudio,
            setMacroWithAudio,
            sendMicParamToEngine,
            updateMicPosition,
            loadInstrument,
        ]) {
            expect(write).not.toHaveBeenCalled();
        }
    });

    it('lets only the blocks the patch instrument offers be chosen', () => {
        const patch = { ...createDefaultPatch('oboe'), currentArticulation: 'flutter-tongue' as const };
        panelState = { ...baseState(), patch, loadedBank: VIOLIN_BANK };
        render(<LevainPanel deviceId="test-device" />);
        const hall = screen.getByRole('img', { name: VIOLIN_HALL_NAME });

        fireEvent.click(within(hall).getByText('Pizzicato'));
        expect(selectLevainArticulation).not.toHaveBeenCalled();

        fireEvent.click(within(hall).getByText('Long'));
        expect(vi.mocked(selectLevainArticulation).mock.calls).toEqual([['test-device', 'sustain']]);
    });

    it('fills the hall as far as the bank load has come', () => {
        const high = { articulationId: 0, rootNote: 90, loKey: 90, hiKey: 91, loVel: 0, hiVel: 127, take: 0 };
        const loadedBank = { ...VIOLIN_BANK, recordings: [...VIOLIN_BANK.recordings, high] };
        panelState = { ...baseState(), loadedBank, sampleLoadProgress: 0.5 };
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        const hall = screen.getByRole('img', { name: /^4 recordings of Solo Violin/ });
        const seats = () => hall.querySelectorAll('[data-seat]');

        expect(seats()).toHaveLength(3);

        panelState = { ...panelState, sampleLoadProgress: null };
        rerender(<LevainPanel deviceId="test-device" />);

        expect(seats()).toHaveLength(4);
    });

    it('shows every seat of the sounding bank, under its own name, while another instrument loads', () => {
        const high = { articulationId: 0, rootNote: 90, loKey: 90, hiKey: 91, loVel: 0, hiVel: 127, take: 0 };
        const loadedBank = { ...VIOLIN_BANK, recordings: [...VIOLIN_BANK.recordings, high] };
        panelState = { ...stateFor('cello'), loadedBank, loadedBankSounds: true, sampleLoadProgress: 0.5 };
        render(<LevainPanel deviceId="test-device" />);

        const hall = screen.getByRole('img', { name: /^4 recordings of Solo Violin/ });

        expect(hall.querySelectorAll('[data-seat]')).toHaveLength(4);
    });

    it('lights the hall seats by the Dynamics macro', () => {
        const patch = createDefaultPatch('violin-1');
        const stateAt = (dynamics: number): PanelState => {
            const macros = [dynamics, ...patch.macros.slice(1)];
            return { ...baseState(), patch: { ...patch, macros }, loadedBank: VIOLIN_BANK };
        };
        panelState = stateAt(0);
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        const light = (seatId: string): number => {
            const hall = screen.getByRole('img', { name: VIOLIN_HALL_NAME });
            const seat = hall.querySelector(`[data-seat="${seatId}"] path`);
            return Number(seat?.getAttribute('fill-opacity'));
        };

        expect(light('0:0:0:60')).toBeCloseTo(0.7);
        expect(light('0:64:0:60')).toBeCloseTo(0);

        panelState = stateAt(1);
        rerender(<LevainPanel deviceId="test-device" />);

        expect(light('0:0:0:60')).toBeCloseTo(0);
        expect(light('0:64:0:60')).toBeCloseTo(0.7);
    });

    it.each([
        ['Stage', 'Last render: Export bank rejected'],
        ['Playing', 'Export bank rejected'],
    ] as const)('says on %s that the load which failed was a render', (tab, reason) => {
        panelState = { ...baseState(), loadedBank: VIOLIN_BANK, offlineLoadError: 'Export bank rejected' };
        render(<LevainPanel deviceId="test-device" />);
        openTab(tab);

        const samples = screen.getByRole('status', { name: 'Samples' });
        expect(samples).toHaveTextContent(/^Last render: samples failed$/);
        expect(samples).toHaveAttribute('title', 'Export bank rejected');
        expect(screen.getByText(reason)).toBeVisible();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('keeps the chosen articulation and its count in the hall after a failed render', () => {
        panelState = { ...baseState(), loadedBank: VIOLIN_BANK, offlineLoadError: 'Export bank rejected' };
        render(<LevainPanel deviceId="test-device" />);

        expect(screen.getByRole('img', { name: VIOLIN_HALL_NAME })).toHaveAccessibleDescription(
            'Long 2 of 3 recordings'
        );
    });

    it('shows how far a bank load has come instead of a failed render', () => {
        panelState = {
            ...baseState(),
            loadedBank: VIOLIN_BANK,
            sampleLoadProgress: 0.27,
            offlineLoadError: 'Export bank rejected',
        };
        render(<LevainPanel deviceId="test-device" />);

        expect(screen.getByRole('status', { name: 'Samples' })).toHaveTextContent(/^Samples 27%$/);
        expect(screen.queryByText(/Export bank rejected/)).not.toBeInTheDocument();
    });

    it('words a live load failure as before and shows it ahead of a failed render', () => {
        panelState = { ...baseState(), sampleLoadError: 'Live failed', offlineLoadError: 'Export failed' };
        render(<LevainPanel deviceId="test-device" />);

        expect(screen.getByRole('status', { name: 'Samples' })).toHaveTextContent(/^Samples failed$/);
        expect(screen.getByText('Live failed')).toBeInTheDocument();
        expect(screen.queryByText(/Export failed/)).not.toBeInTheDocument();
    });

    it.each(['Stage', 'Playing'] as const)('prints a load error once on %s', (tab) => {
        panelState = { ...baseState(), loadedBank: VIOLIN_BANK, sampleLoadError: 'Failed to fetch manifest' };
        render(<LevainPanel deviceId="test-device" />);
        openTab(tab);

        expect(screen.getAllByText('Failed to fetch manifest')).toHaveLength(1);
    });

    it.each(['Stage', 'Playing'] as const)('announces the samples and the engine on %s', (tab) => {
        panelState = { ...baseState(), engineReady: false };
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        openTab(tab);

        const samples = screen.getByRole('status', { name: 'Samples' });
        expect(samples).toHaveAttribute('aria-live', 'polite');
        expect(samples).toHaveTextContent('No bank');
        const loading = screen.getByRole('status', { name: 'Engine loading' });
        expect(loading).toHaveAttribute('aria-live', 'polite');
        expect(loading).toHaveTextContent('Engine loading');
        expect(loading).not.toHaveClass('sr-only');

        panelState = { ...panelState, engineReady: true };
        rerender(<LevainPanel deviceId="test-device" />);

        const ready = screen.getByRole('status', { name: 'Engine ready' });
        expect(ready).toHaveAttribute('aria-live', 'polite');
        expect(ready).toHaveTextContent('Ready');
        expect(ready).toHaveClass('sr-only');
    });

    describe('Mics shows only the microphone positions the loaded bank carries', () => {
        it('renders exactly one row, labelled Close, with a "1 mic" readout, for a single-mic bank', () => {
            panelState = { ...baseState(), loadedMicPositions: ['close'] };
            render(<LevainPanel deviceId="test-device" />);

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
    openTab('Playing');
    for (const [section, id] of [
        ['Expression', 'expression-panel'],
        ['Humanize', 'humanize-panel'],
    ] as const) {
        expect(within(screen.getByRole('region', { name: section })).getByTestId(id)).toBeVisible();
    }
    openTab('Stage');
    for (const [section, id] of [
        ['Articulations', 'articulation-list'],
        ['Legato', 'legato-tuning'],
    ] as const) {
        expect(within(screen.getByRole('region', { name: section })).getByTestId(id)).toBeVisible();
    }

    const output = screen.getByRole('region', { name: 'Output' });
    expect(within(output).getByRole('slider', { name: 'Master' })).toBeVisible();
    const list = openInstrumentList();
    expect(within(list).getByRole('button', { name: 'Solo Violin' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('slider', { name: 'Room level' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Select Room mic' }));
    expect(screen.getByRole('region', { name: 'Mics' })).toHaveTextContent('Selected micRoom');
    fireEvent.click(screen.getByRole('button', { name: 'Select Close mic' }));
    expect(screen.getByRole('region', { name: 'Mics' })).toHaveTextContent('Selected micClose');
    expect(sendMicParamToEngine).not.toHaveBeenCalled();
    expect(selectLevainArticulation).not.toHaveBeenCalled();
    expect(setLevainParamWithAudio).not.toHaveBeenCalled();
    expect(loadInstrument).not.toHaveBeenCalled();
    expect(setMacroWithAudio).not.toHaveBeenCalled();

    openTab('Playing');
    openTab('Stage');
    expect(screen.getByRole('region', { name: 'Mics' })).toHaveTextContent('Selected micClose');

    expect(screen.getByTestId('articulation-list')).toHaveAttribute('data-current', 'sustain');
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
    expect(screen.getByTestId('articulation-list')).toHaveAttribute('data-current', 'tremolo');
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

it('says articulations are loading and then unavailable when the patch offers none', () => {
    panelState = {
        ...baseState(),
        patch: { ...createDefaultPatch('violin-1'), articulations: [] },
        currentArticulationDisplay: '',
        sampleLoadProgress: 0.2,
    };
    const { rerender } = render(<LevainPanel deviceId="test-device" />);
    const section = screen.getByRole('region', { name: 'Articulations' });
    expect(within(section).getByRole('status')).toHaveTextContent('Loading articulations…');
    expect(screen.queryByTestId('articulation-list')).not.toBeInTheDocument();

    panelState = { ...panelState, sampleLoadProgress: null };
    rerender(<LevainPanel deviceId="test-device" />);
    expect(within(section).getByRole('status')).toHaveTextContent('No articulations available.');
});

it.each([
    ['Long', 'Long (unavailable)'],
    ['', 'The selected articulation is unavailable.'],
])('says the saved articulation "%s" is unavailable when the instrument does not offer it', (display, reading) => {
    const patch = createDefaultPatch('violin-1');
    const articulations = patch.articulations.map((articulation) => ({
        ...articulation,
        enabled: articulation.type !== patch.currentArticulation,
    }));
    panelState = { ...baseState(), patch: { ...patch, articulations }, currentArticulationDisplay: display };
    render(<LevainPanel deviceId="test-device" />);

    const section = screen.getByRole('region', { name: 'Articulations' });
    expect(within(section).getByText(reading)).toBeInTheDocument();
});

it('has no fictional selected microphone without a committed bank', () => {
    panelState = { ...baseState(), uiLevel: 1, loadedMicPositions: null };
    render(<LevainPanel deviceId="test-device" />);
    expect(screen.getByRole('region', { name: 'Mics' })).toHaveTextContent('No loaded mic');
});

it.each(['bank', 'instrument', 'device'])(
    'clears explicit mic selection across %s replacement instead of reviving it',
    (replacement) => {
        vi.clearAllMocks();
        panelState = { ...baseState(), uiLevel: 6, loadedMicPositions: [null, 'room', 'close'] };
        const original = panelState;
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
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

it('routes an articulation choice to the device without writing on tab navigation', () => {
    vi.clearAllMocks();
    panelState = baseState();
    render(<LevainPanel deviceId="test-device" />);
    openTab('Playing');
    openTab('Stage');
    expect(selectLevainArticulation).not.toHaveBeenCalled();
    expect(setLevainParamWithAudio).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('articulation-list'));
    expect(selectLevainArticulation).toHaveBeenCalledWith('test-device', 'staccato');
});
