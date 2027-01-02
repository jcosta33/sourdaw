import { render, screen, within, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createDefaultPatch } from '../../../models/LevainPatch';
import { setCurrentArticulation, updateMicPosition } from '../../../stores/levainStore';
import { sendMicParamToEngine } from '../../../useCases/levainParamBridge/sendMicParamToEngine';
import { setLevainParamWithAudio } from '../../../useCases/levainParamBridge/setLevainParamWithAudio';
import { loadInstrument } from '../../../useCases/loadPreset';
import { selectLevainArticulation } from '../../../useCases/selectLevainArticulation';
import { LevainPanel } from '../LevainPanel';

import type { LevainBankSummary } from '../../../models/LevainBankSummary';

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
            expression: defaultPatch.expression,
            legato: { ...defaultPatch.legato, enabled: false },
            humanize: { ...defaultPatch.humanize, amount: 0 },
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
    recordedSlurs: false,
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

const macroControlMocks = vi.hoisted(() => ({
    change: vi.fn(),
    cancel: vi.fn(),
    acquire: vi.fn(() => 1),
    isCurrent: vi.fn(() => true),
}));

vi.mock('../../../useCases/levainParamBridge/createLevainMacroControl', () => ({
    createLevainMacroControl: vi.fn((deviceId: string, index: number) => ({
        connect: () => () => undefined,
        gestureAuthority: {
            acquire: macroControlMocks.acquire,
            isCurrent: macroControlMocks.isCurrent,
        },
        change: (value: number, transient?: boolean) => macroControlMocks.change(deviceId, index, value, transient),
        cancel: () => macroControlMocks.cancel(deviceId, index),
    })),
}));

vi.mock('../../../useCases/levainParamBridge/setLevainParamWithAudio', () => ({
    setLevainParamWithAudio: vi.fn(),
}));

vi.mock('../../../useCases/levainParamBridge/sendMicParamToEngine', () => ({
    sendMicParamToEngine: vi.fn(),
}));

function articulationSection(): HTMLElement {
    return screen.getByRole('region', { name: 'Articulation' });
}

