import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { isModalSurfaceOpen } from '#/utils/UI/modalSurfaces';

import { ProjectLoadFailureOverlay } from '../ProjectLoadFailureOverlay';

describe('ProjectLoadFailureOverlay', () => {
    it('counts as an open modal surface for as long as it is on screen', () => {
        const { unmount } = render(
            <ProjectLoadFailureOverlay message="The file is damaged." projectName="Demo" onReload={vi.fn()} />
        );
        expect(isModalSurfaceOpen()).toBe(true);

        unmount();

        expect(isModalSurfaceOpen()).toBe(false);
    });
});
