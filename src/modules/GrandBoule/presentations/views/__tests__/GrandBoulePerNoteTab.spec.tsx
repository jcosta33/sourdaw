import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PER_NOTE_UNAVAILABLE_NOTICE, PER_NOTE_UNAVAILABLE_TOOLTIP } from '../../helpers/grandBoulePerNoteModel';
import { GrandBoulePerNoteTab } from '../GrandBoulePerNoteTab';
import { type GrandBoulePanelModel } from '../useGrandBoulePanel';

function makePanelModel(): GrandBoulePanelModel {
    return {
        deviceId: 'dev-1',
        engineReady: true,
        analyser: null,
        engineSampleRate: 48_000,
        config: {
            masterGain: 0.1,
            soundboardSend: 0.6,
            sympatheticSend: 0.25,
            lidPosition: 0.8,
            micPosition: 1,
            stretchAmount: 1,
            attackBite: 1,
        },
        parameters: {
            velocityCurve: 1,
            hammerHardness: 0.5,
            stereoWidth: 0.7,
            toneTilt: 0,
        },
        pedals: {
            sustain: 0.76,
            unaCorda: false,
            sostenuto: false,
        },
        morph: {
            modelA: 'balanced-grand',
            modelB: 'singing-grand',
            morphPosition: 0.3,
            layerBalance: 0,
            enabled: true,
        },
        temperament: 3,
        midiCalibration: {
            velocityCurveExponent: 1,
            velocityFloor: 0,
            velocityCeiling: 1,
            ccSmoothingMs: 5,
            sustainThreshold: 0.15,
        },
        perNoteOverrides: new Map(),
        lastVelocity: 84,
        actions: {
            setPerNoteParam: vi.fn(),
            resetPerNote: vi.fn(),
        },
    } as unknown as GrandBoulePanelModel;
}

describe('GrandBoulePerNoteTab', () => {
    beforeEach(() => {
        vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1168, 415));
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders nothing when hidden so opening Piano tab skips per-note simulation', () => {
        const { container } = render(<GrandBoulePerNoteTab panel={makePanelModel()} isVisible={false} />);
        expect(container.firstChild).toBeNull();
    });

    it('renders honest switched-off state with all 8 knobs disabled, Reset key disabled, and C4 metrics', () => {
        render(<GrandBoulePerNoteTab panel={makePanelModel()} isVisible />);

        expect(screen.getByText(PER_NOTE_UNAVAILABLE_NOTICE)).toBeVisible();
        expect(screen.getByText('Partials at the strike, velocity 84')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Reset key' })).toBeDisabled();

        const knobNames = ['Hardness', 'Mass', 'Strike', 'Stiffness', 'Brightness', 'Damper', 'Sympathetic', 'Bridge'];
        for (const knobName of knobNames) {
            const slider = screen.getByRole('slider', { name: knobName });
            expect(slider).toHaveAttribute('aria-disabled', 'true');
            expect(slider).toHaveAttribute('title', PER_NOTE_UNAVAILABLE_TOOLTIP);
        }

        const result = within(screen.getByRole('region', { name: 'Result' }));
        expect(result.getByText('As built')).toBeInTheDocument();
        expect(result.queryByText('Now')).not.toBeInTheDocument();
        expect(result.getByText('2.4 ms')).toBeInTheDocument();
        expect(result.getByText('8.0')).toBeInTheDocument();
        expect(result.getByText('84 ct')).toBeInTheDocument();
        expect(result.getByText('0.0 dB')).toBeInTheDocument();
        expect(result.getByText('3.0 s')).toBeInTheDocument();
    });

    it('allows selecting keys via stepper buttons, keyboard slider, and SVG clicks', () => {
        render(<GrandBoulePerNoteTab panel={makePanelModel()} isVisible />);

        expect(screen.getByText('40 of 88')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Key above' }));
        expect(screen.getByText('41 of 88')).toBeInTheDocument();
        expect(screen.getAllByText('C\u266F4').length).toBeGreaterThanOrEqual(1);

        fireEvent.click(screen.getByRole('button', { name: 'Key below' }));
        expect(screen.getByText('40 of 88')).toBeInTheDocument();

        const keybed = screen.getByRole('slider', { name: 'Selected key' });
        fireEvent.keyDown(keybed, { key: 'Home' });
        expect(screen.getByText('1 of 88')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Key below' })).toBeDisabled();

        fireEvent.keyDown(keybed, { key: 'End' });
        expect(screen.getByText('88 of 88')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Key above' })).toBeDisabled();

        const mapSvg = screen.getByRole('img', {
            name: 'Partials and per-note settings of all 88 keys. Click a key to choose it.',
        });
        fireEvent.pointerDown(mapSvg, { clientX: 82 + 39 * 12.15 + 5, clientY: 100 });
        expect(screen.getByText('40 of 88')).toBeInTheDocument();
    });
});
