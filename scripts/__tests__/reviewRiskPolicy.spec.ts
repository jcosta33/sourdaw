import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { changedReviewPaths } from '../reviewDiffSummary.ts';
import {
    GOVERNANCE_TRANSITION_PATHS,
    parseReviewRiskPlan,
    planReviewRisk,
    reviewStanceFloor,
} from '../reviewRiskPolicy.ts';
import {
    BOOTSTRAP_PATH,
    commandEntries,
    trustedDependencyGraphs,
    trustedLauncherRuntimeFiles,
} from '../trusted-github/command-closures.ts';
import { trustedLocalImportClosure } from '../trustedLocalImportClosure.ts';

import type { ReviewChangedPath } from '../reviewDiffSummary.ts';
import type { ReviewRiskClass, ReviewRiskPlan, ReviewStanceId } from '../reviewRiskPolicy.ts';
import type { TrustedGithubWriteCommand } from '../trusted-github/command-closures.ts';

/**
 * The stance union each class earns, declared independently of the policy under test so an omission
 * or an unearned addition reddens this spec.
 */
const EARNED_STANCES: Record<ReviewRiskClass, readonly ReviewStanceId[]> = {
    'docs-only': ['correctness'],
    small: ['correctness', 'test-validity'],
    'small-tooling': ['correctness', 'module-boundaries', 'test-validity'],
    'test-only': ['test-validity'],
    ordinary: ['correctness', 'code-craft', 'module-boundaries', 'test-validity'],
    'cross-domain': ['correctness', 'module-boundaries', 'test-validity'],
    'realtime-audio': ['correctness', 'realtime-audio', 'test-validity'],
    'native-security': ['correctness', 'security-platform', 'test-validity'],
    undo: ['correctness', 'project-integrity-undo', 'test-validity'],
};

function earned(riskClasses: readonly ReviewRiskClass[]): ReviewStanceId[] {
    const stances = new Set<ReviewStanceId>();
    for (const riskClass of riskClasses) {
        for (const stance of EARNED_STANCES[riskClass]) {
            stances.add(stance);
        }
    }
    return [...stances].sort();
}

function changed(path: string, group: ReviewChangedPath['group'], added: number, deleted: number): ReviewChangedPath {
    return { path, group, added, deleted, binary: false };
}

function handwritten(path: string, added: number, deleted: number): ReviewChangedPath {
    return changed(path, 'handwritten', added, deleted);
}

function renamed(
    path: string,
    previousPath: string,
    added: number,
    deleted: number,
    group: ReviewChangedPath['group'] = 'handwritten',
    previousGroup: ReviewChangedPath['group'] = 'handwritten'
): ReviewChangedPath {
    return {
        path,
        group,
        added,
        deleted,
        binary: false,
        previous: { path: previousPath, group: previousGroup },
    };
}

function reviewPlan(paths: readonly ReviewChangedPath[]): ReviewRiskPlan {
    return planReviewRisk({ pr: 2999, headSha: 'head', baseSha: 'base', paths });
}

function readRepositorySource(): (path: string) => string | undefined {
    const repositoryRoot = join(import.meta.dirname, '..', '..');
    return (path: string): string | undefined => {
        try {
            return readFileSync(join(repositoryRoot, path), 'utf8');
        } catch {
            return undefined;
        }
    };
}

/**
 * The per-command closure contract: the declared set must start with the loader, carry the runtime's
 * own entry path at `[1]`, and equal exactly the static local-import closure of that entry plus the
 * loader's own static closure. Entry and closure are both derived from the runtime, never from the
 * declared array under test, so a swapped or truncated declaration reddens.
 */
function assertDeclaredClosure(
    command: TrustedGithubWriteCommand,
    declared: readonly string[],
    readSource: (path: string) => string | undefined
): void {
    expect(declared[0], `${command} declared loader`).toBe(BOOTSTRAP_PATH);
    expect(declared[1], `${command} declared entry`).toBe(commandEntries[command].path);
    const expected = new Set(trustedLocalImportClosure(commandEntries[command].path, readSource));
    for (const path of trustedLocalImportClosure(BOOTSTRAP_PATH, readSource)) {
        expected.add(path);
    }
    for (const runtimeFile of trustedLauncherRuntimeFiles) {
        for (const path of trustedLocalImportClosure(runtimeFile, readSource)) {
            expected.add(path);
        }
    }
    expect(new Set(declared), `${command} declared closure`).toEqual(expected);
}

