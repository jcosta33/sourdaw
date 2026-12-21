import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { importDawProject } from '../importDawProject';

const mocks = vi.hoisted(() => ({ abandon: vi.fn(), apply: vi.fn(), notify: vi.fn(), warn: vi.fn() }));
let transactionCurrent = true;
let shouldProceed = true;
vi.mock('#/modules/Project/useCases', () => ({
    runProjectLoadTransaction: () => ({ canActivate: () => transactionCurrent, abandon: mocks.abandon }),
    applyImportedProjectData: mocks.apply,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notify }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));

class ControlledWorker {
    static instances: ControlledWorker[] = [];
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: ((event: MessageEvent) => void) | null = null;
    postMessage = vi.fn();
    terminate = vi.fn();
    constructor() {
        ControlledWorker.instances.push(this);
    }
}

beforeEach(() => {
    ControlledWorker.instances = [];
    transactionCurrent = true;
    shouldProceed = true;
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('Worker', ControlledWorker);
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

async function startImport(phase: 'header' | 'audio'): Promise<{ outcome: Promise<boolean> }> {
    const importing = importDawProject({
        buffer: new ArrayBuffer(8),
        fileName: 'test.dawproject',
        shouldProceed: () => shouldProceed,
    });
    const outcome = importing.then((result) => result.ok);
    if (phase === 'audio') {
        ControlledWorker.instances[0]?.onmessage?.({
            data: {
                type: 'success',
                entries: {
                    'project.xml': Uint8Array.from(
                        new TextEncoder().encode('<Project version="1.0"><Structure/><Arrangement/></Project>')
                    ).buffer,
                },
            },
        } as MessageEvent);
        await vi.advanceTimersByTimeAsync(0);
    }
    return { outcome };
}

async function expectWithdrawal(outcome: Promise<boolean>): Promise<void> {
    await vi.advanceTimersByTimeAsync(250);
    expect(await Promise.race([outcome, Promise.resolve('pending')])).toBe(false);
    expect(ControlledWorker.instances.at(-1)?.terminate).toHaveBeenCalledOnce();
    expect(mocks.abandon).toHaveBeenCalledOnce();
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
}

describe('import worker authority', () => {
    it.each(['header', 'audio'] as const)('withdraws an active %s worker', async (phase) => {
        const { outcome } = await startImport(phase);
        expect(ControlledWorker.instances).toHaveLength(phase === 'audio' ? 2 : 1);
        shouldProceed = false;
        await expectWithdrawal(outcome);
    });

    it.each(['header', 'audio'] as const)(
        'withdraws an active %s worker when the transaction cannot activate',
        async (phase) => {
            const { outcome } = await startImport(phase);
            expect(ControlledWorker.instances).toHaveLength(phase === 'audio' ? 2 : 1);
            transactionCurrent = false;
            await expectWithdrawal(outcome);
        }
    );
});
