import { createPortal } from 'react-dom';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { installExternalFileDropGuard } from '../installExternalFileDropGuard';

function dragEvent(type: string, types: string[]): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types } });
    return event;
}

describe('external file drop guard', () => {
    it('cancels file defaults through a portaled dialog while preserving target handling', () => {
        const onDrop = vi.fn();
        const dispose = installExternalFileDropGuard();

        try {
            render(createPortal(<div role="dialog" aria-label="Delete Track" />, document.body));
            const dialog = screen.getByRole('dialog', { name: 'Delete Track' });
            dialog.addEventListener('drop', onDrop);

            const dragOver = dragEvent('dragover', ['Files']);
            const drop = dragEvent('drop', ['Files']);
            fireEvent(dialog, dragOver);
            fireEvent(dialog, drop);

            expect(dragOver.defaultPrevented).toBe(true);
            expect(drop.defaultPrevented).toBe(true);
            expect(onDrop).toHaveBeenCalledOnce();

            const timeline = document.createElement('div');
            const importFile = vi.fn();
            timeline.addEventListener('drop', importFile);
            document.body.append(timeline);
            try {
                const timelineDrop = dragEvent('drop', ['Files']);
                fireEvent(timeline, timelineDrop);
                expect(importFile).toHaveBeenCalledOnce();
                expect(timelineDrop.defaultPrevented).toBe(true);
            } finally {
                timeline.remove();
            }
        } finally {
            dispose();
        }
    });

    it('leaves internal drags alone and removes its listeners on disposal', () => {
        const target = document.createElement('div');
        document.body.append(target);
        const dispose = installExternalFileDropGuard();

        try {
            const internal = dragEvent('drop', ['application/x-sourdaw-clip']);
            fireEvent(target, internal);
            expect(internal.defaultPrevented).toBe(false);

            dispose();
            const fileDrop = dragEvent('drop', ['Files']);
            fireEvent(target, fileDrop);
            expect(fileDrop.defaultPrevented).toBe(false);
        } finally {
            dispose();
            target.remove();
        }
    });
});