describe('planReviewRisk', () => {
    it('should call a modest handwritten change small, needing only correctness and test validity', () => {
        const result = reviewPlan([handwritten('src/components/SafeMarkdown.tsx', 12, 4)]);

        expect(result.riskClasses).toEqual(['small']);
        expect(result.requiredStances).toEqual(['correctness', 'test-validity']);
        expect(result.triggers).toContain('small:handwritten-lines<=200');
    });

    it('should call a change that touches only tests test-only, with no size or specialist class', () => {
        const result = reviewPlan([
            changed('src/modules/Arrangement/useCases/__tests__/addTrack.spec.ts', 'tests', 30, 5),
            changed('scripts/__tests__/reviewDiffSummary.spec.ts', 'tests', 80, 0),
        ]);

        expect(result.riskClasses).toEqual(['test-only']);
        expect(result.requiredStances).toEqual(['test-validity']);
        expect(result.triggers).toContain('test-only:all-paths-are-tests');
    });

    it('should call handwritten paths spanning two module domains cross-domain', () => {
        const result = reviewPlan([
            handwritten('src/modules/Arrangement/useCases/addTrack.ts', 8, 2),
            handwritten('src/modules/Transport/models/TempoMap.ts', 4, 1),
        ]);

        expect(result.riskClasses).toEqual(['cross-domain']);
        expect(result.requiredStances).toEqual(['correctness', 'module-boundaries', 'test-validity']);
        expect(result.triggers).toContain('cross-domain:multiple-surfaces');
    });

    it('should call a change mixing a module path with a cross-cutting path cross-domain', () => {
        const result = reviewPlan([
            handwritten('src/modules/Transport/models/TempoMap.ts', 4, 1),
            handwritten('src/infra/audioContext/audioLatencyProfile.ts', 3, 1),
        ]);

        expect(result.riskClasses).toEqual(['cross-domain']);
        expect(result.requiredStances).toEqual(['correctness', 'module-boundaries', 'test-validity']);
        expect(result.triggers).toContain('cross-domain:multiple-surfaces');
    });

    it('should call a handwritten AudioEngine change realtime-audio', () => {
        const result = reviewPlan([handwritten('src/modules/AudioEngine/engine/BusNode.ts', 20, 3)]);

        expect(result.riskClasses).toEqual(['realtime-audio']);
        expect(result.requiredStances).toEqual(['correctness', 'realtime-audio', 'test-validity']);
        expect(result.triggers).toContain('realtime-audio:src/modules/AudioEngine/');
    });

    it('should call a handwritten electron change native-security', () => {
        const result = reviewPlan([handwritten('electron/main/bridge.ts', 15, 2)]);

        expect(result.riskClasses).toEqual(['native-security']);
        expect(result.requiredStances).toEqual(['correctness', 'security-platform', 'test-validity']);
        expect(result.triggers).toContain('native-security:electron/');
    });

    it('should call the trusted-write identity boundary native-security', () => {
        const result = reviewPlan([handwritten('src/utils/desktopBridge.ts', 6, 1)]);

        expect(result.riskClasses).toEqual(['native-security']);
        expect(result.requiredStances).toEqual(['correctness', 'security-platform', 'test-validity']);
        expect(result.triggers).toContain('native-security:src/utils/desktopBridge.ts');
    });

    it('should call a small playhead-scheduler change realtime-audio, since it can move audible timing (#3377)', () => {
        const result = reviewPlan([
            handwritten('src/modules/Transport/useCases/playheadScheduler/startPlayheadScheduler.ts', 10, 10),
        ]);

        expect(result.riskClasses).toEqual(['realtime-audio']);
        expect(result.requiredStances).toEqual(['correctness', 'realtime-audio', 'test-validity']);
        expect(result.triggers).toContain('realtime-audio:src/modules/Transport/useCases/playheadScheduler/');
    });

    it('should call a small project-persistence change undo, since it can corrupt saved projects (#3377)', () => {
        const persistenceWrites = [
            'src/modules/Project/useCases/projectPersistence/saveProject/saveProject.ts',
            'src/modules/Project/repositories/project/writeProjectJson.ts',
            'src/modules/Project/repositories/nativeProjectFiles/saveProjectToFile.ts',
        ];

        for (const path of persistenceWrites) {
            const result = reviewPlan([handwritten(path, 10, 10)]);
            expect(result.riskClasses, path).toEqual(['undo']);
            expect(result.requiredStances, path).toEqual(['correctness', 'project-integrity-undo', 'test-validity']);
            expect(result.triggers, path).toContain(`undo:${path}`);
        }
    });

    it('should call a one-line clip-scheduling or native render-callback change realtime-audio', () => {
        for (const path of [
            'src/modules/Transport/useCases/scheduling/audioClipSchedulingState.ts',
            'crates/daw-engine/src/audio_thread.rs',
        ]) {
            const result = reviewPlan([handwritten(path, 1, 1)]);
            expect(result.riskClasses, path).toContain('realtime-audio');
            expect(result.requiredStances, path).toContain('realtime-audio');
        }
    });

    it.each([
        [
            'src/modules/PluginHost/repositories/pluginBridge/setPluginParameter.ts',
            'realtime-audio:src/modules/PluginHost/',
        ],
        [
            'src/modules/AudioRendering/repositories/audioExport/writeNativeAudioMixdownFile.ts',
            'realtime-audio:src/modules/AudioRendering/',
        ],
    ] as const)('should plan a small %s change realtime-audio with a floor of 3', (path, trigger) => {
        const result = reviewPlan([handwritten(path, 4, 2)]);

        expect(result.riskClasses).toEqual(['realtime-audio']);
        expect(result.requiredStances).toEqual(['correctness', 'realtime-audio', 'test-validity']);
        expect(result.triggers).toContain(trigger);
        expect(reviewStanceFloor(result)).toBe(3);
    });

    it('should call a one-line saved-document schema or slot-store change undo', () => {
        for (const path of [
            'src/modules/Project/models/ProjectData.ts',
            'src/modules/Arrangement/stores/trackStore.ts',
            'src/modules/Transport/stores/tempoMapStore.ts',
            'src/modules/ProjectVersioning/useCases/versionControl/snapshotHelpers/restoreSnapshot.ts',
        ]) {
            const result = reviewPlan([handwritten(path, 1, 1)]);
            expect(result.riskClasses, path).toEqual(['undo']);
            expect(result.triggers, path).toContain(`undo:${path}`);
        }
    });

    it('should classify the #5724 crossfade pair as undo with a floor of 3', () => {
        const paths = [
            'src/modules/Arrangement/handlers/clip/handleCrossfadeClips.ts',
            'src/modules/Arrangement/useCases/clipEditing/crossfadeClips.ts',
        ];
        const result = reviewPlan(paths.map((path) => handwritten(path, 1, 0)));

        expect(result.riskClasses).toEqual(['undo']);
        expect(result.requiredStances).toEqual(['correctness', 'project-integrity-undo', 'test-validity']);
        for (const path of paths) {
            expect(result.triggers).toContain(`undo:${path}`);
        }
        expect(reviewStanceFloor(result)).toBe(3);
    });

    it('should classify representative recorded clip inverse producers and replay routes as undo with a floor of 3', () => {
        const paths = [
            'src/modules/Arrangement/handlers/clip/handleTrimClipStart.ts',
            'src/modules/Arrangement/handlers/clip/handleRestoreAudioClipStartTrim.ts',
            'src/modules/Arrangement/handlers/restore/handleRestoreClip.ts',
            'src/modules/Arrangement/handlers/clipStretch/handleRestoreClipStretchState.ts',
            'src/modules/Arrangement/useCases/clipEditing/trimClipStart.ts',
            'src/modules/Arrangement/useCases/clip/moveClip.ts',
            'src/modules/Arrangement/useCases/clipLoop/restoreClipLoopLength.ts',
            'src/modules/Arrangement/useCases/clipStretch/restoreClipStretchState.ts',
            'src/modules/Arrangement/handlers/clipGainEnvelope/handleSetClipGainEnvelope.ts',
            'src/modules/Arrangement/useCases/restoreStripSilenceState.ts',
            'src/modules/Arrangement/useCases/captureTrackClipStates.ts',
            'src/modules/Arrangement/useCases/stripSilenceStateRestorable.ts',
        ];

        for (const path of paths) {
            const result = reviewPlan([handwritten(path, 1, 0)]);
            expect(result.riskClasses, path).toEqual(['undo']);
            expect(result.requiredStances, path).toEqual(['correctness', 'project-integrity-undo', 'test-validity']);
            expect(result.triggers, path).toContain(`undo:${path}`);
            expect(reviewStanceFloor(result), path).toBe(3);
        }
    });

    it('should keep selection, UI, and similarly named unrelated clip paths small with a floor of 2', () => {
        const paths = [
            'src/modules/Arrangement/useCases/clipSelection/selectClip.ts',
            'src/modules/Arrangement/useCases/clipGainEnvelope/getAllClipGainEnvelopes.ts',
            'src/modules/Arrangement/useCases/timelineInteractions/hitTestClip/hitTestClip.ts',
            'src/modules/AgentStudio/presentations/clipEditingPreview.tsx',
        ];

        for (const path of paths) {
            const result = reviewPlan([handwritten(path, 10, 0)]);
            expect(result.riskClasses, path).toEqual(['small']);
            expect(reviewStanceFloor(result), path).toBe(2);
        }
    });

    it('should not fire the project-persistence trigger on a like-named path outside the Project module', () => {
        const result = reviewPlan([
            handwritten('src/modules/AgentStudio/presentations/projectPersistencePanel.tsx', 10, 10),
        ]);

        expect(result.riskClasses).toEqual(['small']);
    });

    it('should call a small privileged-transition script change native-security (#3377)', () => {
        const result = reviewPlan([handwritten('scripts/confirmReviewRepairs.ts', 10, 10)]);

        expect(result.riskClasses).toEqual(['native-security']);
        expect(result.requiredStances).toEqual(['correctness', 'security-platform', 'test-validity']);
        expect(result.triggers).toContain('native-security:scripts/confirmReviewRepairs.ts');
    });

    it('classifies the structural admission helper through the existing trusted-write closure', () => {
        const result = reviewPlan([handwritten('scripts/reviewStructuralAdmission.ts', 1, 1)]);

        expect(result.riskClasses).toEqual(['native-security']);
        expect(result.triggers).toContain('native-security:scripts/reviewStructuralAdmission.ts');
    });

    it.each(['scripts/retirePullRequest.ts', 'scripts/supersedePullRequest.ts', 'scripts/supersedePullRequestGh.ts'])(
        'classifies closure path %s native-security, including the legacy supersession write path',
        (path) => {
            const result = reviewPlan([handwritten(path, 1, 1)]);
            expect(result.riskClasses).toEqual(['native-security']);
            expect(result.triggers).toContain(`native-security:${path}`);
        }
    );

    it('should pin the governance-transition list to the closure union as sets, in both directions', () => {
        const closurePaths = [...new Set(Object.values(trustedDependencyGraphs).flat())].sort();

        expect(closurePaths.length).toBeGreaterThan(0);
        expect([...GOVERNANCE_TRANSITION_PATHS].sort()).toEqual(closurePaths);
    });

    it.each(['supersedePullRequest', 'supersedePullRequestGh', 'findingLineage'])(
        'requires native-security review for supersession closure member %s',
        (name) => {
            const result = reviewPlan([handwritten(`scripts/${name}.ts`, 1, 1)]);

            expect(result.riskClasses).toEqual(['native-security']);
            expect(result.requiredStances).toEqual(['correctness', 'security-platform', 'test-validity']);
        }
    );

    it('should classify every trusted GitHub-write closure path native-security, proving the wiring', () => {
        const closurePaths = [...new Set(Object.values(trustedDependencyGraphs).flat())].sort();

        for (const path of closurePaths) {
            const result = reviewPlan([handwritten(path, 1, 1)]);
            expect(result.riskClasses, path).toContain('native-security');
        }
        expect(closurePaths).toContain('scripts/resourceGuardStorage.ts');
        expect(reviewPlan([handwritten('scripts/resourceGuardStorage.ts', 1, 1)]).riskClasses).toEqual([
            'native-security',
        ]);
    });

    /**
     * The union pin above is blind to per-command drift: removing one path from one command's closure
     * leaves the union unchanged when another command still declares it, so only the exact-closure
     * spec notices. This check asserts the per-command property the union cannot: each command's
     * declared closure equals exactly its static local-import closure (type-only edges included) plus
     * the loader's own static closure — so a single command losing a closure entry, or gaining one it
     * never statically imports, reddens this check. Classification stays with the union-wide checks
     * above, which already cover every declared path.
     */
    // The walk reads every closure file per command over the true-import closures
    // #4775 pinned: about 1.3 s locally, but CI's unit shards run it under heavy
    // parallel load where the default 5 s budget was exceeded on two unrelated
    // heads — the work is the contract, so the budget carries the load.
    it('should pin each command closure to its entry static local imports, per command', () => {
        const readSource = readRepositorySource();

        for (const command of Object.keys(trustedDependencyGraphs) as TrustedGithubWriteCommand[]) {
            assertDeclaredClosure(command, trustedDependencyGraphs[command], readSource);
        }
    }, 30_000);

    /**
     * The entry the closure is walked from must come from the runtime's own command table, never from
     * the declared array itself: `declared[1]` is part of the value under test, so a declaration whose
     * entry is swapped for another declared path — type-valid, the same set — would pass every check
     * while the command dies with `ERR_MODULE_NOT_FOUND` mid-delivery. A same-set permutation leaves
     * the entry-position assertion as the only thing that can fail, so removing it reddens this case.
     */
    it('should refuse a command declaration whose entry is not its runtime entry', () => {
        const readSource = readRepositorySource();
        const declared = [...trustedDependencyGraphs.deliver];
        const entry = declared[1]!;
        const neighbour = declared[2]!;
        declared[1] = neighbour;
        declared[2] = entry;

        expect(() => assertDeclaredClosure('deliver', declared, readSource)).toThrow(/declared entry/);
    });

    /**
     * The loader must sit at `declared[0]`, not merely be present: the set comparison cannot see
     * order, so a declaration that buries the loader still satisfies it. Swapping the loader out of
     * position zero keeps the set identical, so only the loader-position assertion can fail.
     */
    it('should refuse a command declaration that does not start with the loader', () => {
        const readSource = readRepositorySource();
        const declared = [...trustedDependencyGraphs.deliver];
        const loader = declared[0]!;
        const neighbour = declared[2]!;
        declared[0] = neighbour;
        declared[2] = loader;

        expect(() => assertDeclaredClosure('deliver', declared, readSource)).toThrow(/declared loader/);
    });

    /**
     * The static closure is a deliberate superset of the executed graph: `import type` and
     * `export type ... from` edges are counted even though Node's type stripping erases them, because
     * the same union feeds the governance risk classification and must not shrink. This pins that
     * over-approximation so a future scanner that dropped type-only edges would redden.
     */
    it('should include type-only import edges in the static closure', () => {
        const readSource = (path: string): string | undefined => {
            const fixtures: Record<string, string> = {
                'scripts/entry.ts':
                    "import type { A } from './typeOnly.ts';\nexport type { B } from './reExported.ts';",
                'scripts/typeOnly.ts': 'export type A = string;',
                'scripts/reExported.ts': 'export type B = number;',
            };
            return fixtures[path];
        };

        expect([...trustedLocalImportClosure('scripts/entry.ts', readSource)].sort()).toEqual([
            'scripts/entry.ts',
            'scripts/reExported.ts',
            'scripts/typeOnly.ts',
        ]);
    });

    it('should flag every undo marker: action name, CRDT document, project file, and bootstrap wiring', () => {
        const markers = [
            handwritten('src/modules/AiRuntime/useCases/aiPanelActions/undoLastAction.ts', 6, 1),
            handwritten('src/modules/CrdtDocument/errors/BranchError.ts', 6, 1),
            handwritten('src/app/project.sdaw', 6, 1),
            handwritten('src/app/bootstrap.ts', 6, 1),
        ];

        for (const marker of markers) {
            const result = reviewPlan([marker]);
            expect(result.riskClasses).toEqual(['undo']);
            expect(result.requiredStances).toEqual(['correctness', 'project-integrity-undo', 'test-validity']);
            expect(result.triggers).toContain(`undo:${marker.path}`);
        }
    });

    it('should keep a change at exactly the 200-line budget small', () => {
        const result = reviewPlan([handwritten('src/modules/Transport/models/TempoMap.ts', 150, 50)]);

        expect(result.riskClasses).toEqual(['small']);
        expect(result.requiredStances).toEqual(['correctness', 'test-validity']);
        expect(result.triggers).toContain('small:handwritten-lines<=200');
    });

    it('should require ordinary review one line over the budget, including code craft and module boundaries', () => {
        const result = reviewPlan([handwritten('src/modules/Transport/models/TempoMap.ts', 151, 50)]);

        expect(result.riskClasses).toEqual(['ordinary']);
        expect(result.requiredStances).toEqual(['code-craft', 'correctness', 'module-boundaries', 'test-validity']);
        expect(result.triggers).toContain('ordinary:handwritten-lines>200');
    });

    it('should count only handwritten lines toward the budget', () => {
        const result = reviewPlan([
            handwritten('src/modules/Transport/models/TempoMap.ts', 100, 0),
            // A generated path outside every specialist tree: one inside public/wasm/ now earns
            // realtime-audio, which this budget case does not measure.
            changed('pnpm-lock.yaml', 'generated', 900, 400),
            changed('docs/06-testing.md', 'docs', 40, 10),
        ]);

        expect(result.riskClasses).toEqual(['small']);
        expect(result.triggers).toContain('small:handwritten-lines<=200');
    });

    it('should union the stances when a change fires native-security and realtime-audio together', () => {
        const result = reviewPlan([
            handwritten('electron/main/bridge.ts', 10, 1),
            handwritten('crates/daw-dsp/src/lib.rs', 200, 10),
        ]);

        expect(result.riskClasses).toEqual(['native-security', 'realtime-audio']);
        expect(result.requiredStances).toEqual(['correctness', 'realtime-audio', 'security-platform', 'test-validity']);
        expect(result.triggers).toContain('native-security:electron/');
        expect(result.triggers).toContain('native-security:crates/');
        expect(result.triggers).toContain('realtime-audio:crates/daw-dsp/');
    });

    it("should earn a rename record's specialist classes from its source alone, as the delete+add form does", () => {
        const result = reviewPlan([
            renamed('src/utils/Mixdown.ts', 'src/modules/AudioEngine/engine/Mixdown.ts', 24, 16),
        ]);

        expect(result.riskClasses).toEqual(['cross-domain', 'realtime-audio']);
        expect(result.requiredStances).toEqual(['correctness', 'module-boundaries', 'realtime-audio', 'test-validity']);
        expect(result.triggers).toContain('realtime-audio:src/modules/AudioEngine/');
        expect(result.triggers).toContain('cross-domain:multiple-surfaces');
        expect(result.riskClasses).toEqual(
            reviewPlan([
                handwritten('src/modules/AudioEngine/engine/Mixdown.ts', 0, 40),
                handwritten('src/utils/Mixdown.ts', 40, 0),
            ]).riskClasses
        );
    });

    it('should classify a record with no previous from its own path alone', () => {
        const result = reviewPlan([handwritten('src/utils/Mixdown.ts', 40, 0)]);

        expect(result.riskClasses).toEqual(['small']);
        expect(result.requiredStances).toEqual(['correctness', 'test-validity']);
    });

    it("should earn undo from a rename record's persistence-path source, naming the source in the trigger", () => {
        const result = reviewPlan([
            renamed(
                'src/utils/saveProject.ts',
                'src/modules/Project/useCases/projectPersistence/saveProject/saveProject.ts',
                10,
                10
            ),
        ]);

        expect(result.riskClasses).toEqual(['cross-domain', 'undo']);
        expect(result.requiredStances).toEqual([
            'correctness',
            'module-boundaries',
            'project-integrity-undo',
            'test-validity',
        ]);
        expect(result.triggers).toContain(
            'undo:src/modules/Project/useCases/projectPersistence/saveProject/saveProject.ts'
        );
    });

    it("should earn native-security from a rename record's exact-path source", () => {
        const result = reviewPlan([renamed('src/utils/desktopBridgeV2.ts', 'src/utils/desktopBridge.ts', 6, 1)]);

        expect(result.riskClasses).toEqual(['native-security']);
        expect(result.requiredStances).toEqual(['correctness', 'security-platform', 'test-validity']);
        expect(result.triggers).toContain('native-security:src/utils/desktopBridge.ts');
    });

    it('should keep a rename whose both sides are outside specialist trees small', () => {
        const result = reviewPlan([
            renamed('src/components/MarkdownView.tsx', 'src/components/SafeMarkdown.tsx', 12, 4),
        ]);

        expect(result.riskClasses).toEqual(['small']);
        expect(result.requiredStances).toEqual(['correctness', 'test-validity']);
        expect(result.triggers).toEqual(['small:handwritten-lines<=200']);
    });

    it("should earn a rename-into-test-path record's specialist classes from its handwritten source, as the delete+add form does", () => {
        const result = reviewPlan([
            renamed(
                'src/modules/AudioEngine/__tests__/Mixdown.spec.ts',
                'src/modules/AudioEngine/engine/Mixdown.ts',
                40,
                0,
                'tests'
            ),
        ]);

        expect(result.riskClasses).toEqual(['realtime-audio']);
        expect(result.requiredStances).toEqual(['correctness', 'realtime-audio', 'test-validity']);
        expect(result.triggers).toContain('realtime-audio:src/modules/AudioEngine/');
        expect(result.riskClasses).toEqual(
            reviewPlan([
                handwritten('src/modules/AudioEngine/engine/Mixdown.ts', 0, 40),
                changed('src/modules/AudioEngine/__tests__/Mixdown.spec.ts', 'tests', 40, 0),
            ]).riskClasses
        );
    });

    it('should keep a rename whose both sides are tests test-only, so genuinely all-tests records never gain a specialist class', () => {
        const result = reviewPlan([
            renamed(
                'src/modules/AudioEngine/__tests__/Bus.spec.ts',
                'src/modules/AudioEngine/engine/Bus.spec.ts',
                12,
                2,
                'tests',
                'tests'
            ),
        ]);

        expect(result.riskClasses).toEqual(['test-only']);
        expect(result.requiredStances).toEqual(['test-validity']);
        expect(result.triggers).toEqual(['test-only:all-paths-are-tests']);
    });

    it('should call a change that touches only docs docs-only, earning one stance', () => {
        const result = reviewPlan([changed('docs/06-testing.md', 'docs', 12, 3), changed('AGENTS.md', 'docs', 4, 9)]);

        expect(result.riskClasses).toEqual(['docs-only']);
        expect(result.requiredStances).toEqual(['correctness']);
        expect(result.triggers).toEqual(['docs-only:all-paths-are-docs']);
    });

    it.each([
        ['a test', changed('scripts/__tests__/reviewDiffSummary.spec.ts', 'tests', 1, 0)],
        ['a handwritten path', handwritten('scripts/reviewDiffSummary.ts', 1, 0)],
        ['a generated path', changed('pnpm-lock.yaml', 'generated', 1, 0)],
    ])('should not call docs plus %s docs-only', (_label, other) => {
        const result = reviewPlan([changed('docs/06-testing.md', 'docs', 12, 3), other]);

        expect(result.riskClasses).not.toContain('docs-only');
    });

    it.each([
        ['.github/workflows/nightly.test.yml', 'tests'],
        ['.github/workflows/deploy.spec.yml', 'tests'],
    ] as const)('should plan a workflow named %s native-security, never test-only', (path, group) => {
        const result = reviewPlan([changed(path, group, 3, 1)]);

        expect(result.riskClasses).toEqual(['native-security']);
        expect(result.triggers).toEqual(['native-security:.github/workflows/']);
        expect(reviewStanceFloor(result)).toBe(3);
    });

    it('should not plan a .github/ Markdown template docs-only', () => {
        const result = reviewPlan([changed('.github/pull_request_template.md', 'docs', 4, 2)]);

        expect(result.riskClasses).toEqual(['small-tooling']);
        expect(reviewStanceFloor(result)).toBe(3);
    });

    it.each([
        ['docs/run.sh', 'docs'],
        ['docs/manual/coverage-exceptions.json', 'docs'],
        ['public/legal/RELINKING.md', 'docs'],
    ] as const)('should plan %s above docs-only, since docs-only is Markdown outside public/', (path, group) => {
        const result = reviewPlan([changed(path, group, 4, 2)]);

        expect(result.riskClasses).not.toContain('docs-only');
        expect(reviewStanceFloor(result)).toBeGreaterThanOrEqual(2);
    });

    it('should count a large non-Markdown file under docs/ toward the size budget, not skip it as docs', () => {
        const result = planNumstat(['250\t0\tdocs/tools/gen.ts']);

        expect(result.riskClasses).toEqual(['ordinary']);
        expect(reviewStanceFloor(result)).toBe(3);
    });

    it('should not let large Markdown under docs/ push a small code change past the budget', () => {
        const result = planNumstat(['5\t0\tsrc/x.ts', '400\t0\tdocs/06-testing.md']);

        expect(result.riskClasses).toEqual(['small']);
    });

    it.each(['docs/06-testing.md', 'AGENTS.md'])('should keep %s alone docs-only with a floor of one', (path) => {
        const result = reviewPlan([changed(path, 'docs', 4, 2)]);

        expect(result.riskClasses).toEqual(['docs-only']);
        expect(reviewStanceFloor(result)).toBe(1);
    });

    it.each(['scripts/__tests__/x.spec.ts', 'electron/main.test.ts'])('should keep %s alone test-only', (path) => {
        expect(reviewPlan([changed(path, 'tests', 4, 2)]).riskClasses).toEqual(['test-only']);
    });

    /** Plans a NUL-delimited numstat through the real diff classification, as review:prepare does. */
    function planNumstat(records: readonly string[]): ReviewRiskPlan {
        const root = mkdtempSync(join(tmpdir(), 'review-risk-numstat-'));
        try {
            return reviewPlan(changedReviewPaths(root, Buffer.from([...records, ''].join('\0'))));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }

    it('should plan a dsp lockfile bump with its rebuilt wasm artifacts realtime-audio and native-security', () => {
        const result = planNumstat([
            '12\t9\tcrates/daw-dsp/Cargo.lock',
            '-\t-\tpublic/wasm/daw-dsp/daw_dsp_bg.wasm',
            '3\t3\tpublic/wasm/daw-dsp/daw_dsp.js',
            '2\t2\tpublic/wasm/manifest.json',
        ]);

        expect(result.riskClasses).toEqual(['native-security', 'realtime-audio']);
        expect(result.triggers).toEqual([
            'native-security:crates/',
            'realtime-audio:crates/daw-dsp/',
            'realtime-audio:public/wasm/',
        ]);
        expect(reviewStanceFloor(result)).toBe(3);
    });

    it.each([
        [['5\t5\tpnpm-lock.yaml'], 'pnpm-lock.yaml alone'],
        [['5\t5\tserver/package-lock.json'], 'the server package-lock.json alone'],
        [['5\t5\tscripts/__tests__/x.spec.ts', '5\t5\tpnpm-lock.yaml'], 'a test plus the lockfile'],
        [['5\t5\tdocs/06-testing.md', '5\t5\tpnpm-lock.yaml'], 'docs plus the lockfile'],
    ])('should keep %j (%s) small', (records) => {
        expect(planNumstat(records).riskClasses).toEqual(['small']);
    });

    it.each(['Cargo.lock', 'Cargo.toml'])(
        'should plan the workspace root %s alone native-security and realtime-audio, since every crate resolves through it',
        (path) => {
            const result = planNumstat([`5\t5\t${path}`]);

            expect(result.riskClasses).toEqual(['native-security', 'realtime-audio']);
            expect(result.triggers).toEqual([`native-security:${path}`, `realtime-audio:${path}`]);
            expect(reviewStanceFloor(result)).toBe(3);
        }
    );

    it.each([
        'electron-builder.yml',
        'build/entitlements.mac.plist',
        'build/entitlements.mas.inherit.plist',
        'scripts/flipElectronFuses.ts',
        'scripts/buildElectronPreload.ts',
        'scripts/electronRuntimeContract.ts',
        'scripts/checkElectronRuntimeProvenance.ts',
        '.cargo/config.toml',
        'rust-toolchain.toml',
    ])('should plan the packaging or toolchain surface %s alone native-security', (path) => {
        const result = planNumstat([`5\t5\t${path}`]);

        expect(result.riskClasses).toEqual(['native-security']);
        expect(result.triggers).toEqual([`native-security:${path}`]);
    });

    it.each([
        [['5\t0\tsrc/modules/Tuner/x.ts'], 'small', 2],
        [['5\t0\tscripts/foo.ts'], 'small-tooling', 3],
        [['5\t0\tvite.config.ts'], 'small-tooling', 3],
        [['5\t0\tsrc/x.ts', '5\t0\tscripts/y.ts'], 'small-tooling', 3],
        [['5\t5\tpnpm-lock.yaml'], 'small', 2],
        [['5\t0\tsrc.bak/x.ts'], 'small-tooling', 3],
        [['5\t0\tsrcs/x.ts'], 'small-tooling', 3],
        [['5\t0\tdocs/tools/gen.ts'], 'small-tooling', 3],
    ] as const)('should plan %j %s with a floor of %i', (records, riskClass, floor) => {
        const result = planNumstat(records);

        expect(result.riskClasses).toEqual([riskClass]);
        expect(reviewStanceFloor(result)).toBe(floor);
    });

    it.each([
        'package.json',
        'pnpm-workspace.yaml',
        '.cargo/config',
        'rust-toolchain',
        'scripts/buildNativeAddon.ts',
        'scripts/ensurePinnedRustToolchain.sh',
        'scripts/prepareReviewEntry.ts',
        'scripts/installCleanupLanes.ts',
        '.github/CODEOWNERS',
        '.github/dependabot.yml',
    ])(
        'should plan the dependency, toolchain, review-tooling or cleanup-installer surface %s alone native-security',
        (path) => {
            const result = planNumstat([`5\t5\t${path}`]);

            expect(result.riskClasses).toEqual(['native-security']);
            expect(result.triggers).toEqual([`native-security:${path}`]);
            expect(reviewStanceFloor(result)).toBe(3);
        }
    );

    it('classifies the shared WASM builder for audio and security review', () => {
        const result = planNumstat(['5\t5\tscripts/buildWasmPackage.ts']);
        expect(result.riskClasses).toContain('realtime-audio');
        expect(result.riskClasses).toContain('native-security');
        expect(result.triggers).toContain('realtime-audio:scripts/buildWasmPackage.ts');
        expect(result.triggers).toContain('native-security:scripts/buildWasmPackage.ts');
    });

    it.each([
        ['public/audio/worklets/sidechain-compressor-processor.js', 'realtime-audio:public/audio/worklets/'],
        ['scripts/gen-daw-dsp-worklet.ts', 'realtime-audio:scripts/gen-daw-dsp-worklet.ts'],
        ['scripts/gen-scoring-worklet.ts', 'realtime-audio:scripts/gen-scoring-worklet.ts'],
        ['scripts/gen-proof-chamber-worklet.ts', 'realtime-audio:scripts/gen-proof-chamber-worklet.ts'],
        ['scripts/workletPolyfills.ts', 'realtime-audio:scripts/workletPolyfills.ts'],
    ])('should plan the worklet surface %s alone realtime-audio', (path, trigger) => {
        const result = planNumstat([`5\t5\t${path}`]);

        expect(result.riskClasses).toEqual(['realtime-audio']);
        expect(result.triggers).toEqual([trigger]);
        expect(reviewStanceFloor(result)).toBe(3);
    });

    it('should not take a build/ icon for an entitlements file', () => {
        expect(planNumstat(['-\t-\tbuild/icons/icon.png']).riskClasses).toEqual(['small-tooling']);
    });

    it('should earn nothing light from a rename whose source was a .github/ template', () => {
        const result = reviewPlan([
            renamed('docs/pull_request_template.md', '.github/pull_request_template.md', 1, 1, 'docs', 'docs'),
        ]);

        expect(result.riskClasses).toEqual(['small-tooling']);
        expect(reviewStanceFloor(result)).toBe(3);
    });

    it('should earn native-security from a rename whose source was a .github/ workflow named like a spec', () => {
        const result = reviewPlan([
            renamed('scripts/deploy.yml', '.github/workflows/deploy.spec.yml', 1, 1, 'handwritten', 'tests'),
        ]);

        expect(result.riskClasses).toEqual(['native-security']);
        expect(result.triggers).toEqual(['native-security:.github/workflows/']);
    });

    it('should keep docs plus a lockfile small', () => {
        const result = reviewPlan([
            changed('docs/06-testing.md', 'docs', 4, 2),
            changed('pnpm-lock.yaml', 'generated', 9, 9),
        ]);

        expect(result.riskClasses).toEqual(['small']);
    });

    it('should not call a rename out of handwritten code into docs docs-only', () => {
        const result = reviewPlan([renamed('docs/notes.md', 'scripts/notes.ts', 1, 1, 'docs', 'handwritten')]);

        expect(result.riskClasses).toEqual(['small-tooling']);
    });

    it('should call an empty path list small', () => {
        const result = reviewPlan([]);

        expect(result.riskClasses).toEqual(['small']);
        expect(result.requiredStances).toEqual(['correctness', 'test-validity']);
        expect(result.triggers).toEqual(['small:handwritten-lines<=200']);
    });

    it('should require code-craft from the ordinary class alone, never from a small or specialist class', () => {
        const corpus = [
            reviewPlan([handwritten('src/components/SafeMarkdown.tsx', 5, 1)]),
            reviewPlan([changed('scripts/__tests__/reviewDiffSummary.spec.ts', 'tests', 50, 0)]),
            reviewPlan([
                handwritten('src/modules/Transport/models/TempoMap.ts', 5, 1),
                handwritten('src/modules/Arrangement/useCases/addTrack.ts', 5, 1),
            ]),
            reviewPlan([handwritten('src/modules/AudioEngine/engine/BusNode.ts', 5, 1)]),
            reviewPlan([handwritten('electron/main/bridge.ts', 5, 1)]),
            reviewPlan([handwritten('src/modules/AiRuntime/useCases/aiPanelActions/undoLastAction.ts', 5, 1)]),
        ];

        for (const result of corpus) {
            expect(result.requiredStances).toEqual(earned(result.riskClasses));
            expect(result.requiredStances).not.toContain('code-craft');
        }

        const overBudget = reviewPlan([handwritten('src/modules/Transport/models/TempoMap.ts', 201, 0)]);
        expect(overBudget.riskClasses).toEqual(['ordinary']);
        expect(overBudget.requiredStances).toEqual(earned(['ordinary']));
        expect(overBudget.requiredStances).toContain('code-craft');
    });
});

describe('reviewStanceFloor', () => {
    it.each([
        [['docs-only'], 1],
        [['test-only'], 1],
        [['small'], 2],
        [['ordinary'], 3],
        [['cross-domain'], 3],
        [['realtime-audio'], 3],
        [['native-security', 'realtime-audio'], 3],
        [['native-security', 'undo'], 3],
    ] as const)('should require %j plans to draw %i distinct stances', (riskClasses, floor) => {
        expect(reviewStanceFloor({ riskClasses: [...riskClasses] })).toBe(floor);
    });

    it('should cap the default floor at the stances the classes earn', () => {
        // A hand-built combination the policy never emits still earns its classes' union, never more.
        expect(reviewStanceFloor({ riskClasses: ['small', 'test-only'] })).toBe(2);
    });
});

describe('parseReviewRiskPlan', () => {
    const validPlan = planReviewRisk({
        pr: 2999,
        headSha: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        paths: [handwritten('src/components/SafeMarkdown.tsx', 5, 2)],
    });

    it('should round-trip a plan the policy produced', () => {
        expect(parseReviewRiskPlan(validPlan)).toEqual(validPlan);
        expect(parseReviewRiskPlan(structuredClone(validPlan))).toEqual(validPlan);
    });

    it('should refuse a plan whose requiredStances widens what its riskClasses earn', () => {
        expect(() =>
            parseReviewRiskPlan({
                ...validPlan,
                requiredStances: ['correctness', 'security-platform', 'test-validity'],
            })
        ).toThrow(/requiredStances must equal/u);
    });

    it('should refuse a plan whose requiredStances narrows what its riskClasses earn', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, requiredStances: ['correctness'] })).toThrow(
            /requiredStances must equal/u
        );
    });

    it('should refuse an unsorted requiredStances list', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, requiredStances: ['test-validity', 'correctness'] })).toThrow(
            /requiredStances must be sorted/u
        );
    });

    it('should refuse a duplicated riskClasses entry', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, riskClasses: ['small', 'small'] })).toThrow(
            /riskClasses must not contain duplicates/u
        );
    });

    it('should refuse an unknown riskClasses entry', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, riskClasses: ['ordinary', 'risky'] })).toThrow(
            /riskClasses contains an unknown class/u
        );
    });

    it('should refuse an unknown requiredStances entry', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, requiredStances: ['test-validity', 'vibes'] })).toThrow(
            /requiredStances contains an unknown stance/u
        );
    });

    it('should refuse a blank headSha', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, headSha: '   ' })).toThrow(/headSha/u);
    });

    it('should refuse an empty trigger list', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, triggers: [] })).toThrow(/triggers must not be empty/u);
    });

    it('should refuse a blank trigger', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, triggers: [' '] })).toThrow(/triggers/u);
    });

    it('should refuse a wrong format', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, format: 'risk-plan-v2' })).toThrow(/format/u);
    });

    it('should refuse a non-positive pr', () => {
        expect(() => parseReviewRiskPlan({ ...validPlan, pr: 0 })).toThrow(/pr must be a positive integer/u);
    });

    it('should refuse a value that is not an object', () => {
        expect(() => parseReviewRiskPlan('risk-plan-v1')).toThrow(/must be an object/u);
    });
});
