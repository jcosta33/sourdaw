import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Container } from '#/infra/di/Container';

import { setWorkspaceEventBus, type WorkspaceEventBus } from '../../../useCases/workspaceEventBus';
import { useAppEventHandlers } from '../useAppEventHandlers';

// A minimal in-process bus: `on` records the handler keyed by event name so
// tests can fire it directly, mirroring how the real DI-backed bus dispatches.
type Handler = (payload: unknown) => void | Promise<void>;

function createFakeEventBus(): WorkspaceEventBus & { fire: (event: string, payload?: unknown) => void } {
    const handlersByEvent = new Map<string, Set<Handler>>();
    return {
        emit: vi.fn().mockResolvedValue(undefined),
        on: vi.fn((event: string, handler: Handler) => {
            const set = handlersByEvent.get(event) ?? new Set<Handler>();
            set.add(handler);
            handlersByEvent.set(event, set);
            return () => {
                handlersByEvent.get(event)?.delete(handler);
            };
        }),
        fire(event: string, payload?: unknown) {
            for (const handler of handlersByEvent.get(event) ?? []) {
                void handler(payload);
            }
        },
    };
}

describe('useAppEventHandlers', () => {
    let bus: ReturnType<typeof createFakeEventBus>;
    let onOpenAllProjects: ReturnType<typeof vi.fn<() => void>>;
    let onOpenDiagnosticReport: ReturnType<typeof vi.fn<() => void>>;
    let onOpenExport: ReturnType<typeof vi.fn<() => void>>;
    let onOpenPreferences: ReturnType<typeof vi.fn<() => void>>;

    beforeEach(() => {
        Container.clear();
        vi.clearAllMocks();
        bus = createFakeEventBus();
        setWorkspaceEventBus(bus);
        onOpenAllProjects = vi.fn<() => void>();
        onOpenDiagnosticReport = vi.fn<() => void>();
        onOpenExport = vi.fn<() => void>();
        onOpenPreferences = vi.fn<() => void>();
    });

    it('forwards dialog.openAllProjects to the onOpenAllProjects callback', () => {
        renderHook(() => useAppEventHandlers({ onOpenAllProjects, onOpenExport, onOpenPreferences }));

        bus.fire('dialog.openAllProjects');

        expect(onOpenAllProjects).toHaveBeenCalledTimes(1);
        expect(onOpenExport).not.toHaveBeenCalled();
        expect(onOpenPreferences).not.toHaveBeenCalled();
    });

    it('forwards dialog.openExport to the onOpenExport callback', () => {
        renderHook(() => useAppEventHandlers({ onOpenAllProjects, onOpenExport, onOpenPreferences }));

        bus.fire('dialog.openExport');

        expect(onOpenExport).toHaveBeenCalledTimes(1);
        expect(onOpenAllProjects).not.toHaveBeenCalled();
        expect(onOpenPreferences).not.toHaveBeenCalled();
    });

    it('forwards dialog.openPreferences to the onOpenPreferences callback', () => {
        renderHook(() => useAppEventHandlers({ onOpenAllProjects, onOpenExport, onOpenPreferences }));

        bus.fire('dialog.openPreferences');

        expect(onOpenPreferences).toHaveBeenCalledTimes(1);
        expect(onOpenAllProjects).not.toHaveBeenCalled();
        expect(onOpenExport).not.toHaveBeenCalled();
    });

    it('forwards dialog.openDiagnosticReport to the onOpenDiagnosticReport callback', () => {
        renderHook(() =>
            useAppEventHandlers({ onOpenAllProjects, onOpenDiagnosticReport, onOpenExport, onOpenPreferences })
        );

        bus.fire('dialog.openDiagnosticReport');

        expect(onOpenDiagnosticReport).toHaveBeenCalledTimes(1);
        expect(onOpenAllProjects).not.toHaveBeenCalled();
        expect(onOpenExport).not.toHaveBeenCalled();
        expect(onOpenPreferences).not.toHaveBeenCalled();
    });

    it('unsubscribes every listener on unmount so later events are inert', () => {
        const { unmount } = renderHook(() =>
            useAppEventHandlers({ onOpenAllProjects, onOpenExport, onOpenPreferences })
        );

        unmount();
        bus.fire('dialog.openAllProjects');
        bus.fire('dialog.openExport');
        bus.fire('dialog.openPreferences');

        expect(onOpenAllProjects).not.toHaveBeenCalled();
        expect(onOpenExport).not.toHaveBeenCalled();
        expect(onOpenPreferences).not.toHaveBeenCalled();
    });

    it('re-subscribes when the callbacks change identity', () => {
        const { rerender } = renderHook(
            ({ onAllProjects, onExport, onPreferences }) =>
                useAppEventHandlers({
                    onOpenAllProjects: onAllProjects,
                    onOpenExport: onExport,
                    onOpenPreferences: onPreferences,
                }),
            {
                initialProps: {
                    onAllProjects: onOpenAllProjects,
                    onExport: onOpenExport,
                    onPreferences: onOpenPreferences,
                },
            }
        );
        const nextOnOpenExport = vi.fn<() => void>();

        rerender({ onAllProjects: onOpenAllProjects, onExport: nextOnOpenExport, onPreferences: onOpenPreferences });
        bus.fire('dialog.openExport');

        expect(nextOnOpenExport).toHaveBeenCalledTimes(1);
        expect(onOpenExport).not.toHaveBeenCalled();
    });
});
