import { describe, expect, it } from 'vitest';

import * as arrangementStores from '#/modules/Arrangement/stores';
import * as arrangementUseCases from '#/modules/Arrangement/useCases';
import * as crdtViews from '#/modules/CrdtDocument/presentations/views';
import * as fermenterStores from '#/modules/Fermenter/stores';
import * as grinderUseCases from '#/modules/Grinder/useCases';

describe('module contract barrels', () => {
    describe('Grinder useCases barrel', () => {
        it('exposes the public param-bridge and Neural-library use cases as functions', () => {
            expect(grinderUseCases.recallGrinderSnapshotWithAudio).toBeTypeOf('function');
            expect(grinderUseCases.moveGrinderPedalInChainWithAudio).toBeTypeOf('function');
            expect(grinderUseCases.removeGrinderNeuralModel).toBeTypeOf('function');
            expect(grinderUseCases.exportGrinderNeuralModel).toBeTypeOf('function');
        });

        it('keeps syncGrinderPatchToAudio off the public surface', () => {
            expect('syncGrinderPatchToAudio' in grinderUseCases).toBe(false);
        });
    });

    describe('timeline zoom public contract', () => {
        it('exposes the owning view operation and keeps the store writer private', () => {
            expect(arrangementUseCases.zoomTimelineBy).toBeTypeOf('function');
            expect(arrangementStores).not.toHaveProperty('zoomTimeline');
        });
    });

    describe('Arrangement useCases barrel', () => {
        it('exposes getMixRecipeCatalog as a function', () => {
            expect(arrangementUseCases.getMixRecipeCatalog).toBeTypeOf('function');
        });
    });

    describe('Arrangement stores barrel', () => {
        it('exposes trackStore with the reactive store interface', () => {
            expect(arrangementStores.trackStore).toBeDefined();
            expect(arrangementStores.trackStore.subscribe).toBeTypeOf('function');
            expect(arrangementStores.trackStore.subscribeReact).toBeTypeOf('function');
            expect(arrangementStores.trackStore.set).toBeTypeOf('function');
            expect(arrangementStores.trackStore.getSnapshot).toBeTypeOf('function');
            expect(arrangementStores.trackStore.value).toBeDefined();
        });
    });

    describe('Fermenter stores barrel', () => {
        it('exposes fermenterStore with the reactive store interface', () => {
            expect(fermenterStores.fermenterStore).toBeDefined();
            expect(fermenterStores.fermenterStore.subscribe).toBeTypeOf('function');
            expect(fermenterStores.fermenterStore.set).toBeTypeOf('function');
            expect(fermenterStores.fermenterStore.value).toBeDefined();
        });
    });

    describe('CrdtDocument presentations/views barrel', () => {
        // Regression: MergeResultDialog was tested but never re-exported from the
        // module's public surface (presentations/views/index.ts), making it
        // unreachable to any consumer. Keep it on the barrel.
        it('exposes MergeResultDialog as a function', () => {
            expect(crdtViews.MergeResultDialog).toBeTypeOf('function');
        });
    });
});