function chosenArticulation(): HTMLElement {
    return within(articulationSection()).getByRole('button', { pressed: true });
}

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
    ['piccolo', 'Piccolo'],
    ['flute', 'Flutes'],
    ['oboe', 'Oboes'],
    ['clarinet', 'Clarinets'],
    ['bassoon', 'Bassoons'],
    ['horn', 'Horns'],
    ['trumpet', 'Trumpets'],
    ['trombone', 'Trombones'],
    ['tuba', 'Tuba'],
    ['glockenspiel', 'Glockenspiel'],
    ['timpani', 'Timpani'],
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
        for (const name of ['Articulation', 'Legato', 'Play', 'Shape', 'Mics', 'Output']) {
            expect(within(stage).getByRole('region', { name })).toBeInTheDocument();
        }
        expect(within(stage).queryByRole('button', { name: 'Adaptive legato' })).not.toBeInTheDocument();
        expect(within(stage).getByRole('status', { name: 'Samples' })).toBeInTheDocument();
        expect(within(stage).getByRole('slider', { name: 'Dynamics' })).toBeInTheDocument();
        expect(within(stage).getByRole('slider', { name: 'Master' })).toBeInTheDocument();
        for (const name of ['Dynamics', 'Vibrato', 'Humanize']) {
            expect(screen.queryByRole('region', { name })).not.toBeInTheDocument();
        }
        expect(screen.queryByRole('button', { name: 'Release tails' })).not.toBeInTheDocument();

        openTab('Playing');

        const playing = screen.getByRole('tabpanel', { name: 'Playing' });
        expect(screen.getByRole('tab', { name: 'Playing' })).toHaveAttribute('aria-selected', 'true');
        for (const [name, picture] of [
            ['Dynamics', /^Soft and loud recordings against Dynamics/u],
            ['Vibrato', /^Pitch of one held note/u],
            ['Humanize', /^How far 64 example notes stray/u],
        ] as const) {
            const row = within(playing).getByRole('region', { name });
            expect(within(row).getByRole('img', { name: picture })).toBeInTheDocument();
        }
        expect(within(playing).getByRole('button', { name: 'Release tails' })).toBeInTheDocument();
        expect(within(playing).getByRole('button', { name: 'Dynamic tails' })).toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Master' })).not.toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Dynamics' })).not.toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Articulation' })).not.toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Legato' })).not.toBeInTheDocument();
    });

    it('counts no recordings for an instrument the sounding bank does not belong to', () => {
        panelState = { ...stateFor('cello'), loadedBank: VIOLIN_BANK, sampleLoadError: 'Failed to fetch manifest' };
        render(<LevainPanel deviceId="test-device" />);

        expect(within(articulationSection()).queryByText('Recordings')).not.toBeInTheDocument();
        expect(within(articulationSection()).queryByText(/Not recorded/u)).not.toBeInTheDocument();
        expect(chosenArticulation()).not.toHaveAttribute('aria-describedby');
    });

    it('switches adaptive legato from Playing, keeping the rest of the legato settings', () => {
        render(<LevainPanel deviceId="test-device" />);
        openTab('Playing');
        const key = screen.getByRole('button', { name: 'Adaptive legato' });
        const legato = { ...createDefaultPatch('violin-1').legato, enabled: false };

        expect(key).toHaveAttribute('aria-pressed', String(legato.adaptiveSpeed));
        fireEvent.click(key);

        expect(setLevainParamWithAudio).toHaveBeenCalledExactlyOnceWith('test-device', 'legato', {
            ...legato,
            adaptiveSpeed: !legato.adaptiveSpeed,
        });
    });

    describe('Legato beside the hall', () => {
        const legato = { ...createDefaultPatch('violin-1').legato, enabled: false };
        const section = (): HTMLElement => screen.getByRole('region', { name: 'Legato' });
        const knob = (name: string): HTMLElement => within(section()).getByRole('slider', { name });

        it('switches legato and writes each of its three settings', () => {
            render(<LevainPanel deviceId="test-device" />);
            const key = within(section()).getByRole('button', { name: 'Legato transitions' });

            expect(key).toHaveAttribute('aria-pressed', 'false');
            fireEvent.click(key);
            expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'legato', {
                ...legato,
                enabled: true,
            });

            fireEvent.keyDown(knob('Slow above, legato slow threshold'), { key: 'ArrowUp' });
            expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'legato', {
                ...legato,
                slowThresholdMs: legato.slowThresholdMs + 10,
            });

            fireEvent.keyDown(knob('Fast below, legato fast threshold'), { key: 'ArrowUp' });
            expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'legato', {
                ...legato,
                fastThresholdMs: legato.fastThresholdMs + 5,
            });

            fireEvent.keyDown(knob('Portamento velocity threshold'), { key: 'ArrowUp' });
            expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'legato', {
                ...legato,
                portamentoVelocityThreshold: legato.portamentoVelocityThreshold + 1,
            });
        });

        it('says each threshold with its unit', () => {
            render(<LevainPanel deviceId="test-device" />);

            expect(knob('Slow above, legato slow threshold')).toHaveAttribute(
                'aria-valuetext',
                `${legato.slowThresholdMs} ms`
            );
            expect(knob('Fast below, legato fast threshold')).toHaveAttribute(
                'aria-valuetext',
                `${legato.fastThresholdMs} ms`
            );
        });

        const switchedOn = (): PanelState => {
            const patch = createDefaultPatch('violin-1');
            return { ...baseState(), patch: { ...patch, legato: { ...patch.legato, enabled: true } } };
        };

        it('names the switch apart from the Legato articulation', () => {
            render(<LevainPanel deviceId="test-device" />);

            const articulation = screen.getByRole('button', { name: 'Legato' });
            const transitions = screen.getByRole('button', { name: 'Legato transitions' });

            expect(articulationSection()).toContainElement(articulation);
            expect(section()).toContainElement(transitions);
            expect(transitions).toHaveTextContent(/^Legato$/);
        });

        it.each([
            { bank: 'without recorded slurs', recordedSlurs: false, caption: 'Glide' },
            { bank: 'with recorded slurs', recordedSlurs: true, caption: 'Slurs' },
        ])('reads Off while legato is off, for a bank $bank', ({ recordedSlurs, caption }) => {
            panelState = { ...baseState(), loadedBank: { ...VIOLIN_BANK, recordedSlurs } };
            render(<LevainPanel deviceId="test-device" />);

            expect(within(section()).getByText(caption)).toBeInTheDocument();
            expect(within(section()).getByText('Off')).toBeInTheDocument();
            expect(within(section()).queryByText('30 to 80 ms')).not.toBeInTheDocument();
            expect(within(section()).queryByText('Recorded')).not.toBeInTheDocument();
            for (const name of [
                'Slow above, legato slow threshold',
                'Fast below, legato fast threshold',
                'Portamento velocity threshold',
            ]) {
                expect(knob(name).querySelector('[style*="conic-gradient"]'), name).toHaveClass('opacity-45');
            }
        });

        it('names the glide and says why Portamento is dimmed when the bank has no recorded slurs', () => {
            panelState = { ...switchedOn(), loadedBank: VIOLIN_BANK };
            render(<LevainPanel deviceId="test-device" />);
            const portamento = knob('Portamento velocity threshold');

            expect(within(section()).getByText('Glide')).toBeInTheDocument();
            expect(within(section()).getByText('30 to 80 ms')).toBeInTheDocument();
            expect(portamento).toHaveAccessibleDescription('Portamento needs a bank with recorded slurs.');
            expect(portamento.querySelector('[style*="conic-gradient"]')).toHaveClass('opacity-45');
            expect(portamento).not.toHaveAttribute('aria-disabled');
        });

        it('says the slurs are recorded and leaves Portamento undimmed when the bank has them', () => {
            panelState = { ...switchedOn(), loadedBank: { ...VIOLIN_BANK, recordedSlurs: true } };
            render(<LevainPanel deviceId="test-device" />);
            const portamento = knob('Portamento velocity threshold');

            expect(within(section()).getByText('Slurs')).toBeInTheDocument();
            expect(within(section()).getByText('Recorded')).toBeInTheDocument();
            expect(within(section()).queryByText('30 to 80 ms')).not.toBeInTheDocument();
            expect(portamento).not.toHaveAttribute('aria-describedby');
            expect(portamento.querySelector('[style*="conic-gradient"]')).not.toHaveClass('opacity-45');
        });
    });

    it('prints and says each strip value as the engine applies it', () => {
        const patch = createDefaultPatch('violin-1');
        panelState = {
            ...baseState(),
            patch: { ...patch, macros: [0.62, 1, 0.28, 0.5, 0.5, 0.6, 0.5, 0.625], masterGain: 0.8 },
        };
        render(<LevainPanel deviceId="test-device" />);

        for (const [name, spoken] of [
            ['Dynamics', '62%'],
            ['Expression', '100%'],
            ['Vibrato', `${Math.round(0.28 * patch.expression.vibratoDepthMax)} ct`],
            ['Tone', '+1.2 dB'],
            ['Attack', '1.00×'],
            ['Release', '1.41×'],
            ['Tightness', '50%'],
            ['Master', '80%'],
        ] as const) {
            expect(screen.getByRole('slider', { name })).toHaveAttribute('aria-valuetext', spoken);
        }
        expect(screen.getByText('1.4×')).toBeInTheDocument();
    });

    it('sets a part colour on each Stage group and Playing row, and none on the list', () => {
        render(<LevainPanel deviceId="test-device" />);
        const coloured = '[class*="--part-color"]';

        for (const [name, colour] of [
            ['Play', '--color-device-levain'],
            ['Shape', '--color-part-peach'],
            ['Mics', '--color-device-levain'],
            ['Output', '--color-device-levain'],
            ['Legato', '--color-part-sage'],
        ] as const) {
            expect(screen.getByRole('region', { name }), name).toHaveClass(`[--part-color:var(${colour})]`);
        }
        expect(screen.getByRole('slider', { name: 'Vibrato' }).closest(coloured)).toHaveClass(
            '[--part-color:var(--color-part-sage)]'
        );
        // Each row of the list sets the colour of its own family.
        expect(screen.getByRole('region', { name: 'Articulation' }).closest(coloured)).toBeNull();

        openTab('Playing');

        // Dynamics wears the family of the chosen articulation, which is Long here.
        for (const [name, colour] of [
            ['Dynamics', '--color-part-sage'],
            ['Vibrato', '--color-part-sage'],
            ['Humanize', '--color-part-peach'],
        ] as const) {
            expect(screen.getByRole('region', { name }), name).toHaveClass(`[--part-color:var(${colour})]`);
        }
    });

    it('writes each Playing knob through the patch, the two vibrato rates stopping at each other', () => {
        const patch = createDefaultPatch('violin-1');
        const expression = { ...patch.expression, vibratoDepthMax: 15, vibratoRateMin: 5, vibratoRateMax: 5 };
        panelState = { ...baseState(), patch: { ...patch, expression } };
        render(<LevainPanel deviceId="test-device" />);
        openTab('Playing');
        const press = (name: string, key: string): void => {
            fireEvent.keyDown(screen.getByRole('slider', { name }), { key });
        };

        press('Slowest, vibrato rate minimum', 'ArrowUp');
        expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'expression', expression);
        press('Fastest, vibrato rate maximum', 'ArrowDown');
        expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'expression', expression);

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Vibrato depth' }));
        expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'expression', {
            ...expression,
            vibratoDepthMax: 40,
        });

        press('Fade-in, vibrato onset delay', 'ArrowUp');
        expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'expression', {
            ...expression,
            vibratoOnsetDelay: 0.21,
        });
        press('Humanize loudness', 'ArrowUp');
        expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'humanize', {
            ...patch.humanize,
            dynamicMax: 0.085,
        });
        press('Dynamic crossfade', 'ArrowUp');
        expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'expression', {
            ...expression,
            dynamicCrossfadeTime: 0.105,
        });
        fireEvent.click(screen.getByRole('radio', { name: 'Linear' }));
        expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'expression', {
            ...expression,
            cc1Curve: 'linear',
        });
    });

    it('dims idle Playing controls and colours Dynamics for the chosen articulation', () => {
        const patch = createDefaultPatch('violin-1');
        const expression = { ...patch.expression, vibratoDepthMax: 0 };
        panelState = {
            ...baseState(),
            patch: {
                ...patch,
                currentArticulation: 'pizzicato',
                expression,
                legato: { ...patch.legato, enabled: false },
                humanize: { ...patch.humanize, amount: 0 },
                releaseTriggers: { enabled: false, dynamicScale: false },
            },
        };
        render(<LevainPanel deviceId="test-device" />);
        openTab('Playing');

        expect(screen.getByRole('region', { name: 'Dynamics' })).toHaveClass('[--part-color:var(--color-part-amber)]');
        expect(screen.getByRole('button', { name: 'Dynamic tails' })).toHaveClass('text-text-tertiary');
        expect(screen.getByRole('button', { name: 'Adaptive legato' })).toHaveClass('text-text-tertiary');
        for (const name of [
            'Slowest, vibrato rate minimum',
            'Fastest, vibrato rate maximum',
            'Fade-in, vibrato onset delay',
            'Humanize timing',
        ]) {
            expect(screen.getByRole('slider', { name }).querySelector('[style*="conic-gradient"]'), name).toHaveClass(
                'opacity-45'
            );
        }

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Fade-in, vibrato onset delay' }), { key: 'ArrowUp' });
        expect(setLevainParamWithAudio).toHaveBeenLastCalledWith('test-device', 'expression', {
            ...expression,
            vibratoOnsetDelay: 0.21,
        });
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
        ['trumpet', 'horn', 'Horns'],
        ['piccolo', 'double-bass', 'Basses'],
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
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        const list = openInstrumentList();

        expect(instrumentRows(list).map((row) => row.textContent)).toEqual(LISTED_INSTRUMENTS.map(([, name]) => name));
        for (const family of ['Strings', 'Woodwinds', 'Brass', 'Percussion']) {
            expect(within(list).getByRole('group', { name: family })).toBeInTheDocument();
        }
        expect(within(list).getByText('Samples: No bank')).toBeInTheDocument();
        panelState = { ...panelState, loadedMicPositions: ['close'] };
        rerender(<LevainPanel deviceId="test-device" />);
        expect(within(list).getByText('Samples: Ready')).toBeInTheDocument();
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
        expect(instrumentRows(list).map((row) => row.textContent)).toEqual(['Horns', 'Trumpets', 'Trombones', 'Tuba']);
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
        expect(chosenArticulation()).toHaveTextContent('Staccato');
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
            macroControlMocks.change,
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
        const mics = (): HTMLElement => screen.getByRole('region', { name: 'Mics' });
        const levels = (): HTMLElement[] => within(mics()).queryAllByRole('slider', { name: /level$/u });
        const picker = (): HTMLElement => within(mics()).getByRole('combobox', { name: 'Selected mic' });
        const pickerNames = (): (string | null)[] =>
            within(picker())
                .getAllByRole('option')
                .map((option) => option.textContent);

        it('gives a single-mic bank one level, a key named for the mic and a "1 mic" reading', () => {
            panelState = { ...baseState(), loadedMicPositions: ['close'] };
            render(<LevainPanel deviceId="test-device" />);

            expect(levels()).toHaveLength(1);
            expect(within(mics()).getByRole('button', { name: 'Close mic' })).toHaveAttribute('aria-pressed', 'true');
            expect(within(mics()).queryByRole('combobox')).not.toBeInTheDocument();
            expect(within(mics()).queryByText('Decca Tree')).not.toBeInTheDocument();
            expect(within(mics()).queryByText('Room')).not.toBeInTheDocument();
            // Exact match: "1 mic" and "1 mics" (an always-plural reading) must not both satisfy it.
            expect(within(mics()).getByText('1 mic', { exact: true })).toBeInTheDocument();
        });

        it('lists three mics in bank order with a "3 mics" reading, and reaches the controls of each', () => {
            panelState = { ...baseState(), loadedMicPositions: ['close', 'decca-tree', 'room'] };
            render(<LevainPanel deviceId="test-device" />);

            expect(pickerNames()).toEqual(['Close', 'Decca Tree', 'Room']);
            expect(within(mics()).getByText('3 mics', { exact: true })).toBeInTheDocument();
            for (const [index, name] of ['Close', 'Decca Tree', 'Room'].entries()) {
                fireEvent.change(picker(), { target: { value: String(index) } });
                expect(levels()).toHaveLength(1);
                expect(within(mics()).getByRole('slider', { name: `${name} level` })).toBeInTheDocument();
                expect(within(mics()).getByRole('slider', { name: `${name} pan` })).toBeInTheDocument();
                expect(within(mics()).getByRole('button', { name: `${name} mic on` })).toBeInTheDocument();
            }
        });

        it('lists Room before Close, and writes engine mic 1 when the second mic changes', () => {
            panelState = { ...baseState(), loadedMicPositions: ['room', 'close'] };
            render(<LevainPanel deviceId="test-device" />);

            expect(pickerNames()).toEqual(['Room', 'Close']);
            expect(within(mics()).getByRole('slider', { name: 'Room level' })).toBeInTheDocument();
            fireEvent.change(picker(), { target: { value: '1' } });
            fireEvent.keyDown(within(mics()).getByRole('slider', { name: 'Close level' }), { key: 'ArrowUp' });

            expect(sendMicParamToEngine).toHaveBeenCalledExactlyOnceWith(
                'test-device',
                1,
                'volume',
                expect.any(Number)
            );
            expect(updateMicPosition).toHaveBeenCalledExactlyOnceWith('test-device', 1, {
                volume: expect.any(Number),
            });
        });

        it('shows only Room and writes engine mic 1 for a sparse room-only bank', () => {
            panelState = { ...baseState(), loadedMicPositions: [null, 'room'] };
            render(<LevainPanel deviceId="test-device" />);

            expect(levels()).toHaveLength(1);
            expect(within(mics()).queryByText('Close')).not.toBeInTheDocument();
            expect(within(mics()).getByText('1 mic', { exact: true })).toBeInTheDocument();

            fireEvent.keyDown(within(mics()).getByRole('slider', { name: 'Room level' }), { key: 'ArrowUp' });
            expect(sendMicParamToEngine).toHaveBeenCalledExactlyOnceWith(
                'test-device',
                1,
                'volume',
                expect.any(Number)
            );
        });

        it('switches a mic off and pans it', () => {
            panelState = { ...baseState(), loadedMicPositions: ['close'] };
            render(<LevainPanel deviceId="test-device" />);

            fireEvent.click(within(mics()).getByRole('button', { name: 'Close mic' }));
            expect(updateMicPosition).toHaveBeenLastCalledWith('test-device', 0, { enabled: false });
            expect(sendMicParamToEngine).toHaveBeenLastCalledWith('test-device', 0, 'enabled', 0);

            const pan = within(mics()).getByRole('slider', { name: 'Close pan' });
            expect(pan).toHaveAttribute('aria-valuetext', 'Centre');
            expect(within(mics()).getByText('C', { exact: true })).toBeInTheDocument();
            fireEvent.keyDown(pan, { key: 'ArrowUp' });
            expect(updateMicPosition).toHaveBeenLastCalledWith('test-device', 0, { pan: 0.01 });
            expect(sendMicParamToEngine).toHaveBeenLastCalledWith('test-device', 0, 'pan', 0.01);
        });

        it('says which side a pan stands on and prints its letter', () => {
            const patch = createDefaultPatch('violin-1');
            const micPositions = patch.micPositions.map((mic) => ({ ...mic, pan: -0.2 }));
            panelState = { ...baseState(), patch: { ...patch, micPositions }, loadedMicPositions: ['close'] };
            render(<LevainPanel deviceId="test-device" />);

            const pan = within(mics()).getByRole('slider', { name: 'Close pan' });

            expect(pan).toHaveAttribute('aria-valuetext', 'Left 20%');
            expect(within(mics()).getByText('L20', { exact: true })).toBeInTheDocument();
        });

        const onGrid = (steps: number, step: number): number => Number((steps * step).toPrecision(12));

        // Exact values: the fader snapped to twelve digits, and a knob handling the key itself would not.
        it.each([
            { press: 'ArrowUp', key: 'ArrowUp', shiftKey: false, volume: onGrid(123, 0.5 / 76) },
            { press: 'ArrowRight', key: 'ArrowRight', shiftKey: false, volume: onGrid(123, 0.5 / 76) },
            { press: 'ArrowDown', key: 'ArrowDown', shiftKey: false, volume: onGrid(121, 0.5 / 76) },
            { press: 'ArrowLeft', key: 'ArrowLeft', shiftKey: false, volume: onGrid(121, 0.5 / 76) },
            { press: 'Shift ArrowUp', key: 'ArrowUp', shiftKey: true, volume: onGrid(609, 0.1 / 76) },
            { press: 'Shift ArrowDown', key: 'ArrowDown', shiftKey: true, volume: onGrid(607, 0.1 / 76) },
            { press: 'PageUp', key: 'PageUp', shiftKey: false, volume: onGrid(13, 5 / 76) },
            { press: 'PageDown', key: 'PageDown', shiftKey: false, volume: onGrid(11, 5 / 76) },
            { press: 'Shift PageUp', key: 'PageUp', shiftKey: true, volume: onGrid(13, 5 / 76) },
            { press: 'Home', key: 'Home', shiftKey: false, volume: 0 },
            { press: 'End', key: 'End', shiftKey: false, volume: 1 },
        ])('writes on $press exactly what the fader wrote, once', ({ key, shiftKey, volume }) => {
            panelState = { ...baseState(), loadedMicPositions: ['close'] };
            render(<LevainPanel deviceId="test-device" />);

            fireEvent.keyDown(within(mics()).getByRole('slider', { name: 'Close level' }), { key, shiftKey });

            expect(updateMicPosition).toHaveBeenCalledExactlyOnceWith('test-device', 0, { volume });
            expect(sendMicParamToEngine).toHaveBeenCalledExactlyOnceWith('test-device', 0, 'volume', volume);
        });

        it('resets a level on double-click to the value the fader reset to', () => {
            panelState = { ...baseState(), loadedMicPositions: ['close'] };
            render(<LevainPanel deviceId="test-device" />);

            fireEvent.doubleClick(within(mics()).getByRole('slider', { name: 'Close level' }));

            expect(sendMicParamToEngine).toHaveBeenCalledExactlyOnceWith('test-device', 0, 'volume', 64 / 76);
        });

        it('drags a level evenly in gain, and takes no level key while dragging', () => {
            const patch = createDefaultPatch('violin-1');
            const micPositions = patch.micPositions.map((mic) => ({ ...mic, volume: 0.5, enabled: true }));
            panelState = { ...baseState(), patch: { ...patch, micPositions }, loadedMicPositions: ['close'] };
            render(<LevainPanel deviceId="test-device" />);
            const level = within(mics()).getByRole('slider', { name: 'Close level' });
            Object.defineProperties(level, {
                setPointerCapture: { value: vi.fn() },
                releasePointerCapture: { value: vi.fn() },
            });

            // A fifth of the knob's travel is a fifth of the gain range, snapped to the level's step.
            fireEvent.pointerDown(level, { button: 0, pointerId: 1, clientY: 100 });
            fireEvent.pointerMove(level, { pointerId: 1, clientY: 70 });
            fireEvent.keyDown(level, { key: 'End' });

            expect(sendMicParamToEngine).toHaveBeenCalledExactlyOnceWith(
                'test-device',
                0,
                'volume',
                expect.closeTo(53 / 76, 10)
            );
        });

        it('shows the stored level of a switched-off mic, dimmed and still set from that level', () => {
            panelState = { ...baseState(), loadedMicPositions: [null, null, 'room'] };
            render(<LevainPanel deviceId="test-device" />);

            const level = within(mics()).getByRole('slider', { name: 'Room level' });
            expect(level).toHaveAttribute('aria-valuenow', '0.3');
            expect(level).toHaveAttribute('aria-valuetext', '−10.5 dB');
            expect(level.querySelector('[style*="conic-gradient"]')).toHaveClass('opacity-45');
            expect(level).not.toHaveAttribute('aria-disabled');
            expect(within(mics()).getByRole('button', { name: 'Room mic' })).toHaveAttribute('aria-pressed', 'false');

            fireEvent.keyDown(level, { key: 'ArrowUp' });

            const volume = onGrid(47, 0.5 / 76);
            expect(updateMicPosition).toHaveBeenCalledExactlyOnceWith('test-device', 2, { volume });
            expect(sendMicParamToEngine).toHaveBeenCalledExactlyOnceWith('test-device', 2, 'volume', volume);
        });

        it('renders no mic controls while no bank is committed', () => {
            panelState = { ...baseState(), loadedMicPositions: null };
            render(<LevainPanel deviceId="test-device" />);

            expect(levels()).toHaveLength(0);
            expect(within(mics()).getByText('No microphones available.')).toBeInTheDocument();
            // Exact match: guards against a stale count surviving under the no-bank message.
            expect(within(mics()).getByText('0 mics', { exact: true })).toBeInTheDocument();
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
            expect(spaceKnob).toHaveAccessibleDescription('Space requires a loaded Room microphone position.');
            expect(spaceKnob).toHaveClass('cursor-not-allowed');
            expect(spaceKnob.querySelector('[style*="conic-gradient"]')).toHaveClass('opacity-45');
            expect(spaceKnob).toHaveAttribute('aria-valuetext', 'No Room mic');
            expect(screen.getByText('No Room mic')).toBeInTheDocument();

            fireEvent.keyDown(spaceKnob, { key: 'ArrowUp' });
            expect(macroControlMocks.change).not.toHaveBeenCalled();
            const capture = vi.spyOn(spaceKnob, 'setPointerCapture');
            dragSpace(spaceKnob);
            expect(macroControlMocks.change).not.toHaveBeenCalled();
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
            expect(spaceKnob).not.toHaveAttribute('aria-describedby');
            expect(screen.queryByText('No Room mic')).not.toBeInTheDocument();
            fireEvent.keyDown(spaceKnob, { key: 'ArrowUp' });
            expect(macroControlMocks.change).toHaveBeenCalledWith('test-device', 4, 0.51, true);
            fireEvent.keyUp(spaceKnob, { key: 'ArrowUp' });
            expect(macroControlMocks.change).toHaveBeenCalledWith('test-device', 4, 0.51, false);
            macroControlMocks.change.mockClear();
            const capture = vi.spyOn(spaceKnob, 'setPointerCapture');
            dragSpace(spaceKnob);
            expect(capture).toHaveBeenCalledWith(1);
            expect(macroControlMocks.change).toHaveBeenCalledWith('test-device', 4, 0.63, true);
            expect(macroControlMocks.change).toHaveBeenCalledWith('test-device', 4, 0.63, false);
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
    for (const [section, slider] of [
        ['Dynamics', 'Dynamic crossfade'],
        ['Vibrato', 'Vibrato depth'],
        ['Humanize', 'Humanize amount'],
    ] as const) {
        const row = screen.getByRole('region', { name: section });
        expect(within(row).getByRole('slider', { name: slider })).toBeVisible();
    }
    openTab('Stage');
    expect(within(articulationSection()).getByRole('button', { name: 'Long' })).toBeVisible();
    const legato = screen.getByRole('region', { name: 'Legato' });
    expect(within(legato).getByRole('button', { name: 'Legato transitions' })).toBeVisible();

    const output = screen.getByRole('region', { name: 'Output' });
    expect(within(output).getByRole('slider', { name: 'Master' })).toBeVisible();
    const list = openInstrumentList();
    expect(within(list).getByRole('button', { name: 'Solo Violin' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('slider', { name: 'Room level' })).toBeVisible();
    const picker = screen.getByRole('combobox', { name: 'Selected mic' });
    fireEvent.change(picker, { target: { value: '2' } });
    expect(screen.getByRole('slider', { name: 'Close level' })).toBeVisible();
    fireEvent.change(picker, { target: { value: '1' } });
    expect(screen.getByRole('slider', { name: 'Room level' })).toBeVisible();
    fireEvent.change(picker, { target: { value: '2' } });
    expect(sendMicParamToEngine).not.toHaveBeenCalled();
    expect(selectLevainArticulation).not.toHaveBeenCalled();
    expect(setLevainParamWithAudio).not.toHaveBeenCalled();
    expect(loadInstrument).not.toHaveBeenCalled();
    expect(macroControlMocks.change).not.toHaveBeenCalled();

    openTab('Playing');
    openTab('Stage');
    expect(screen.getByRole('slider', { name: 'Close level' })).toBeInTheDocument();

    expect(chosenArticulation()).toHaveTextContent('Long');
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
    expect(chosenArticulation()).toHaveTextContent('Tremolo');
    expect(screen.getByRole('slider', { name: 'Close level' })).toBeInTheDocument();

    for (const [index, [name, value, nextValue]] of macroControls.entries()) {
        const knob = screen.getByRole('slider', { name });
        expect(knob).toHaveAttribute('aria-valuenow', String(value));
        expect(knob).not.toHaveAttribute('aria-disabled', 'true');
        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        fireEvent.keyUp(knob, { key: 'ArrowUp' });
        expect(macroControlMocks.change).toHaveBeenNthCalledWith(index * 2 + 1, 'test-device', index, nextValue, true);
        expect(macroControlMocks.change).toHaveBeenNthCalledWith(index * 2 + 2, 'test-device', index, nextValue, false);
    }
    expect(macroControlMocks.change).toHaveBeenCalledTimes(16);
});

it('says articulations are loading and then unavailable when the patch offers none', () => {
    panelState = {
        ...baseState(),
        patch: { ...createDefaultPatch('violin-1'), articulations: [] },
        currentArticulationDisplay: '',
        sampleLoadProgress: 0.2,
    };
    const { rerender } = render(<LevainPanel deviceId="test-device" />);
    const section = screen.getByRole('region', { name: 'Articulation' });
    expect(within(section).getByRole('status')).toHaveTextContent('Loading articulations…');
    expect(within(section).queryByRole('button')).not.toBeInTheDocument();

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

    const section = screen.getByRole('region', { name: 'Articulation' });
    expect(within(section).getByText(reading)).toBeInTheDocument();
});

it('has no fictional selected microphone without a committed bank', () => {
    panelState = { ...baseState(), uiLevel: 1, loadedMicPositions: null };
    render(<LevainPanel deviceId="test-device" />);
    const mics = screen.getByRole('region', { name: 'Mics' });
    expect(within(mics).getByRole('status')).toHaveTextContent('No microphones available.');
    expect(within(mics).queryByRole('button')).not.toBeInTheDocument();
    expect(within(mics).queryByRole('combobox')).not.toBeInTheDocument();
    expect(within(mics).queryByRole('slider', { name: /level|pan/u })).not.toBeInTheDocument();
});

it.each(['bank', 'instrument', 'device'])(
    'clears explicit mic selection across %s replacement instead of reviving it',
    (replacement) => {
        vi.clearAllMocks();
        panelState = { ...baseState(), uiLevel: 6, loadedMicPositions: [null, 'room', 'close'] };
        const original = panelState;
        const { rerender } = render(<LevainPanel deviceId="test-device" />);
        fireEvent.change(screen.getByRole('combobox', { name: 'Selected mic' }), { target: { value: '2' } });
        expect(screen.getByRole('slider', { name: 'Close level' })).toBeInTheDocument();
        if (replacement === 'bank') {
            panelState = { ...original, loadedMicPositions: [null, 'room', 'close'] };
        } else if (replacement === 'instrument') {
            panelState = { ...original, patch: createDefaultPatch('cello') };
        }
        rerender(<LevainPanel deviceId={replacement === 'device' ? 'other-device' : 'test-device'} />);
        expect(screen.queryByRole('slider', { name: 'Close level' })).not.toBeInTheDocument();
        panelState = original;
        rerender(<LevainPanel deviceId="test-device" />);
        // With no explicit pick left, the knobs are back on the first loaded mic.
        expect(screen.getByRole('slider', { name: 'Room level' })).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Selected mic' })).toHaveValue('1');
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
    expect(macroControlMocks.change).not.toHaveBeenCalled();
    const names = ['Dynamics', 'Expression', 'Vibrato', 'Tightness', 'Space', 'Tone', 'Attack', 'Release'];
    let callCount = 0;
    for (const [index, name] of names.entries()) {
        if (name === 'Space') {
            continue;
        }
        const knob = screen.getByRole('slider', { name });
        expect(knob).not.toHaveAttribute('aria-disabled', 'true');
        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        fireEvent.keyUp(knob, { key: 'ArrowUp' });
        expect(macroControlMocks.change).toHaveBeenNthCalledWith(
            ++callCount,
            'test-device',
            index,
            expect.any(Number),
            true
        );
        expect(macroControlMocks.change).toHaveBeenNthCalledWith(
            ++callCount,
            'test-device',
            index,
            expect.any(Number),
            false
        );
    }
    expect(macroControlMocks.change).toHaveBeenCalledTimes(14);
});

it('routes an articulation choice to the device without writing on tab navigation', () => {
    vi.clearAllMocks();
    panelState = baseState();
    render(<LevainPanel deviceId="test-device" />);
    openTab('Playing');
    openTab('Stage');
    expect(selectLevainArticulation).not.toHaveBeenCalled();
    expect(setLevainParamWithAudio).not.toHaveBeenCalled();
    fireEvent.click(within(articulationSection()).getByRole('button', { name: 'Staccato' }));
    expect(selectLevainArticulation).toHaveBeenCalledWith('test-device', 'staccato');
});
