import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseJson, type GhSession } from '../githubAppIdentity.ts';
import {
    addPullRequestProjectsArgs,
    applyPullRequestMetadataArgs,
    metadataEditPlan,
    operatorSessionAccess,
    publishLane,
    shellPort,
} from '../publishLane.ts';

import { DEFAULT_SUMMARY, TEST_INSTRUCTIONS, fakePort } from './helpers/publishLaneFixtures.ts';

describe('lane publish', () => {
    describe('authoring model and tracker metadata', () => {
        it('edits only the metadata pieces the pull request is missing', () => {
            const target = {
                model: 'glm-5.3',
                labels: ['glm-5.3', 'bug'],
                milestoneTitle: 'v1.2',
                projectTitles: [],
            };
            const plan = metadataEditPlan(target, {
                labels: ['glm-5.3', 'enhancement'],
                fencedAuthorLabels: ['glm-5.3'],
                milestoneTitle: 'v1.0',
            });
            expect(plan).toEqual({
                addLabels: ['bug'],
                removeLabels: [],
                milestoneTitle: 'v1.2',
                addProjectTitles: [],
            });
            if (plan === undefined) {
                throw new Error('expected a metadata edit plan');
            }
            expect(applyPullRequestMetadataArgs(41, plan)).toEqual([
                'pr',
                'edit',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--add-label',
                'bug',
                '--milestone',
                'v1.2',
            ]);
            expect(applyPullRequestMetadataArgs(41, plan)).not.toContain('--add-project');
        });

        it('composes one edit carrying every missing label', () => {
            const plan = metadataEditPlan(
                { model: 'glm-5.3', labels: ['glm-5.3', 'bug', 'security'], projectTitles: [] },
                { labels: [], fencedAuthorLabels: [] }
            );
            if (plan === undefined) {
                throw new Error('expected a metadata edit plan');
            }
            expect(applyPullRequestMetadataArgs(88, plan)).toEqual([
                'pr',
                'edit',
                '88',
                '--repo',
                'jcosta33/sourdaw',
                '--add-label',
                'glm-5.3',
                '--add-label',
                'bug',
                '--add-label',
                'security',
            ]);
        });

        it('issues no metadata edit when the pull request already carries the target', () => {
            const complete = metadataEditPlan(
                {
                    model: 'glm-5.3',
                    labels: ['glm-5.3', 'bug'],
                    milestoneTitle: 'v1.2',
                    projectTitles: [],
                },
                {
                    labels: ['bug', 'glm-5.3'],
                    fencedAuthorLabels: ['glm-5.3'],
                    milestoneTitle: 'v1.2',
                }
            );
            expect(complete).toBeUndefined();
        });

        it('plans only missing project links separately from the App-owned metadata edit', () => {
            const target = {
                model: 'glm-5.3',
                labels: ['glm-5.3'],
                projectTitles: ['Roadmap', 'Sourdaw Bugs'],
            };
            const plan = metadataEditPlan(target, {
                labels: ['glm-5.3'],
                fencedAuthorLabels: ['glm-5.3'],
                projectTitles: ['Sourdaw Bugs'],
            });
            expect(plan).toEqual({ addLabels: [], removeLabels: [], addProjectTitles: ['Roadmap'] });
            if (plan === undefined) {
                throw new Error('expected a metadata edit plan');
            }
            expect(applyPullRequestMetadataArgs(41, plan)).not.toContain('--add-project');
            expect(addPullRequestProjectsArgs(41, plan.addProjectTitles)).toEqual([
                'pr',
                'edit',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--add-project',
                'Roadmap',
            ]);
            expect(
                metadataEditPlan(target, {
                    labels: ['glm-5.3'],
                    fencedAuthorLabels: ['glm-5.3'],
                    projectTitles: ['Sourdaw Bugs', 'Roadmap'],
                })
            ).toBeUndefined();
        });

        it('labels and asserts metadata on a freshly created pull request', () => {
            const { port, calls } = fakePort({ currentMetadata: { labels: [] } });

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            const labelIndex = calls.indexOf('label:glm-5.3');
            const createIndex = calls.findIndex((call) => call.startsWith('create:'));
            expect(labelIndex).toBeGreaterThanOrEqual(0);
            expect(labelIndex).toBeGreaterThan(calls.indexOf('push:agent/12/work'));
            expect(labelIndex).toBeLessThan(createIndex);
            expect(calls).toContain('prMeta:88');
            expect(calls).toContain('metaEdit:88:glm-5.3:-:-');
        });

        it('makes no metadata call at all when the pull request is already complete', () => {
            const { port, calls } = fakePort();

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(calls).toContain('label:glm-5.3');
            expect(calls).toContain('prMeta:88');
            expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
        });

        it('refuses an unknown --milestone before writing anything', () => {
            const unknownMilestone = fakePort({ openMilestoneTitles: ['v1.2'] });

            expect(() =>
                publishLane(12, unknownMilestone.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    milestone: 'v9.9',
                })
            ).toThrow(/--milestone "v9\.9" matches no open milestone/);
            expect(unknownMilestone.calls.some((call) => call.startsWith('push:'))).toBe(false);
            expect(unknownMilestone.calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(unknownMilestone.calls.some((call) => call.startsWith('label:'))).toBe(false);
        });

        it('uses the operator token for explicit project calls and the App token for the rest', () => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-project-operator-'));
            try {
                const log = join(root, 'gh.log');
                const ghPath = join(root, 'gh');
                writeFileSync(
                    ghPath,
                    [
                        '#!/usr/bin/env node',
                        "import { appendFileSync } from 'node:fs';",
                        'const args = process.argv.slice(2);',
                        `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');`,
                        "if (args[0] === 'project') console.log(JSON.stringify({ projects: [{ title: 'Sourdaw Bugs' }], totalCount: 1 }));",
                        "else if (args[0] === 'pr' && args[1] === 'view' && args.includes('projectItems')) console.log(JSON.stringify({ projectItems: [] }));",
                    ].join('\n')
                );
                chmodSync(ghPath, 0o700);
                const app: GhSession = {
                    configDir: join(root, 'app'),
                    env: { PATH: process.env.PATH, GH_TOKEN: 'app-token' },
                    dispose: () => undefined,
                };
                let sessions = 0;
                let disposed = 0;
                const operator = operatorSessionAccess({}, () => {
                    sessions += 1;
                    return {
                        session: {
                            configDir: join(root, 'operator'),
                            env: { PATH: process.env.PATH, GH_TOKEN: 'operator-token' },
                            dispose: () => {
                                disposed += 1;
                            },
                        },
                    };
                });
                const port = shellPort(app, root, root, { git: 'git', gh: ghPath }, operator);

                expect(port.knownProjectTitles()).toEqual(['Sourdaw Bugs']);
                expect(port.readPullRequestProjectTitles(88)).toEqual([]);
                port.applyPullRequestMetadata(88, {
                    addLabels: ['bug'],
                    removeLabels: [],
                    addProjectTitles: ['Sourdaw Bugs'],
                });
                operator.dispose();

                expect(sessions).toBe(1);
                expect(disposed).toBe(1);
                const entries = readFileSync(log, 'utf8')
                    .trim()
                    .split('\n')
                    .map((line) => parseJson<{ token: string; args: string[] }>(line, 'gh call log line'));
                expect(entries).toHaveLength(4);
                const isProjectCall = (entry: { args: string[] }) =>
                    entry.args[0] === 'project' ||
                    entry.args.includes('projectItems') ||
                    entry.args.includes('--add-project');
                for (const entry of entries.filter(isProjectCall)) {
                    expect(entry.token).toBe('operator-token');
                }
                for (const entry of entries.filter((entry) => !isProjectCall(entry))) {
                    expect(entry.token).toBe('app-token');
                }
            } finally {
                rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            }
        });

        it('opens operatorSessionAccess only on first use and disposes it once', () => {
            let authCalls = 0;
            let disposeCalls = 0;
            const access = operatorSessionAccess({}, () => {
                authCalls += 1;
                return {
                    session: {
                        configDir: '/tmp/sourdaw-operator',
                        env: {},
                        dispose: () => {
                            disposeCalls += 1;
                        },
                    },
                };
            });

            access.dispose();
            expect(authCalls).toBe(0);
            expect(disposeCalls).toBe(0);

            access.session();
            access.session();
            expect(authCalls).toBe(1);
            expect(disposeCalls).toBe(0);

            access.dispose();
            expect(disposeCalls).toBe(1);
            access.dispose();
            expect(disposeCalls).toBe(1);
        });

        it('reports a failed metadata edit as safely re-assertable', () => {
            const { port, calls } = fakePort({ currentMetadata: { labels: [] } });
            port.applyPullRequestMetadata = () => {
                throw new Error('gh: Label does not exist');
            };

            expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
                /the pull request exists, and rerunning pnpm lane:publish re-asserts its metadata safely/
            );
            expect(calls).toContain('push:agent/12/work');
            expect(calls.some((call) => call.startsWith('create:'))).toBe(true);
        });
    });
});
