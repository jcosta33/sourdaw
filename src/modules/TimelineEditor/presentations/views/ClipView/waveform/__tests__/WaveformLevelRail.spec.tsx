import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { WaveformLevelRail } from '../WaveformLevelRail';

describe('WaveformLevelRail', () => {
    it.each([
        [1, '0.0 dB'],
        [0.841, '−1.5 dB'],
        [0, '−∞ dB'],
    ])('writes a clip gain of %s as %s', (clipGain, text) => {
        render(<WaveformLevelRail height={219} clipGain={clipGain} />);

        expect(screen.getByText(text)).toBeInTheDocument();
    });
});
