import { afterEach, describe, expect, it, vi } from 'vitest';

import { openProjectResource } from '../openProjectResource';

describe('openProjectResource', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each([
        ['licenses', '/legal/THIRD-PARTY-NOTICES.md'],
        ['source', 'https://github.com/jcosta33/sourdaw'],
        ['discussions', 'https://github.com/jcosta33/sourdaw/discussions'],
        ['bugReport', 'https://github.com/jcosta33/sourdaw/discussions/categories/bugs'],
    ] as const)('opens %s in a window that cannot reach the app', (resource, url) => {
        const open = vi.spyOn(window, 'open').mockImplementation(() => null);

        openProjectResource(resource);

        expect(open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener,noreferrer');
    });
});
