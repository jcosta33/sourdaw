import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawFailureScreen } from '../DawFailureScreen';

describe('DawFailureScreen', () => {
    it('names its alert by the title and shows the advice, message, note and keys in that order', () => {
        render(
            <DawFailureScreen
                title="It stopped"
                titleId="failure-title"
                intro="Try again."
                detail="boom"
                detailId="failure-detail"
                note="Nothing was lost."
                role="alert"
                actions={<button type="button">Reload</button>}
            />
        );

        const alert = screen.getByRole('alert', { name: 'It stopped' });
        expect(screen.getByText('boom')).toHaveAttribute('id', 'failure-detail');
        expect(alert).toHaveTextContent('It stoppedTry again.boomNothing was lost.Reload');
    });

    it('draws no message field when there is no technical message', () => {
        const { container } = render(
            <DawFailureScreen title="It stopped" titleId="failure-title" note="Reload the app." actions={null} />
        );

        expect(container.querySelectorAll('section p')).toHaveLength(1);
    });
});
