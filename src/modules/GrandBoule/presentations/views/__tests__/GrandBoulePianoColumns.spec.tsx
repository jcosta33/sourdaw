import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { createDefaultGrandBouleState, createGrandBouleStore } from '../../../stores/grandBouleStore';
import { resolveGrandBouleEngine } from '../../../useCases/resolveGrandBouleEngine';
import { GrandBoulePianoLeftColumn } from '../GrandBoulePianoLeftColumn';
import { GrandBoulePianoRightColumn } from '../GrandBoulePianoRightColumn';
import { type GrandBoulePanelModel } from '../useGrandBoulePanel';

type PanelOverrides = {
    morphEnabled?: boolean;
    morphPosition?: number;
    layerBalance?: number;
    attackBite?: number;
    velocityCurve?: number;
    velocityReadout?: string;
    sustain?: number;
    unaCorda?: boolean;
    sostenuto?: boolean;
    stretchAmount?: number;
    temperament?: 0 | 1 | 2 | 3 | 4 | 5;
    lidPosition?: number;
    micPosition?: number;
    soundboardSend?: number;
    sympatheticSend?: number;
    masterGain?: number;
};

function createMockActions(): GrandBoulePanelModel['actions'] {
    return {
        loadPreset: vi.fn(),
        panic: vi.fn(),
        setMasterGain: vi.fn(),
        setSoundboardSend: vi.fn(),
        setSympatheticSend: vi.fn(),
        setLidPosition: vi.fn(),
        setMicPosition: vi.fn(),
        setStretch: vi.fn(),
        setAttackBite: vi.fn(),
        setVelocityCurve: vi.fn(),
        setSustain: vi.fn(),
        setUnaCorda: vi.fn(),
        setSostenuto: vi.fn(),
        setTemperament: vi.fn(),
        setMorphPosition: vi.fn(),
        setMorphBalance: vi.fn(),
        setMorphModel: vi.fn(),
        setMorphEnabled: vi.fn(),
        setVelocityCurveExponent: vi.fn(),
        setVelocityFloor: vi.fn(),
        setVelocityCeiling: vi.fn(),
        setCcSmoothingMs: vi.fn(),
        setSustainThreshold: vi.fn(),
        resetMidiCalibration: vi.fn(),
        setPerNoteParam: vi.fn(),
        resetPerNote: vi.fn(),
    };
}

function createPanelModel(overrides: PanelOverrides = {}): GrandBoulePanelModel {
    const baseState = createDefaultGrandBouleState();
    const state = {
        ...baseState,
        config: {
            ...baseState.config,
            masterGain: overrides.masterGain ?? 0.1,
            soundboardSend: overrides.soundboardSend ?? 0.6,
            sympatheticSend: overrides.sympatheticSend ?? 0.25,
            lidPosition: overrides.lidPosition ?? 0.8,
            micPosition: overrides.micPosition ?? 1,
            stretchAmount: overrides.stretchAmount ?? 1,
            attackBite: overrides.attackBite ?? 1,
        },
        parameters: { ...baseState.parameters, velocityCurve: overrides.velocityCurve ?? 1 },
        pedals: {
            sustain: overrides.sustain ?? 0.76,
            unaCorda: overrides.unaCorda ?? false,
            sostenuto: overrides.sostenuto ?? false,
        },
        morph: {
            modelA: 'balanced-grand',
            modelB: 'singing-grand',
            morphPosition: overrides.morphPosition ?? 0.3,
            layerBalance: overrides.layerBalance ?? 0,
            enabled: overrides.morphEnabled ?? true,
        },
        temperament: overrides.temperament ?? 3,
        midiCalibration: {
            velocityCurveExponent: 1.3,
            velocityFloor: 0.08,
            velocityCeiling: 0.96,
            ccSmoothingMs: 5,
            sustainThreshold: 0.15,
        },
    };
    const engine = resolveGrandBouleEngine({ deviceId: 'dev-1', tracks: [], runtimeControls: null });

    return {
        deviceId: 'dev-1',
        engine,
        store: createGrandBouleStore('dev-1'),
        state,
        engineReady: false,
        analyser: null,
        engineSampleRate: undefined,
        config: state.config,
        parameters: state.parameters,
        pedals: state.pedals,
        morph: state.morph,
        temperament: state.temperament,
        midiCalibration: state.midiCalibration,
        perNoteOverrides: state.perNoteOverrides,
        presets: [],
        matchingPresetId: null,
        velocityReadout: overrides.velocityReadout ?? 'Linear',
        activeNotes: new Map(),
        lastVelocity: null,
        lastVelocityEvent: null,
        lastNote: null,
        handlePreviewNote: () => undefined,
        resetNotes: () => {},
        clearLastVelocity: () => {},
        editorSection: 'piano',
        setEditorSection: () => {},
        editorSectionId: 'tabs',
        panelId: 'panel',
        visualizationId: 'viz',
        openVisualizations: [],
        toggleVisualization: () => {},
        pianoPreviewHeld: false,
        setPianoPreviewHeld: () => {},
        actions: createMockActions(),
    };
}

