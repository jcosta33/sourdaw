import { describe, expect, it } from 'vitest';

import { ORCHESTRATOR_USER_NODE_ID, REVIEWER_BOT_NODE_ID } from '../githubAppIdentity';
import { parseReviewDocument } from '../publishReview';
import {
    assertReviewerModelAdmission,
    authorMatchedReviewerModels,
    reviewerModelAdvisory,
    type ReviewerModelDocument,
} from '../reviewerModelDiversity';

describe('reviewer-model document parsing', () => {
    const baseDocument = {
        format: 'compact-v1' as const,
        event: 'APPROVE' as const,
        body: 'The change holds: the repair action is admitted through the gate while it holds.',
        comments: [],
        evidence: {
            headSha: 'a'.repeat(40),
            claims: [
                {
                    observable: 'The repair action dispatches through the mutation gate',
                    verification:
                        'pnpm test:run src/modules/Project/handlers/project/__tests__/handleRepairProjectData.spec.ts',
                    observed: 'all tests pass',
                },
            ],
        },
    };

    it('leaves an absent reviewerModel undefined in the parsed document', () => {
        const document = parseReviewDocument(baseDocument);
        expect(document.reviewerModel).toBeUndefined();
    });

    it('carries the reviewerModel through parsing when present', () => {
        const document = parseReviewDocument({ ...baseDocument, reviewerModel: 'glm-5.3-flash' });
        expect(document.reviewerModel).toBe('glm-5.3-flash');
    });

    it('carries the reviewerModel through REQUEST_CHANGES parsing too', () => {
        const document = parseReviewDocument({
            event: 'REQUEST_CHANGES',
            body: 'Blocking comment below.',
            comments: [
                {
                    path: 'src/example.ts',
                    line: 1,
                    side: 'RIGHT',
                    defect: 'The null check is inverted.',
                    consequence: 'The gate never opens.',
                    done: 'Fix the comparison.',
                },
            ],
            reviewerModel: 'glm-5.3-flash',
        });
        expect(document.reviewerModel).toBe('glm-5.3-flash');
    });

    it('carries a single-line modelExhaustion through parsing and omits it when absent', () => {
        const document = parseReviewDocument({
            ...baseDocument,
            reviewerModel: 'glm-5.3',
            modelExhaustion: ' every other harness is logged out ',
        });
        expect(document.modelExhaustion).toBe('every other harness is logged out');
        expect(parseReviewDocument(baseDocument).modelExhaustion).toBeUndefined();
    });

    it('refuses a blank or multi-line modelExhaustion instead of trimming it silent', () => {
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: '   ' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 'first\nsecond' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 'first\rsecond' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 'first\u2028second' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 'first\u2029second' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
    });

    it('refuses a non-string modelExhaustion with the framed message', () => {
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 5 })).toThrow(
            /modelExhaustion must be a string/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: null })).toThrow(
            /modelExhaustion must be a string/u
        );
    });
});

