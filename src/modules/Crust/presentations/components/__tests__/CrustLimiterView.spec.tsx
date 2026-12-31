import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { openKnobGestures } from '../../../__tests__/openKnobGestures';
import { DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustLimiterView } from '../CrustLimiterView';

function renderView() {
    return render(
        <CrustLimiterView patch={DEFAULT_CRUST_PATCH} setParam={vi.fn()} gestures={openKnobGestures()}>
            <p>Level readings</p>
        </CrustLimiterView>
    );
}

const byDocumentOrder = (first: Node, second: Node): number =>
    first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;

describe('Crust Limiter view', () => {
    it('says each knob finely enough to hear a fine step, with its unit', () => {
        const fineSteps = {
            lookahead: 2.01,
            attack: 2.55,
            attackAuto: false,
            release: 100.5,
            releaseAuto: false,
            scHpfEnabled: true,
            scHpfFreq: 60.1,
            satEnabled: true,
            satDrive: 4.01,
            satMix: 30.1,
        };
        render(
            <CrustLimiterView
                patch={{ ...DEFAULT_CRUST_PATCH, ...fineSteps }}
                setParam={vi.fn()}
                gestures={openKnobGestures()}
            >
                <p>Level readings</p>
            </CrustLimiterView>
        );
        const spoken = {
            Lookahead: '2.01 ms',
            Attack: '2.55 ms',
            Release: '100.5 ms',
            Frequency: '60.1 Hz',
            Drive: '4.01 dB',
            Mix: '30.1%',
        };

        for (const [name, text] of Object.entries(spoken)) {
            expect(screen.getByRole('slider', { name })).toHaveAttribute('aria-valuetext', text);
        }
    });

    it('reads the left column, then the level readings, then the detector and the saturator', () => {
        renderView();
        const parts = [
            screen.getByRole('group', { name: 'Limiter algorithm' }),
            screen.getByRole('slider', { name: 'Release' }),
            screen.getByText('Level readings'),
            screen.getByRole('heading', { level: 2, name: 'Detector' }),
            screen.getByRole('group', { name: 'Saturation type' }),
            screen.getByRole('img', { name: /^Saturation curve/u }),
        ];

        expect(Array.from(parts).sort(byDocumentOrder)).toEqual(parts);
    });

    it('heads Algorithm, Timing and Detector in an opaque foreground', () => {
        renderView();

        for (const name of ['Algorithm', 'Timing', 'Detector']) {
            const heading = screen.getByRole('heading', { level: 2, name });
            expect(heading, name).toHaveClass('text-text-primary');
            expect(heading.className, name).not.toMatch(/text-text-primary\//u);
        }
    });

    it('prints every knob name and the note in an opaque foreground', () => {
        renderView();
        const names = [
            'Lookahead',
            'Attack',
            'Release',
            'Link transients',
            'Link release',
            'Frequency',
            'Drive',
            'Mix',
            'After one 6 dB hit, 0.5 s',
        ];

        for (const name of names) {
            const label = screen.getByText(name);
            expect(label, name).toHaveClass('text-text-tertiary');
            expect(label.className, name).not.toMatch(/text-text-tertiary\//u);
        }
    });
});
