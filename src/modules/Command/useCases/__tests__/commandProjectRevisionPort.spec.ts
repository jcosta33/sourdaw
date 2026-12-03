import { beforeEach, describe, expect, it, vi } from 'vitest';

type PortModule = typeof import('../commandProjectRevisionPort');

describe('commandProjectRevisionPort', () => {
    let port: PortModule['commandProjectRevisionPort'];

    beforeEach(async () => {
        // A fresh module graph holds an unfilled port; the shared spec fixture fills only the first one.
        vi.resetModules();
        port = (await import('../commandProjectRevisionPort')).commandProjectRevisionPort;
    });

    describe('while unfilled', () => {
        it('throws naming the provider fill and its registrar when the revision is captured', () => {
            expect(() => port.capture()).toThrow(
                'commandProjectRevisionPort.setProvider() from registerCorePorts() in src/app/bootstrap.ts'
            );
        });

        it('throws naming the matcher fill and its registrar when a live match is asked', () => {
            port.setProvider(() => 'revision-live');

            expect(() => port.matchesLiveIgnoringSaveWrites('revision-live')).toThrow(
                'commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites() from registerCorePorts() in src/app/bootstrap.ts'
            );
        });

        it('throws naming the provider fill when a mutation authorization is captured', () => {
            expect(() => port.captureMutationAuthorization()).toThrow(
                'commandProjectRevisionPort.setProvider() from registerCorePorts() in src/app/bootstrap.ts'
            );
        });

        it('throws naming the authority fill and its registrar when a provider is filled but no authority is', () => {
            port.setProvider(() => 'revision-live');

            expect(() => port.captureMutationAuthorization()).toThrow(
                'commandProjectRevisionPort.configureMutationAuthority() from registerKernelPorts() in src/app/registerKernelPorts.ts'
            );
        });
    });

    describe('the provider fill', () => {
        it('serves the revision it was given', () => {
            port.setProvider(() => 'revision-live');

            expect(port.capture()).toBe('revision-live');
        });

        it('is replaced by a second fill', () => {
            port.setProvider(() => 'revision-first');
            port.setProvider(() => 'revision-second');

            expect(port.capture()).toBe('revision-second');
        });
    });

    describe('the live matcher fill', () => {
        it('answers alone, even for the exact live revision, which a write not yet in the heads may have changed', () => {
            port.setProvider(() => 'revision-live');
            port.setLiveMatchIgnoringSaveWrites(() => false);

            expect(port.matchesLiveIgnoringSaveWrites('revision-live')).toBe(false);
        });

        it('defers a different revision to the matcher, which answers for content', () => {
            port.setProvider(() => 'revision-live');
            port.setLiveMatchIgnoringSaveWrites((revision) => revision === 'revision-before-save');

            expect(port.matchesLiveIgnoringSaveWrites('revision-before-save')).toBe(true);
            expect(port.matchesLiveIgnoringSaveWrites('revision-before-edit')).toBe(false);
        });

        it('is replaced by a second fill', () => {
            port.setLiveMatchIgnoringSaveWrites(() => true);
            port.setLiveMatchIgnoringSaveWrites(() => false);

            expect(port.matchesLiveIgnoringSaveWrites('revision-any')).toBe(false);
        });
    });

    describe('the captured mutation authority', () => {
        const unownedAuthority = {
            revisionProvider: () => 'other-source',
            captureMutationAuthorization: () => () => true,
        };

        it('supports only exact revision equality for a provider the authority does not own', () => {
            let revision = 'base';
            port.configureMutationAuthority(unownedAuthority);
            port.setProvider(() => revision);
            const isAuthorized = port.captureMutationAuthorization();
            expect(isAuthorized()).toBe(true);
            revision = 'changed';
            expect(isAuthorized()).toBe(false);
        });

        it('invalidates a captured guard when its provider is replaced and restored', () => {
            const source = () => 'base';
            port.configureMutationAuthority(unownedAuthority);
            port.setProvider(source);
            const isAuthorized = port.captureMutationAuthorization();
            port.setProvider(() => 'base');
            port.setProvider(source);
            expect(isAuthorized()).toBe(false);
        });

        it('does not borrow the authority of a different revision provider', () => {
            const capture = vi.fn(() => {
                throw new Error('Wrong source authority');
            });
            port.configureMutationAuthority({
                revisionProvider: () => 'real',
                captureMutationAuthorization: capture,
            });
            let synthetic = 'synthetic';
            port.setProvider(() => synthetic);
            const isAuthorized = port.captureMutationAuthorization();
            expect(isAuthorized()).toBe(true);
            synthetic = 'changed';
            expect(isAuthorized()).toBe(false);
            expect(capture).not.toHaveBeenCalled();
        });

        it('uses the authority associated with the provider', () => {
            const source = () => 'base';
            let authorized = true;
            const capture = vi.fn((_options: { rejectForeignPendingWrites: true }) => () => authorized);
            const descriptor = { revisionProvider: source, captureMutationAuthorization: capture };
            port.configureMutationAuthority(descriptor);
            port.setProvider(source);
            const isAuthorized = port.captureMutationAuthorization();
            expect(capture).toHaveBeenCalledExactlyOnceWith({ rejectForeignPendingWrites: true });
            expect(isAuthorized()).toBe(true);
            authorized = false;
            expect(isAuthorized()).toBe(false);
        });

        it('accepts the same authority a second time and refuses a different one', () => {
            const source = () => 'base';
            const capture = vi.fn((_options: { rejectForeignPendingWrites: true }) => () => true);
            const descriptor = { revisionProvider: source, captureMutationAuthorization: capture };
            port.configureMutationAuthority(descriptor);

            expect(() =>
                port.configureMutationAuthority({
                    revisionProvider: descriptor.revisionProvider,
                    captureMutationAuthorization: descriptor.captureMutationAuthorization,
                })
            ).not.toThrow();
            expect(() => port.configureMutationAuthority({ ...descriptor, revisionProvider: () => 'other' })).toThrow(
                'differs'
            );
            expect(() =>
                port.configureMutationAuthority({ ...descriptor, captureMutationAuthorization: () => () => true })
            ).toThrow('differs');
        });
    });
});
