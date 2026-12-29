import { beforeEach, describe, it, expect, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    newProject: vi.fn(),
}));

vi.mock('../../../projectPersistence/newProject', () => ({ newProject: mocks.newProject }));

import { templates } from '../helpers';

describe('helpers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('exposes the empty project template', () => {
        const empty = templates.find((template) => template.id === 'empty');
        expect(empty).toBeDefined();
        expect(empty?.category).toBe('empty');
    });

    it('forwards caller options from the empty template to newProject', async () => {
        mocks.newProject.mockResolvedValueOnce(false);
        const shouldProceed = (): boolean => true;
        const empty = templates.find((template) => template.id === 'empty');
        expect(empty).toBeDefined();

        await expect(empty!.create({ shouldProceed })).resolves.toBe(false);

        expect(mocks.newProject).toHaveBeenCalledExactlyOnceWith('Untitled', { shouldProceed });
    });

    it('exposes all nine genre templates with non-empty descriptions', () => {
        const expectedIds = [
            'pop-song',
            'hiphop-trap',
            'edm',
            'rock-band',
            'lofi',
            'cinematic',
            'podcast',
            'singer-songwriter',
            'ambient',
        ] as const;
        for (const id of expectedIds) {
            const entry = templates.find((template) => template.id === id);
            expect(entry, `missing template ${id}`).toBeDefined();
            expect(entry?.description.length).toBeGreaterThan(20);
            expect(typeof entry?.create).toBe('function');
        }
    });

    it('exposes all four bundled demos with executable app-action templates', () => {
        const demos = templates.filter((template) => template.category === 'demo');

        expect(demos.map((template) => template.id)).toEqual([
            'demo-nebula-drift',
            'demo-concrete-pulse',
            'demo-glass-canopy',
            'demo-amber-crumb',
        ]);
        expect(demos[0]).toMatchObject({
            name: 'Nebula Drift',
            executionBoundary: 'app-action',
        });
        expect(demos[1]).toMatchObject({
            name: 'Concrete Pulse',
            executionBoundary: 'app-action',
        });
        expect(demos[1]?.description).toContain('132 BPM F-minor techno');
        expect(typeof demos[1]?.create).toBe('function');
        expect(demos[2]).toMatchObject({
            name: 'Glass Canopy',
            executionBoundary: 'app-action',
        });
        expect(demos[2]?.description).toContain('74 BPM D-major orchestral');
        expect(demos[2]?.description).toContain('ten expressive Levain string layers');
        expect(typeof demos[2]?.create).toBe('function');
        expect(demos[3]).toMatchObject({
            name: 'Amber Crumb',
            executionBoundary: 'app-action',
        });
        expect(demos[3]?.description).toContain('84 BPM D-Dorian boom-bap');
        expect(demos[3]?.description).toContain('24 editable MIDI tracks');
        expect(demos[3]?.description).toContain('16-pad Toaster kit + 8 bass, keys, and texture parts');
        expect(typeof demos[3]?.create).toBe('function');
    });
});
