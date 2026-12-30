import { type ReactElement, type ReactNode, useEffect, useRef } from 'react';

import { DawUnlitWindow } from '#/components/daw/DawUnlitWindow';

import { ProjectLoadingPanel } from './ProjectLoadingPanel';

/**
 * Full-screen loading overlay shown while the project bootstraps
 * (Faust WASM compilation, device creation, audio graph wiring).
 */
export const ProjectLoadingOverlay = ({ titleStrip }: { titleStrip?: ReactNode }): ReactElement => {
    const overlayRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        overlayRef.current?.focus({ preventScroll: true });
    }, []);

    return (
        <div
            ref={overlayRef}
            tabIndex={-1}
            role="status"
            aria-live="polite"
            aria-busy="true"
            aria-label="Loading project"
            className="fixed inset-0 z-[9999] outline-none"
        >
            <DawUnlitWindow titleStrip={titleStrip}>
                <ProjectLoadingPanel projectName="Sourdaw" />
            </DawUnlitWindow>
        </div>
    );
};
