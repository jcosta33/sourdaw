import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { createDefaultGrandBouleState, createGrandBouleStore } from '../../../stores/grandBouleStore';
import { resolveGrandBouleEngine } from '../../../useCases/resolveGrandBouleEngine';
import { GrandBouleControllerTab } from '../GrandBouleControllerTab';
import { type GrandBoulePanelModel } from '../useGrandBoulePanel';
import { type GrandBouleVelocityEvent } from '../useGrandBoulePanelMidi';

type ControllerPanelOverrides = {
    lastVelocity?: number | null;
    lastVelocityEvent?: GrandBouleVelocityEvent | null;
    sustain?: number;
    clearLastVelocity?: () => void;
    resetMidiCalibration?: () => void;
};

function createMockActions(resetMidiCalibration: () => void): GrandBoulePanelModel['actions'] {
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
        resetMidiCalibration,
        setPerNoteParam: vi.fn(),
        resetPerNote: vi.fn(),
    };
}

function createPanelModel(overrides: ControllerPanelOverrides = {}): GrandBoulePanelModel {
    const baseState = createDefaultGrandBouleState();
    const state = {
        ...baseState,
        pedals: {
            ...baseState.pedals,
            sustain: overrides.sustain ?? 0.76,
        },
        midiCalibration: {
            velocityCurveExponent: 1.3,
            velocityFloor: 0.08,
            velocityCeiling: 0.96,
            ccSmoothingMs: 5,
            sustainThreshold: 0.15,
        },
    };
    const engine = resolveGrandBouleEngine({ deviceId: 'dev-1', tracks: [], runtimeControls: null });
    const resetMidiCalibration = overrides.resetMidiCalibration ?? vi.fn();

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
        velocityReadout: 'Linear',
        activeNotes: new Map(),
        lastVelocity: overrides.lastVelocity ?? null,
        lastVelocityEvent: overrides.lastVelocityEvent ?? null,
        lastNote: null,
        handlePreviewNote: () => undefined,
        resetNotes: () => {},
        clearLastVelocity: overrides.clearLastVelocity ?? vi.fn(),
        editorSection: 'controller',
        setEditorSection: () => {},
        editorSectionId: 'tabs',
        panelId: 'panel',
        visualizationId: 'viz',
        openVisualizations: [],
        toggleVisualization: () => {},
        pianoPreviewHeld: false,
        setPianoPreviewHeld: () => {},
        actions: createMockActions(resetMidiCalibration),
    };
}

describe('GrandBouleControllerTab', () => {
    it('renders the five calibration knobs with mockup readouts and no aftertouch control', () => {
        render(<GrandBouleControllerTab panel={createPanelModel()} />);

        expect(screen.getByRole('slider', { name: 'Velocity curve' })).toHaveAttribute('aria-valuetext', 'Hard');
        expect(screen.getByRole('slider', { name: 'Floor' })).toHaveAttribute('aria-valuetext', '8%');
        expect(screen.getByRole('slider', { name: 'Ceiling' })).toHaveAttribute('aria-valuetext', '96%');
        expect(screen.getByRole('slider', { name: 'Threshold' })).toHaveAttribute('aria-valuetext', '15%');
        expect(screen.getByRole('slider', { name: 'Smoothing' })).toHaveAttribute('aria-valuetext', '5 ms');
        expect(screen.getAllByRole('slider')).toHaveLength(5);
        expect(screen.queryByText(/aftertouch/i)).not.toBeInTheDocument();

        const dampers = screen.getByRole('region', { name: 'Dampers' });
        expect(within(dampers).getByText('95%')).toBeInTheDocument();
        expect(within(dampers).getByText('Lifted')).toBeInTheDocument();
        expect(within(dampers).getByText('Pedal at 76%')).toBeInTheDocument();
    });

    it('renders the empty velocity screen and Last note state before any note arrives', () => {
        render(<GrandBouleControllerTab panel={createPanelModel()} />);

        expect(screen.getByText('Play notes to calibrate')).toBeInTheDocument();
        expect(
            screen.getByRole('img', {
                name: 'Velocity played against velocity sent to the piano, no notes recorded yet',
            })
        ).toBeInTheDocument();

        const lastNote = screen.getByRole('region', { name: 'Last note' });
        expect(within(lastNote).getByText('\u2014')).toBeInTheDocument();
        expect(within(lastNote).getByText('Sent to the piano')).toBeInTheDocument();
        expect(within(lastNote).getByText('No note yet')).toBeInTheDocument();
    });

    it('updates Last note and histogram across consecutive identical velocities and clears on reset', () => {
        const clearLastVelocity = vi.fn();
        const resetMidiCalibration = vi.fn();
        const initial = createPanelModel({ clearLastVelocity, resetMidiCalibration });
        const { rerender } = render(<GrandBouleControllerTab panel={initial} />);

        const firstNote = createPanelModel({
            lastVelocity: 84,
            lastVelocityEvent: { deviceId: 'dev-1', velocity: 84, sequence: 1 },
            clearLastVelocity,
            resetMidiCalibration,
        });
        rerender(<GrandBouleControllerTab panel={firstNote} />);

        const lastNote = screen.getByRole('region', { name: 'Last note' });
        expect(within(lastNote).getByText('84')).toBeInTheDocument();
        expect(within(lastNote).getByText('66% of range')).toBeInTheDocument();
        expect(screen.queryByText('Play notes to calibrate')).not.toBeInTheDocument();
        expect(
            screen.getByRole('img', {
                name: 'Velocity played against velocity sent to the piano, with the last 1 note',
            })
        ).toBeInTheDocument();

        const repeatSameVelocity = createPanelModel({
            lastVelocity: 84,
            lastVelocityEvent: { deviceId: 'dev-1', velocity: 84, sequence: 2 },
            clearLastVelocity,
            resetMidiCalibration,
        });
        rerender(<GrandBouleControllerTab panel={repeatSameVelocity} />);
        expect(
            screen.getByRole('img', {
                name: 'Velocity played against velocity sent to the piano, with the last 2 notes',
            })
        ).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Reset defaults' }));
        expect(resetMidiCalibration).toHaveBeenCalledTimes(1);
        expect(clearLastVelocity).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Play notes to calibrate')).toBeInTheDocument();
        expect(
            screen.getByRole('img', {
                name: 'Velocity played against velocity sent to the piano, no notes recorded yet',
            })
        ).toBeInTheDocument();
    });
});