describe('GrandBoulePianoLeftColumn', () => {
    it('renders Voicing, Touch, and Pedals with Classic Miche readouts', () => {
        const panel = createPanelModel();
        render(<GrandBoulePianoLeftColumn panel={panel} />);

        const voicing = screen.getByRole('region', { name: 'Voicing' });
        const pianoA = within(voicing).getByRole('radiogroup', { name: 'Piano A' });
        const pianoB = within(voicing).getByRole('radiogroup', { name: 'Piano B' });
        expect(within(pianoA).getByRole('radio', { name: 'Balanced Grand' })).toHaveAttribute('aria-checked', 'true');
        expect(within(pianoB).getByRole('radio', { name: 'Singing Grand' })).toHaveAttribute('aria-checked', 'true');
        expect(pianoB).not.toHaveAttribute('data-dimmed');
        expect(pianoB).not.toHaveAttribute('aria-disabled');
        expect(within(voicing).getByRole('button', { name: 'Morph' })).toHaveAttribute('aria-pressed', 'true');
        expect(within(voicing).getByText('70%, 30%')).toBeInTheDocument();
        expect(within(voicing).getByRole('slider', { name: 'Morph' })).toHaveAttribute('aria-valuetext', '30%');
        expect(within(voicing).getByRole('slider', { name: 'Balance' })).toHaveAttribute('aria-valuetext', 'Center');

        const touch = screen.getByRole('region', { name: 'Touch' });
        expect(within(touch).getByRole('slider', { name: 'Bite' })).toHaveAttribute('aria-valuetext', '100%');
        expect(within(touch).getByRole('slider', { name: 'Curve' })).toHaveAttribute('aria-valuetext', 'Linear');

        const pedals = screen.getByRole('region', { name: 'Pedals' });
        expect(within(pedals).getByRole('slider', { name: 'Sustain' })).toHaveAttribute('aria-valuetext', '76%');
        expect(within(pedals).getByRole('button', { name: 'Una corda' })).toHaveAttribute('aria-pressed', 'false');
        expect(within(pedals).getByRole('button', { name: 'Sostenuto' })).toHaveAttribute('aria-pressed', 'false');
        expect(within(pedals).getByText('95% lifted')).toBeInTheDocument();
    });

    it('disables Morph and Balance knobs when morph is off while keeping Piano B selectable', () => {
        const panel = createPanelModel({ morphEnabled: false, morphPosition: 0.4 });
        render(<GrandBoulePianoLeftColumn panel={panel} />);

        const pianoB = screen.getByRole('radiogroup', { name: 'Piano B' });
        expect(pianoB).toHaveAttribute('data-dimmed', 'true');
        expect(pianoB).not.toHaveAttribute('aria-disabled');
        expect(pianoB).toHaveAttribute('title', 'Morph is off.');
        expect(screen.getByText('100%, 0%')).toBeInTheDocument();

        const morphKnob = screen.getByRole('slider', { name: 'Morph' });
        const balanceKnob = screen.getByRole('slider', { name: 'Balance' });
        expect(morphKnob).toHaveAttribute('aria-disabled', 'true');
        expect(morphKnob).toHaveAttribute('title', 'Morph is off.');
        expect(balanceKnob).toHaveAttribute('aria-disabled', 'true');
        expect(balanceKnob).toHaveAttribute('title', 'Morph is off.');

        fireEvent.click(within(pianoB).getByRole('radio', { name: 'Clear Grand' }));
        expect(panel.actions.setMorphModel).toHaveBeenCalledWith('modelB', 'clear-grand');

        const pianoA = screen.getByRole('radiogroup', { name: 'Piano A' });
        fireEvent.click(within(pianoA).getByRole('radio', { name: 'Mellow Grand' }));
        expect(panel.actions.setMorphModel).toHaveBeenCalledWith('modelA', 'mellow-grand');

        fireEvent.click(screen.getByRole('button', { name: 'Morph' }));
        expect(panel.actions.setMorphEnabled).toHaveBeenCalledWith(true);

        fireEvent.click(screen.getByRole('button', { name: 'Una corda' }));
        expect(panel.actions.setUnaCorda).toHaveBeenCalledWith(true);

        fireEvent.click(screen.getByRole('button', { name: 'Sostenuto' }));
        expect(panel.actions.setSostenuto).toHaveBeenCalledWith(true);
    });

    it('shows numeric Curve readout during transient drag and restores label readout on release', () => {
        const panel = createPanelModel({ velocityCurve: 1.25, velocityReadout: 'Hard' });
        render(<GrandBoulePianoLeftColumn panel={panel} />);

        const curveKnob = screen.getByRole('slider', { name: 'Curve' });
        Object.assign(curveKnob, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
        expect(curveKnob).toHaveAttribute('aria-valuetext', 'Hard');

        fireEvent.pointerDown(curveKnob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(curveKnob, { pointerId: 1, clientY: 80 });
        expect(panel.actions.setVelocityCurve).toHaveBeenCalledWith(expect.any(Number), true);
        expect(curveKnob).toHaveAttribute('aria-valuetext', '1.25');

        fireEvent.pointerUp(curveKnob, { pointerId: 1 });
        expect(panel.actions.setVelocityCurve).toHaveBeenCalledWith(expect.any(Number), false);
        expect(curveKnob).toHaveAttribute('aria-valuetext', 'Hard');
    });
});

describe('GrandBoulePianoRightColumn', () => {
    it('renders Tuning, Lid and microphone, and Mix with expected readouts and actions', () => {
        const panel = createPanelModel();
        render(<GrandBoulePianoRightColumn panel={panel} />);

        const tuning = screen.getByRole('region', { name: 'Tuning' });
        expect(
            within(tuning).getByRole('img', { name: 'Tuning of all keys against equal temperament, in cents' })
        ).toBeInTheDocument();
        expect(within(tuning).getByRole('slider', { name: 'Stretch' })).toHaveAttribute('aria-valuetext', '100%');
        expect(within(tuning).getByRole('combobox', { name: 'Temperament' })).toHaveValue('3');
        expect(within(tuning).getByText('\u22123.9 to +7.8 ct')).toBeInTheDocument();

        fireEvent.change(within(tuning).getByRole('combobox', { name: 'Temperament' }), { target: { value: '5' } });
        expect(panel.actions.setTemperament).toHaveBeenCalledWith(5);

        const radiation = screen.getByRole('region', { name: 'Lid and microphone' });
        expect(within(radiation).getByRole('slider', { name: 'Lid' })).toHaveAttribute('aria-valuetext', '80% open');
        const microphone = within(radiation).getByRole('radiogroup', { name: 'Microphone' });
        expect(within(microphone).getByRole('radio', { name: 'Player' })).toHaveAttribute('aria-checked', 'true');
        expect(within(radiation).getByText('\u22121.3 dB')).toBeInTheDocument();

        fireEvent.click(within(microphone).getByRole('radio', { name: 'Room' }));
        expect(panel.actions.setMicPosition).toHaveBeenCalledWith(2);

        const mix = screen.getByRole('region', { name: 'Mix' });
        expect(within(mix).getByRole('slider', { name: 'Board' })).toHaveAttribute('aria-valuetext', '60%');
        expect(within(mix).getByRole('slider', { name: 'Sympathetic' })).toHaveAttribute('aria-valuetext', '25%');
        expect(within(mix).getByRole('slider', { name: 'Master' })).toHaveAttribute('aria-valuetext', '10%');
    });
});
