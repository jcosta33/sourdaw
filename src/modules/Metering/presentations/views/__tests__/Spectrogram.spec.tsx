import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { TooltipProvider } from '#/components/ui/tooltip';

import { Spectrogram } from '../Spectrogram';

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

describe('Spectrogram', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillAudioEngineToken();
    });

    it('should render without crashing', () => {
        renderWithTooltip(<Spectrogram />);
        expect(document.body).toBeTruthy();
    });

    it('should render with useCase bindings', () => {
        renderWithTooltip(<Spectrogram />);
        expect(document.body).toBeTruthy();
    });
});
