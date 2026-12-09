import { beforeEach, describe, expect, it, vi } from 'vitest';

type PortModule = typeof import('../agentProjectInspectionPort');

const input = { projectDocument: {}, targetIds: ['track-1'] };

function inspection(label: string) {
    return { audioGraphValid: true, projectInvariantsValid: true, targetFingerprints: { 'track-1': label } };
}

describe('agentProjectInspectionPort', () => {
    let port: PortModule['agentProjectInspectionPort'];

    beforeEach(async () => {
        // A fresh module graph holds an unfilled port; the shared spec fixture fills only the first one.
        vi.resetModules();
        port = (await import('../agentProjectInspectionPort')).agentProjectInspectionPort;
    });

    it('throws naming the port, the fill and its registrar while no provider is registered', () => {
        expect(() => port.inspector()).toThrow('agentProjectInspectionPort.inspector');
        expect(() => port.inspector()).toThrow(
            'agentProjectInspectionPort.setProvider() from registerCorePorts() in src/app/bootstrap.ts'
        );
    });

    it('serves the inspection the provider answers', () => {
        port.setProvider(() => inspection('first'));

        expect(port.inspector()(input)).toEqual(inspection('first'));
    });

    it('hands the provider the document and targets it is asked about', () => {
        const provider = vi.fn(() => inspection('first'));
        port.setProvider(provider);

        port.inspector()(input);

        expect(provider).toHaveBeenCalledExactlyOnceWith(input);
    });

    it('a second fill replaces the first', () => {
        port.setProvider(() => inspection('first'));
        port.setProvider(() => inspection('second'));

        expect(port.inspector()(input)).toEqual(inspection('second'));
    });
});
