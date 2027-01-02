import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeIndexedDb } from '../../../__tests__/fakeIndexedDb';

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_PROJECT_ID = '99999999-8888-4777-8666-555555555555';
const STORAGE_KEY = `sourdaw:saved-project-witness:${PROJECT_ID}`;

describe('lastSavedProjectWitnessStore', () => {
    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    it('returns null when no witness record exists', async () => {
        installFakeIndexedDb();
        const { lastSavedProjectWitnessStore } = await import('../lastSavedProjectWitnessStore');

        await expect(lastSavedProjectWitnessStore.read(PROJECT_ID)).resolves.toBeNull();
    });

    it('round-trips a written witness and removes it on delete', async () => {
        const controls = installFakeIndexedDb();
        const { lastSavedProjectWitnessStore } = await import('../lastSavedProjectWitnessStore');
        const witness = JSON.stringify({ documents: [{ docId: 'root', heads: ['head-a'] }] });

        await lastSavedProjectWitnessStore.write(PROJECT_ID, witness);
        expect(controls.values.has(STORAGE_KEY)).toBe(true);
        await expect(lastSavedProjectWitnessStore.read(PROJECT_ID)).resolves.toBe(witness);

        await lastSavedProjectWitnessStore.remove(PROJECT_ID);
        expect(controls.values.has(STORAGE_KEY)).toBe(false);
        await expect(lastSavedProjectWitnessStore.read(PROJECT_ID)).resolves.toBeNull();
    });

    it('rejects malformed, mismatched, and empty witness records', async () => {
        const controls = installFakeIndexedDb();
        const { lastSavedProjectWitnessStore } = await import('../lastSavedProjectWitnessStore');

        await expect(lastSavedProjectWitnessStore.read('')).resolves.toBeNull();

        controls.values.set(STORAGE_KEY, '{not-json');
        await expect(lastSavedProjectWitnessStore.read(PROJECT_ID)).resolves.toBeNull();

        controls.values.set(STORAGE_KEY, JSON.stringify(['unexpected-array']));
        await expect(lastSavedProjectWitnessStore.read(PROJECT_ID)).resolves.toBeNull();

        controls.values.set(STORAGE_KEY, JSON.stringify({ version: 2, projectId: PROJECT_ID, witness: 'w' }));
        await expect(lastSavedProjectWitnessStore.read(PROJECT_ID)).resolves.toBeNull();

        controls.values.set(STORAGE_KEY, JSON.stringify({ version: 1, projectId: OTHER_PROJECT_ID, witness: 'w' }));
        await expect(lastSavedProjectWitnessStore.read(PROJECT_ID)).resolves.toBeNull();

        controls.values.set(STORAGE_KEY, JSON.stringify({ version: 1, projectId: PROJECT_ID, witness: 123 }));
        await expect(lastSavedProjectWitnessStore.read(PROJECT_ID)).resolves.toBeNull();

        controls.values.set(STORAGE_KEY, JSON.stringify({ version: 1, projectId: PROJECT_ID, witness: '' }));
        await expect(lastSavedProjectWitnessStore.read(PROJECT_ID)).resolves.toBeNull();
    });
});
