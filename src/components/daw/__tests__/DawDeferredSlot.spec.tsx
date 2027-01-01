import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawDeferredSlot } from '../DawDeferredSlot';

const fallback = <span>Plain strip</span>;

describe('DawDeferredSlot', () => {
    it('shows the fallback until what it loads has arrived', async () => {
        const arrival = Promise.withResolvers<string>();
        render(<DawDeferredSlot load={() => arrival.promise} fallback={fallback} onLoadError={vi.fn()} />);
        expect(screen.getByText('Plain strip')).toBeInTheDocument();

        await act(async () => {
            arrival.resolve('Window buttons');
            await arrival.promise;
        });

        expect(screen.getByText('Window buttons')).toBeInTheDocument();
        expect(screen.queryByText('Plain strip')).not.toBeInTheDocument();
    });

    it('keeps the fallback where there is nothing to put in its place', async () => {
        const arrival = Promise.withResolvers<null>();
        const onLoadError = vi.fn();
        render(<DawDeferredSlot load={() => arrival.promise} fallback={fallback} onLoadError={onLoadError} />);

        await act(async () => {
            arrival.resolve(null);
            await arrival.promise;
        });

        expect(screen.getByText('Plain strip')).toBeInTheDocument();
        expect(onLoadError).not.toHaveBeenCalled();
    });

    it('keeps the fallback and hands over the reason when the load fails', async () => {
        const failure = new Error('The code did not arrive');
        const load = () => Promise.reject(failure);
        const onLoadError = vi.fn();

        render(<DawDeferredSlot load={load} fallback={fallback} onLoadError={onLoadError} />);

        await vi.waitFor(() => expect(onLoadError).toHaveBeenCalledWith(failure));
        expect(screen.getByText('Plain strip')).toBeInTheDocument();
    });
});
