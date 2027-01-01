import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
    vi.doUnmock('../agentRunLocalStorage');
    vi.resetModules();
});

it('refuses an atomic run write when the durable adapter was not selected', async () => {
    vi.resetModules();
    const set = vi.fn();
    vi.doMock('../agentRunLocalStorage', () => ({
        createAgentRunLocalStorage: () => ({
            isSupported: () => false,
            get: () => null,
            set,
            clear: () => undefined,
        }),
    }));
    const { readAgentRunState, persistAgentRunStateAtomically } = await import('../agentRunStore/persistence');
    const before = readAgentRunState();
    expect(() => persistAgentRunStateAtomically(before)).toThrow('Durable agent run storage is unavailable');
    expect(readAgentRunState()).toEqual(before);
    expect(set).not.toHaveBeenCalled();
});
