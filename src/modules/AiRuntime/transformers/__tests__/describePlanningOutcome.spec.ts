import { describe, expect, it } from 'vitest';

import { describePlanningOutcome } from '../describePlanningOutcome';

describe('describePlanningOutcome', () => {
    it('speaks an answer outcome as its own text, without evidence or an error prefix', () => {
        expect(
            describePlanningOutcome({
                kind: 'answer',
                text: 'The mix peaks at -1.2 dBFS.',
                evidence: [{ callId: 'call-1', toolName: 'analysis.measure', summary: 'Peak -1.2 dBFS.' }],
            })
        ).toBe('The mix peaks at -1.2 dBFS.');
    });

    it.each(['', '  \n '])('has nothing to say for an answer whose text is %j', (text) => {
        expect(describePlanningOutcome({ kind: 'answer', text, evidence: [] })).toBeNull();
    });

    it('surfaces a denied outcome reason verbatim', () => {
        expect(
            describePlanningOutcome({
                kind: 'denied',
                reason: 'Local models cannot edit the project. To edit the project, add a hosted provider in Settings > AI > Hosted AI provider (desktop app) and choose Hosted provider as the AI execution backend. You can still ask questions in the chat.',
            })
        ).toBe(
            'Local models cannot edit the project. To edit the project, add a hosted provider in Settings > AI > Hosted AI provider (desktop app) and choose Hosted provider as the AI execution backend. You can still ask questions in the chat.'
        );
    });
});
