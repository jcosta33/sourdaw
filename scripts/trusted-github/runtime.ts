import { trustedDependencyPaths, type TrustedGithubWriteCommand } from './command-closures.ts';
import {
    HEALTH_GATES_WORKFLOW_PATH,
    summarizeGateWorkflow,
    type GateWorkflowYamlParser,
    type TrustedGateWorkflow,
} from './gate-workflow.ts';
import {
    executeTrustedSnapshot,
    type TrustedSnapshotLauncherBinding,
    type TrustedSourcePort,
} from './snapshot-runner.ts';
import { assertTrustedSourceGraph } from './source-graph.ts';

export type TrustedRuntimeOptions = {
    parseYaml?: GateWorkflowYamlParser;
};

export type PinnedTrustedWriteInput = {
    command: TrustedGithubWriteCommand;
    args: string[];
    commit: string;
    binding: TrustedSnapshotLauncherBinding;
    readOriginSource: (commit: string, path: string) => string;
    parseYaml?: GateWorkflowYamlParser;
};

/**
 * The pinned runtime entry the launcher loads after it has pinned main and read this closure from
 * that commit. It reads the rest of the closure through the launcher-owned verified reader, asserts
 * the declared source graph, computes the gate-workflow summary with the launcher-owned parser, and
 * launches the command from a snapshot built from the pinned bytes.
 */
export async function runTrustedWriteAtPinnedCommit(input: PinnedTrustedWriteInput): Promise<number> {
    const port: TrustedSourcePort = {
        resolveOriginMain: () => input.commit,
        readOriginSource: input.readOriginSource,
        executeSnapshot: (command, args, snapshot) =>
            executeTrustedSnapshot(command, args, { ...snapshot, launcher: input.binding }),
    };
    return runTrustedGithubWriteCommandAtCommit(input.command, input.args, port, input.commit, {
        parseYaml: input.parseYaml,
    });
}

export async function runTrustedGithubWriteCommand(
    command: TrustedGithubWriteCommand,
    args: string[],
    port: TrustedSourcePort,
    options: TrustedRuntimeOptions = {}
): Promise<number> {
    const commit = port.resolveOriginMain();
    return runTrustedGithubWriteCommandAtCommit(command, args, port, commit, options);
}

export async function runTrustedGithubWriteCommandAtCommit(
    command: TrustedGithubWriteCommand,
    args: string[],
    port: TrustedSourcePort,
    commit: string,
    options: TrustedRuntimeOptions = {}
): Promise<number> {
    if (commit.trim() === '') {
        throw new Error('origin/main did not resolve to a commit');
    }
    // Every script the command *executes* is read from `origin/main` and run
    // from the snapshot below, so whatever a lane holds for those — mutated, or
    // merely older than main — cannot reach the GitHub write.
    //
    // The package route is accepted only from the protected primary checkout,
    // where the launcher is pinned and checked before this closure runs. A lane
    // path is command data; no lane package or helper is an executable input.
    const sources = new Map<string, string>();
    for (const path of trustedDependencyPaths(command)) {
        sources.set(path, port.readOriginSource(commit, path));
    }
    assertTrustedSourceGraph(command, sources);
    const gateWorkflow = command === 'deliver' ? await readGateWorkflow(port, commit, options.parseYaml) : undefined;
    return port.executeSnapshot(command, args, { commit, sources, gateWorkflow });
}

function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Only `deliver` reads a workflow, and it reads it at the same pinned commit its own code came from
 * — never the working tree, never a local `HEAD`, either of which would let one unpulled or
 * uncommitted edit reshape the merge gate.
 *
 * An unreadable workflow is carried across as a reason rather than thrown here, so the refusal is
 * worded and owned by the gate. Nothing is resolved or filtered on the way: whatever the workflow
 * declares for a job arrives as it was written.
 */
async function readGateWorkflow(
    port: TrustedSourcePort,
    commit: string,
    parseYaml: GateWorkflowYamlParser | undefined
): Promise<TrustedGateWorkflow> {
    if (parseYaml === undefined) {
        return { unreadable: 'the launcher did not supply a workflow parser' };
    }
    let source: string;
    try {
        source = port.readOriginSource(commit, HEALTH_GATES_WORKFLOW_PATH);
    } catch (error) {
        return { unreadable: `it cannot be read at ${commit}: ${errorDetail(error)}` };
    }
    return summarizeGateWorkflow(source, parseYaml, (usesPath) => port.readOriginSource(commit, usesPath));
}