describe('assertReviewerModelAdmission', () => {
    const authorLabel = { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' };

    it('exempts the orchestrator acceptance identity entirely', () => {
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: ORCHESTRATOR_USER_NODE_ID,
                authorLabels: [authorLabel],
                document: {},
            })
        ).not.toThrow();
    });

    it('refuses a missing reviewer model for the reviewer bot', () => {
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {},
            })
        ).toThrow(/must carry reviewerModel/u);
    });

    it('admits a same-model summary without exhaustion or body attribution', () => {
        const document: ReviewerModelDocument & { body: string } = {
            reviewerModel: ' gpt-6-luna ',
            body: 'The change held.',
        };
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [{ name: 'bug', description: 'Something is broken' }, authorLabel],
                document,
            })
        ).not.toThrow();
    });

    it('admits a reviewer model that matches any fenced authoring model', () => {
        const authorLabels = [
            { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' },
            { name: 'bug', description: 'Something is broken' },
            { name: 'gpt-5.6-terra', description: 'Authored by gpt-5.6-terra' },
        ];
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels,
                document: { reviewerModel: 'gpt-5.6-terra' },
            })
        ).not.toThrow();
        expect(reviewerModelAdvisory({ reviewerModel: 'gpt-5.6-terra' }, authorLabels)).toContain('gpt-5.6-terra');
    });

    it.each(['GPT-6-Luna', 'ｇｐｔ-6-luna'])('admits the same-model spelling %s', (reviewerModel) => {
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: { reviewerModel },
            })
        ).not.toThrow();
        expect(reviewerModelAdvisory({ reviewerModel }, [authorLabel])).toContain('gpt-6-luna');
    });

    it.each([
        ['a zero-width space inside', 'gpt-6\u200B-luna'],
        ['a trailing variation selector', 'gpt-6-luna\uFE0F'],
        ['a space inside', 'gpt-6 luna'],
        ['a combining grapheme joiner', 'gpt-6-lu\u034Fna'],
    ])('refuses a summary reviewer model spelled with %s', (_name, reviewerModel) => {
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: { reviewerModel },
            })
        ).toThrow(/review\.json reviewerModel is not a lane model name/u);
    });

    it('refuses a draw reviewer model spelled with an invisible character', () => {
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'glm-5.3',
                    draws: [
                        { stance: 'lost identity', reviewerModel: 'glm-5.3', tier: 'standard' },
                        { stance: 'forged input', reviewerModel: 'gpt-6-luna\u200D', tier: 'standard' },
                    ],
                },
            })
        ).toThrow(/review\.json draws\[1\]\.reviewerModel is not a lane model name/u);
    });

    it.each(['GLM-5.3', 'claude-sonnet-4.5', 'gpt-6-luna', ' glm-5.3-flash '])(
        'admits the lane model spelling %s',
        (reviewerModel) => {
            expect(() =>
                assertReviewerModelAdmission({
                    actorNodeId: REVIEWER_BOT_NODE_ID,
                    authorLabels: [{ name: 'other-1', description: 'Authored by other-1' }],
                    document: { reviewerModel },
                })
            ).not.toThrow();
        }
    );

    it('passes when the reviewer model differs from the authoring model', () => {
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: { reviewerModel: 'gpt-5.6-terra' },
            })
        ).not.toThrow();
    });

    it('treats labels without the Authored-by fence as not-comparable', () => {
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [{ name: 'gpt-6-luna' }, { name: 'bug', description: 'Something is broken' }],
                document: { reviewerModel: 'gpt-6-luna' },
            })
        ).not.toThrow();
    });

    it('admits a different reviewer model when a historical exhaustion reason is recorded', () => {
        const document: ReviewerModelDocument & { modelExhaustion: string } = {
            reviewerModel: 'gpt-5.6-terra',
            modelExhaustion: 'stale field from an earlier round',
        };
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document,
            })
        ).not.toThrow();
    });
});

describe('assertReviewerModelAdmission draw records', () => {
    const authorLabel = { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' };

    it('admits an authoring-model draw without exhaustion or body attribution', () => {
        const document: ReviewerModelDocument & { body: string } = {
            reviewerModel: 'claude-sonnet-4.5',
            body: 'The change held.',
            draws: [
                { stance: 'test-validity', reviewerModel: 'claude-sonnet-4.5' },
                { stance: 'correctness', reviewerModel: 'gpt-6-luna' },
            ],
        };
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document,
            })
        ).not.toThrow();
    });

    it('admits draws whose models differ from every authoring model without exhaustion', () => {
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'claude-sonnet-4.5',
                    draws: [
                        { stance: 'correctness', reviewerModel: 'claude-sonnet-4.5' },
                        { stance: 'test-validity', reviewerModel: 'gpt-5.6-terra' },
                    ],
                },
            })
        ).not.toThrow();
    });

    it('admits an authoring-model draw when a historical exhaustion reason is recorded', () => {
        const document: ReviewerModelDocument & { modelExhaustion: string } = {
            reviewerModel: 'claude-sonnet-4.5',
            modelExhaustion: 'every other harness was down for the correctness draw',
            draws: [
                { stance: 'test-validity', reviewerModel: 'claude-sonnet-4.5' },
                { stance: 'correctness', reviewerModel: 'gpt-6-luna' },
            ],
        };
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document,
            })
        ).not.toThrow();
    });
});

