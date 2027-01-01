import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { OverallLevel, TrackLevelsList } from '../MixAnalysisSections';

describe('MixAnalysisSections', () => {
    it('should render', () => {
        render(<OverallLevel level={{ peakDb: -3.2, rmsDb: -12.4 }} />);
        expect(screen.getByText(/master level/i)).toBeInTheDocument();
    });

    it('underlines the peak of a clipping track only', () => {
        const track = { rmsDb: -12, isMuted: false, isSoloed: false };
        render(
            <TrackLevelsList
                trackLevels={[
                    { ...track, trackId: 'hot', trackName: 'Kick', peakDb: 0.4, isClipping: true },
                    { ...track, trackId: 'safe', trackName: 'Bass', peakDb: -6, isClipping: false },
                ]}
            />
        );
        expect(screen.getByText('0.4 dB')).toHaveClass('underline');
        expect(screen.getByText('-6.0 dB')).not.toHaveClass('underline');
    });
});
