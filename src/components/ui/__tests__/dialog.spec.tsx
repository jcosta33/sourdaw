import { act, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import {
    Dialog,
    DialogTrigger,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogDescription,
    DialogFooter,
} from '../dialog';

describe('Dialog', () => {
    it('should render dialog content when open', () => {
        render(
            <Dialog open>
                <DialogContent showCloseButton={false} aria-describedby={undefined}>
                    <DialogHeader>
                        <DialogTitle>Hello</DialogTitle>
                        <DialogDescription>Details here</DialogDescription>
                    </DialogHeader>
                    <p>Body</p>
                    <DialogFooter>Actions</DialogFooter>
                </DialogContent>
            </Dialog>
        );
        expect(screen.getByText('Hello')).toBeInTheDocument();
        expect(screen.getByText('Details here')).toBeInTheDocument();
        expect(screen.getByText('Body')).toBeInTheDocument();
        expect(screen.getByText('Actions')).toBeInTheDocument();
    });

    it('dims what lies behind it without blurring it', () => {
        render(
            <Dialog open>
                <DialogContent showCloseButton={false} aria-describedby={undefined}>
                    <DialogTitle>Scrim</DialogTitle>
                </DialogContent>
            </Dialog>
        );

        const scrim = document.querySelector('[data-slot="dialog-overlay"]');
        expect(scrim).toHaveClass('bg-bg-scrim');
        expect(scrim?.className).not.toContain('backdrop-blur');
    });

    it('drops the browser outline on its content', () => {
        render(
            <Dialog open>
                <DialogContent showCloseButton={false} aria-describedby={undefined}>
                    <DialogTitle>Outline</DialogTitle>
                </DialogContent>
            </Dialog>
        );

        expect(screen.getByRole('dialog')).toHaveClass('outline-none');
    });

    it('provides a viewport-bounded workspace size for complex settings surfaces', () => {
        render(
            <Dialog open>
                <DialogContent size="workspace" showCloseButton={false} aria-describedby={undefined}>
                    <DialogTitle>Preferences</DialogTitle>
                </DialogContent>
            </Dialog>
        );

        const dialog = screen.getByRole('dialog');
        expect(dialog).toHaveClass(
            'h-[640px]',
            'max-h-[calc(100dvh-4rem)]',
            'w-[920px]',
            'max-w-[calc(100vw-4rem)]',
            'sm:max-w-[calc(100vw-4rem)]',
            'overflow-hidden'
        );
        expect(dialog).not.toHaveClass('sm:max-w-lg');
    });

    it('leaves the card to the caller with frame="none", carrying no surface class', () => {
        render(
            <Dialog open>
                <DialogContent frame="none" showCloseButton={false} aria-describedby={undefined}>
                    <DialogTitle>Unframed</DialogTitle>
                </DialogContent>
            </Dialog>
        );

        expect(screen.getByRole('dialog')).not.toHaveClass('daw-floating-surface');
    });
});

describe('Dialog focus return', () => {
    const Harness = ({ open, children }: { open: boolean; children?: React.ReactNode }) => (
        <>
            {children}
            <Dialog open={open}>
                <DialogContent showCloseButton={false} aria-describedby={undefined}>
                    <DialogTitle>Opened by a flag</DialogTitle>
                    <button type="button">Inside</button>
                </DialogContent>
            </Dialog>
            <main data-focus-landmark="" tabIndex={-1}>
                Workspace
            </main>
        </>
    );

    it('returns focus to the element that had it when no trigger exists', async () => {
        const opener = <button type="button">Opener</button>;
        const { rerender } = render(<Harness open={false}>{opener}</Harness>);
        screen.getByRole('button', { name: 'Opener' }).focus();

        rerender(<Harness open>{opener}</Harness>);
        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Inside' })).toHaveFocus();
        });
        rerender(<Harness open={false}>{opener}</Harness>);

        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Opener' })).toHaveFocus();
        });
    });

    it('returns to the trigger of the menu the opener lived in when that item is gone', async () => {
        const menu = (
            <>
                <button type="button" id="menu-trigger">
                    Menu trigger
                </button>
                <div role="menu" aria-labelledby="menu-trigger">
                    <button type="button" role="menuitem">
                        Item
                    </button>
                </div>
            </>
        );
        const { rerender } = render(<Harness open={false}>{menu}</Harness>);
        screen.getByRole('menuitem', { name: 'Item' }).focus();

        rerender(<Harness open>{menu}</Harness>);
        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Inside' })).toHaveFocus();
        });
        rerender(
            <Harness open>
                <button type="button" id="menu-trigger">
                    Menu trigger
                </button>
            </Harness>
        );
        rerender(
            <Harness open={false}>
                <button type="button" id="menu-trigger">
                    Menu trigger
                </button>
            </Harness>
        );

        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Menu trigger' })).toHaveFocus();
        });
    });

    it('falls back to the workspace landmark when the opener and its menu are gone', async () => {
        const { rerender } = render(
            <Harness open={false}>
                <button type="button">Transient</button>
            </Harness>
        );
        screen.getByRole('button', { name: 'Transient' }).focus();

        rerender(
            <Harness open>
                <button type="button">Transient</button>
            </Harness>
        );
        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Inside' })).toHaveFocus();
        });
        rerender(<Harness open />);
        rerender(<Harness open={false} />);

        await waitFor(() => {
            expect(screen.getByText('Workspace')).toHaveFocus();
        });
    });

    it('does not strand focus on body when the opener became disabled while the dialog was open', async () => {
        const ui = (disabled: boolean, open: boolean) => (
            <Harness open={open}>
                <button type="button" disabled={disabled}>
                    Opener
                </button>
            </Harness>
        );
        const { rerender } = render(ui(false, false));
        screen.getByRole('button', { name: 'Opener' }).focus();

        rerender(ui(false, true));
        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Inside' })).toHaveFocus();
        });
        rerender(ui(true, true));
        rerender(ui(true, false));

        await waitFor(() => {
            expect(screen.getByText('Workspace')).toHaveFocus();
        });
    });

    it('preserves live focus when focus moves before the close timer runs after the opener is removed', async () => {
        const { rerender } = render(
            <Harness open={false}>
                <button type="button">Opener</button>
                <button type="button">Survivor</button>
            </Harness>
        );
        screen.getByRole('button', { name: 'Opener' }).focus();

        rerender(
            <Harness open>
                <button type="button">Opener</button>
                <button type="button">Survivor</button>
            </Harness>
        );
        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Inside' })).toHaveFocus();
        });

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            rerender(
                <Harness open={false}>
                    <button type="button">Survivor</button>
                </Harness>
            );
            expect(vi.getTimerCount()).toBeGreaterThan(0);

            const survivor = screen.getByRole('button', { name: 'Survivor' });
            survivor.focus();
            expect(survivor).toHaveFocus();

            act(() => {
                vi.runOnlyPendingTimers();
            });
            expect(vi.getTimerCount()).toBe(0);

            expect(survivor).toHaveFocus();
            expect(screen.getByText('Workspace')).not.toHaveFocus();
        } finally {
            vi.useRealTimers();
        }
    });

    it(
        'preserves live focus and cancels Radix restore when focus moves before the close timer runs with a mounted trigger',
        async () => {
            const TriggerHarness = ({ open }: { open: boolean }) => (
                <>
                    <Dialog open={open}>
                        <DialogTrigger asChild>
                            <button type="button">Opener</button>
                        </DialogTrigger>
                        <DialogContent showCloseButton={false} aria-describedby={undefined}>
                            <DialogTitle>Opened with a trigger</DialogTitle>
                            <button type="button">Inside</button>
                        </DialogContent>
                    </Dialog>
                    <button type="button">Survivor</button>
                    <main data-focus-landmark="" tabIndex={-1}>
                        Workspace
                    </main>
                </>
            );

            const { rerender } = render(<TriggerHarness open={false} />);
            screen.getByRole('button', { name: 'Opener' }).focus();

            rerender(<TriggerHarness open />);
            await waitFor(() => {
                expect(screen.getByRole('button', { name: 'Inside' })).toHaveFocus();
            });

            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            try {
                rerender(<TriggerHarness open={false} />);
                expect(vi.getTimerCount()).toBeGreaterThan(0);

                const survivor = screen.getByRole('button', { name: 'Survivor' });
                survivor.focus();
                expect(survivor).toHaveFocus();

                act(() => {
                    vi.runOnlyPendingTimers();
                });
                expect(vi.getTimerCount()).toBe(0);

                expect(survivor).toHaveFocus();
                expect(screen.getByRole('button', { name: 'Opener' })).not.toHaveFocus();
                expect(screen.getByText('Workspace')).not.toHaveFocus();
            } finally {
                vi.useRealTimers();
            }
        }
    );
});