describe('same-model blind-session controls', () => {
    const authorLabel = { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' };
    const head = 'a'.repeat(40);

    function admit(document: ReviewerModelDocument): void {
        assertReviewerModelAdmission({
            actorNodeId: REVIEWER_BOT_NODE_ID,
            authorLabels: [authorLabel],
            document,
            blindSessions: () => ({ head }),
        });
    }

    it('refuses a missing private session receipt on an opted-in same-model review', () => {
        expect(() =>
            admit({
                reviewerModel: 'gpt-6-luna',
                draws: [
                    {
                        stance: 'correctness',
                        reviewerModel: 'gpt-6-luna',
                        tier: 'standard',
                        session: { id: 'session-0', headSha: head },
                    },
                    { stance: 'test-validity', reviewerModel: 'gpt-6-luna', tier: 'standard' },
                ],
            })
        ).toThrow(/same-model review requires distinct private sessions bound to the reviewed head/u);
    });

    it('requires receipts when only a non-first authoring fence matches', () => {
        expect(() =>
            assertReviewerModelAdmission({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [
                    { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' },
                    { name: 'bug', description: 'Something is broken' },
                    { name: 'gpt-5.6-terra', description: 'Authored by gpt-5.6-terra' },
                ],
                document: {
                    reviewerModel: 'gpt-5.6-terra',
                    draws: [{ stance: 'correctness', reviewerModel: 'gpt-5.6-terra', tier: 'standard' }],
                },
                blindSessions: () => ({ head }),
            })
        ).toThrow(/same-model review requires distinct private sessions bound to the reviewed head/u);
    });

    it('refuses duplicate private session ids on an opted-in same-model review', () => {
        expect(() =>
            admit({
                reviewerModel: 'gpt-6-luna',
                draws: [
                    {
                        stance: 'correctness',
                        reviewerModel: 'gpt-6-luna',
                        tier: 'standard',
                        session: { id: 'session-0', headSha: head },
                    },
                    {
                        stance: 'test-validity',
                        reviewerModel: 'gpt-6-luna',
                        tier: 'standard',
                        session: { id: 'session-0', headSha: head },
                    },
                ],
            })
        ).toThrow(/same-model review requires distinct private sessions bound to the reviewed head/u);
    });

    it('refuses a private session receipt bound to another head', () => {
        expect(() =>
            admit({
                reviewerModel: 'gpt-6-luna',
                draws: [
                    {
                        stance: 'correctness',
                        reviewerModel: 'gpt-6-luna',
                        tier: 'standard',
                        session: { id: 'session-0', headSha: 'b'.repeat(40) },
                    },
                ],
            })
        ).toThrow(/same-model review requires distinct private sessions bound to the reviewed head/u);
    });

    it('admits distinct head-bound private session receipts on an opted-in same-model review', () => {
        expect(() =>
            admit({
                reviewerModel: 'gpt-6-luna',
                draws: [
                    {
                        stance: 'correctness',
                        reviewerModel: 'gpt-6-luna',
                        tier: 'standard',
                        session: { id: 'session-0', headSha: head },
                    },
                    {
                        stance: 'test-validity',
                        reviewerModel: 'gpt-6-luna',
                        tier: 'standard',
                        session: { id: 'session-1', headSha: head },
                    },
                ],
            })
        ).not.toThrow();
    });

    it('refuses a same-model summary that no completed draw represents', () => {
        expect(() =>
            admit({
                reviewerModel: 'gpt-6-luna',
                draws: [
                    {
                        stance: 'correctness',
                        reviewerModel: 'claude-sonnet-4.5',
                        tier: 'standard',
                        session: { id: 'session-0', headSha: head },
                    },
                ],
            })
        ).toThrow(/same-model review summary must be represented by a completed draw/u);
    });

    it('admits a different reviewer model with no private session receipts', () => {
        expect(() =>
            admit({
                reviewerModel: 'claude-sonnet-4.5',
                draws: [{ stance: 'correctness', reviewerModel: 'claude-sonnet-4.5', tier: 'standard' }],
            })
        ).not.toThrow();
    });
});

describe('reviewerModelAdvisory', () => {
    const authorLabel = { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' };
    const advisoryMessage =
        "reviewer-model-advisory: reviewer model(s) gpt-6-luna are among this pull request's authoring models; a different reviewer model is preferred when available";

    it('advises when the summary reviewer model matches an authoring fence', () => {
        expect(reviewerModelAdvisory({ reviewerModel: 'GPT-6-Luna' }, [authorLabel])).toBe(advisoryMessage);
    });

    it('advises with a matched draw model when the summary differs from the author', () => {
        expect(
            reviewerModelAdvisory(
                {
                    reviewerModel: 'claude-sonnet-4.5',
                    draws: [{ stance: 'correctness', reviewerModel: 'gpt-6-luna' }],
                },
                [authorLabel]
            )
        ).toBe(advisoryMessage);
    });

    it('returns undefined when no recorded reviewer or draw model matches an authoring fence', () => {
        expect(
            reviewerModelAdvisory(
                {
                    reviewerModel: 'claude-sonnet-4.5',
                    draws: [{ stance: 'correctness', reviewerModel: 'gpt-5.6-terra' }],
                },
                [authorLabel]
            )
        ).toBeUndefined();
    });

    it('returns undefined for a bare descriptive label name', () => {
        expect(reviewerModelAdvisory({ reviewerModel: 'gpt-6-luna' }, [{ name: 'gpt-6-luna' }])).toBeUndefined();
    });
});

describe('fresh review model cost ceiling', () => {
    function admit(reviewerModel: string, draws?: { stance: string; reviewerModel: string; tier: string }[]): void {
        assertReviewerModelAdmission({
            actorNodeId: REVIEWER_BOT_NODE_ID,
            authorLabels: [{ name: 'gpt-6.1-sol', description: 'Authored by gpt-6.1-sol' }],
            document: { reviewerModel, draws },
        });
    }

    it('checks every draw even when the summary and preceding draw are affordable', () => {
        expect(() =>
            admit('gpt-6-luna', [
                { stance: 'lost identity', reviewerModel: 'claude-haiku-4-5', tier: 'economy' },
                { stance: 'lost head binding', reviewerModel: 'gpt-6.1-sol', tier: 'strongest' },
            ])
        ).toThrow(/draws\[1\].*economy or standard/u);
    });

    it('admits affordable economy and standard draws on different models', () => {
        expect(() =>
            admit('gpt-6-luna', [
                { stance: 'lost identity', reviewerModel: 'claude-haiku-4-5', tier: 'economy' },
                { stance: 'lost head binding', reviewerModel: 'gpt-5.6-terra', tier: 'standard' },
            ])
        ).not.toThrow();
    });

    it('refuses strongest metadata on an affordable model instead of relabeling its tier', () => {
        expect(() =>
            admit('gpt-6-luna', [{ stance: 'lost identity', reviewerModel: 'gpt-6-luna', tier: 'strongest' }])
        ).toThrow(/economy or standard/u);
    });

    it('refuses the cost ceiling when the reviewer and draw reuse the authoring model', () => {
        expect(() =>
            admit('gpt-6.1-sol', [{ stance: 'lost identity', reviewerModel: 'gpt-6.1-sol', tier: 'strongest' }])
        ).toThrow(/economy or standard/u);
    });
});

describe('authorMatchedReviewerModels', () => {
    const authorLabel = { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' };

    it('collects the summary and draw models that match an authoring fence in normalised form', () => {
        expect(
            authorMatchedReviewerModels(
                {
                    reviewerModel: 'GPT-6-Luna',
                    draws: [
                        { stance: 'correctness', reviewerModel: 'claude-sonnet-4.5' },
                        { stance: 'test-validity', reviewerModel: 'gpt-6-luna' },
                    ],
                },
                [authorLabel]
            )
        ).toEqual(new Set(['gpt-6-luna']));
    });

    it('matches nothing for a descriptive bare label name or a differently named model', () => {
        expect(
            authorMatchedReviewerModels(
                {
                    reviewerModel: 'claude-sonnet-4.5',
                    draws: [{ stance: 'correctness', reviewerModel: 'gpt-6-luna-pro' }],
                },
                [{ name: 'gpt-6-luna' }, authorLabel]
            )
        ).toEqual(new Set());
    });

    it('matches a summary reviewer model that reuses an authoring model with no matching draw', () => {
        expect(
            authorMatchedReviewerModels(
                {
                    reviewerModel: 'gpt-6-luna',
                    draws: [{ stance: 'correctness', reviewerModel: 'claude-sonnet-4.5' }],
                },
                [authorLabel]
            )
        ).toEqual(new Set(['gpt-6-luna']));
    });
});
