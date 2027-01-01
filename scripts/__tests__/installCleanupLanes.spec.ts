import { execFileSync, spawnSync } from 'node:child_process';
import {
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';

import { describe, expect, it } from 'vitest';

import { githubAuthorizationGitEnv } from '../githubAppIdentity.ts';
import {
    CLEANUP_LABEL,
    CLEANUP_LAUNCH_WAIT_MS,
    cleanupRuntimeProgram,
    installCleanupLanes,
    refreshCleanupLauncher,
    type CleanupInstallationPort,
    type CleanupRuntimeBinding,
} from '../installCleanupLanes.ts';
import { snapshotImportSpecifiers } from '../trusted-github/import-scan.ts';
import { trustedLocalImportClosure } from '../trustedLocalImportClosure.ts';

/** Mirrors `launchctl print`: top-level fields one tab deep, nested sections deeper with their own `state`. */
function printed(fields: { state?: string; pid?: string; runs: string; exit: string }): string {
    const top = [
        fields.state === undefined ? [] : [`\tstate = ${fields.state}`],
        fields.pid === undefined ? [] : [`\tpid = ${fields.pid}`],
        [`\truns = ${fields.runs}`, `\tlast exit code = ${fields.exit}`],
    ].flat();
    return [`gui/501/${CLEANUP_LABEL} = {`, ...top, '\tevent triggers = {', '\t\tstate = active', '\t}', '}'].join(
        '\n'
    );
}

function fixture() {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-cleanup-install-')));
    const root = join(parent, 'primary');
    const home = join(parent, 'home');
    mkdirSync(root);
    mkdirSync(home);
    const env = githubAuthorizationGitEnv();
    const gitPath = realpathSync(execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim());
    const git = (args: string[]) => execFileSync(gitPath, ['-C', root, ...args], { env, encoding: 'utf8' });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.com']);
    git(['remote', 'add', 'origin', 'https://github.com/jcosta33/sourdaw.git']);
    writeFileSync(join(root, '.git/info/exclude'), '# preserve existing bytes\nlocal-only\n');
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'scripts/trusted-github'));
    writeFileSync(join(root, '.gitignore'), 'Library/\n');
    writeFileSync(join(root, 'scripts/trustedGithubWriteBootstrap.ts'), 'old approved launcher\n');
    writeFileSync(join(root, 'scripts/trusted-github/workerHelper.ts'), 'export {};\n');
    writeFileSync(
        join(root, 'scripts/cleanupLanes.ts'),
        "import { writeFileSync } from 'node:fs';\nimport './trusted-github/workerHelper.ts';\nexport async function runCleanup(root: string) { writeFileSync(root + '/observed', 'ran'); }\n"
    );
    writeFileSync(join(root, 'unrelated'), 'keep');
    git(['add', '.']);
    git(['commit', '-m', 'old primary']);
    // The approved source lives in Git while the primary working tree remains on its older commit.
    const old = git(['rev-parse', 'HEAD']).trim();
    const blob = execFileSync(gitPath, ['-C', root, 'hash-object', '-w', '--stdin'], {
        input: 'new approved launcher\n',
        env,
        encoding: 'utf8',
    }).trim();
    const index = join(root, '.git/install-index');
    const indexEnv = { ...env, GIT_INDEX_FILE: index };
    const indexed = (args: string[]) =>
        execFileSync(gitPath, ['-C', root, ...args], { env: indexEnv, encoding: 'utf8' }).trim();
    indexed(['read-tree', old]);
    indexed(['update-index', '--cacheinfo', '100644', blob, 'scripts/trustedGithubWriteBootstrap.ts']);
    const tree = indexed(['write-tree']);
    const commit = execFileSync(gitPath, ['-C', root, 'commit-tree', tree, '-p', old, '-m', 'approved runtime'], {
        env,
        encoding: 'utf8',
    }).trim();
    git(['update-ref', 'refs/remotes/origin/main', commit]);
    const events: string[][] = [];
    let loaded = false;
    const waits: number[] = [];
    const launch = { prints: [printed({ state: 'running', pid: '123', runs: '1', exit: '(never exited)' })] };
    const port: CleanupInstallationPort = {
        primaryRoot: root,
        home,
        platform: 'darwin',
        uid: 501,
        node: process.execPath,
        git: gitPath,
        gh: gitPath,
        capture: (command, args) => {
            if (command === '/bin/launchctl') {
                events.push(args);
                if (!loaded) {
                    throw new Error('Could not find service in domain');
                }
                return launch.prints.length > 1 ? (launch.prints.shift() ?? '') : (launch.prints[0] ?? '');
            }
            return git(args);
        },
        run: (command, args) => {
            expect(command).toBe('/bin/launchctl');
            events.push(args);
            loaded = args[0] === 'bootstrap';
        },
        wait: (milliseconds) => {
            waits.push(milliseconds);
        },
    };
    return {
        root,
        home,
        git,
        port,
        events,
        waits,
        launch,
        commit,
        dispose: () => rmSync(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }),
    };
}

function replaceApprovedSource(f: ReturnType<typeof fixture>, path: string, contents: string): void {
    f.git(['read-tree', f.commit]);
    const target = join(f.root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
    const blob = f.git(['hash-object', '-w', target]).trim();
    f.git(['update-index', '--cacheinfo', '100644', blob, path]);
    const tree = f.git(['write-tree']).trim();
    const commit = f.git(['commit-tree', tree, '-p', f.commit, '-m', 'test: worker import variant']).trim();
    f.git(['update-ref', 'refs/remotes/origin/main', commit]);
}

function runtimeBinding(runtime: string): CleanupRuntimeBinding {
    return JSON.parse(readFileSync(join(runtime, 'manifest.json'), 'utf8')) as CleanupRuntimeBinding;
}
function runRuntime(runtime: string, binding = runtimeBinding(runtime), cwd?: string) {
    return spawnSync(process.execPath, ['-e', cleanupRuntimeProgram(binding, runtime)], {
        cwd,
        encoding: 'utf8',
        env: { ...githubAuthorizationGitEnv(), NODE_OPTIONS: '', NODE_PATH: '' },
    });
}

describe('cleanup installation', () => {
    it.each(['Library', 'LaunchAgents'])('refuses an aliased %s before plist writes or scheduler actions', (name) => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-launchagents-alias-')));
        try {
            const parent = name === 'Library' ? f.home : join(f.home, 'Library');
            mkdirSync(parent, { recursive: true });
            symlinkSync(foreign, join(parent, name), 'dir');
            const agents = name === 'Library' ? join(foreign, 'LaunchAgents') : foreign;
            mkdirSync(agents, { recursive: true });
            const sentinel = join(agents, `${CLEANUP_LABEL}.plist`);
            writeFileSync(sentinel, 'unrelated external plist\n');
            expect(() => installCleanupLanes(f.port)).toThrow('canonical');
            expect(readFileSync(sentinel, 'utf8')).toBe('unrelated external plist\n');
            expect(f.events).toHaveLength(0);
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it('does not create a LaunchAgents child through an aliased Library', () => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-library-alias-')));
        try {
            symlinkSync(foreign, join(f.home, 'Library'), 'dir');
            expect(() => installCleanupLanes(f.port)).toThrow('canonical');
            expect(existsSync(join(foreign, 'LaunchAgents'))).toBe(false);
            expect(f.events).toHaveLength(0);
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it.each(['Logs', 'Sourdaw', 'lane-cleanup'])(
        'refuses an aliased %s log component before creating children or scheduling',
        (name) => {
            const f = fixture();
            const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-logs-alias-')));
            try {
                const components = ['Library', 'Logs', 'Sourdaw', 'lane-cleanup'];
                const index = components.indexOf(name);
                const parent = join(f.home, ...components.slice(0, index));
                mkdirSync(parent, { recursive: true });
                symlinkSync(foreign, join(parent, name), 'dir');
                const sentinel = join(foreign, 'unrelated');
                writeFileSync(sentinel, 'foreign bytes\n');

                expect(() => installCleanupLanes(f.port)).toThrow('canonical');
                expect(readFileSync(sentinel, 'utf8')).toBe('foreign bytes\n');
                expect(readdirSync(foreign)).toEqual(['unrelated']);
                expect(existsSync(join(f.root, '.agents/lane-cleanup'))).toBe(false);
                expect(f.events).toHaveLength(0);
            } finally {
                f.dispose();
                rmSync(foreign, { recursive: true });
            }
        }
    );

    it('requires an existing canonical home anchor before creating managed directories', () => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-home-alias-')));
        try {
            const alias = join(foreign, 'home');
            symlinkSync(f.home, alias, 'dir');
            expect(() => installCleanupLanes({ ...f.port, home: alias })).toThrow('canonical');
            expect(existsSync(join(f.home, 'Library'))).toBe(false);
            expect(f.events).toHaveLength(0);
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it('refuses a home reached through a symlinked ancestor before creating managed directories', () => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-home-ancestor-alias-')));
        try {
            const ancestor = join(foreign, 'ancestor');
            symlinkSync(dirname(f.home), ancestor, 'dir');
            const home = join(ancestor, basename(f.home));
            expect(lstatSync(home).isSymbolicLink()).toBe(false);
            expect(() => installCleanupLanes({ ...f.port, home })).toThrow('canonical');
            expect(existsSync(join(f.home, 'Library'))).toBe(false);
            expect(f.events).toHaveLength(0);
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it('never reopens a checked installation receipt after a foreign-payload swap', () => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-install-read-swap-')));
        try {
            installCleanupLanes(f.port);
            const directory = join(f.root, '.agents/lane-cleanup');
            const path = join(directory, 'launcher-installation.json');
            const target = join(foreign, 'payload');
            writeFileSync(target, JSON.stringify({ commit: f.commit, hash: 'foreign payload' }));
            const program = `
                import fs from 'node:fs';import cp from 'node:child_process';
                import {syncBuiltinESMExports} from 'node:module';
                const {path,target,root,git,commit,directory,module}=JSON.parse(process.env.SOURDAW_SWAP_FIXTURE);
                const read=fs.readFileSync,open=fs.openSync,close=fs.closeSync;
                let owned,swapped=false,foreignRead=false;const opened=[],closed=new Set();
                fs.openSync=(file,...args)=>{const fd=open(file,...args);if(file===path){owned=fd;opened.push(fd);}return fd;};
                fs.closeSync=(fd)=>{closed.add(fd);return close(fd);};
                fs.readFileSync=(file,...args)=>{
                    if((file===path||file===owned)&&!swapped){fs.renameSync(path,path+'.original');fs.symlinkSync(target,path);swapped=true;}
                    if(file===path&&swapped)foreignRead=true;
                    return read(file,...args);
                };
                syncBuiltinESMExports();
                const {refreshCleanupLauncher}=await import(module);
                let error;try{refreshCleanupLauncher({primaryRoot:root,git,capture:(command,args)=>cp.execFileSync(command,['-C',root,...args],{encoding:'utf8'})},commit,directory);}catch(caught){error=caught.message;}
                console.log(JSON.stringify({swapped,foreignRead,error,opened:opened.length,closed:opened.every(fd=>closed.has(fd))}));
            `;
            const swapFixture = {
                path,
                target,
                root: f.root,
                git: f.port.git,
                commit: f.commit,
                directory,
                module: join(import.meta.dirname, '../installCleanupLanes.ts'),
            };
            const result = JSON.parse(
                execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                    cwd: f.root,
                    encoding: 'utf8',
                    env: { ...githubAuthorizationGitEnv(), SOURDAW_SWAP_FIXTURE: JSON.stringify(swapFixture) },
                })
            );
            expect(result.swapped).toBe(true);
            expect(result.foreignRead).toBe(false);
            expect(result.error).toBeDefined();
            expect(result.opened).toBeGreaterThan(0);
            expect(result.closed).toBe(true);
            expect(readFileSync(target, 'utf8')).toBe(JSON.stringify({ commit: f.commit, hash: 'foreign payload' }));
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it('installs and reinstalls a launchd job with absolute verified runtime and preserves unrelated primary dirt', () => {
        const f = fixture();
        try {
            writeFileSync(join(f.root, 'unrelated'), 'local changes');
            const installed = installCleanupLanes(f.port);
            expect(readFileSync(join(f.root, 'unrelated'), 'utf8')).toBe('local changes');
            expect(readFileSync(join(f.root, 'scripts/trustedGithubWriteBootstrap.ts'), 'utf8')).toBe(
                'new approved launcher\n'
            );
            const plist = readFileSync(installed.plist, 'utf8');
            expect(plist).toContain(`<key>WorkingDirectory</key><string>${f.home}</string>`);
            expect(plist).toContain(
                `<key>StandardOutPath</key><string>${join(f.home, 'Library/Logs/Sourdaw/lane-cleanup/worker.log')}</string>`
            );
            expect(plist).toContain(
                `<key>StandardErrorPath</key><string>${join(f.home, 'Library/Logs/Sourdaw/lane-cleanup/worker-error.log')}</string>`
            );
            expect(plist).toContain('<key>StartInterval</key><integer>300</integer>');
            expect(plist).toContain('<key>RunAtLoad</key><true/>');
            expect(plist).toContain(process.execPath);
            expect(plist).not.toContain('GH_TOKEN');
            expect(plist).toContain('<key>NODE_OPTIONS</key><string></string>');
            expect(plist).toContain('<key>NODE_PATH</key><string></string>');
            expect(f.events).toContainEqual(['bootstrap', 'gui/501', installed.plist]);
            expect(f.git(['check-ignore', '.agents/lane-cleanup/worker.log']).trim()).toBe(
                '.agents/lane-cleanup/worker.log'
            );
            installCleanupLanes(f.port);
            expect(f.events).toContainEqual(['bootout', `gui/501/${CLEANUP_LABEL}`]);
            expect(readFileSync(join(f.root, '.git/info/exclude'), 'utf8')).toBe(
                '# preserve existing bytes\nlocal-only\n/.agents/lane-cleanup/\n'
            );
            expect(f.git(['diff', '--name-only']).trim().split('\n').sort()).toEqual([
                'scripts/trustedGithubWriteBootstrap.ts',
                'unrelated',
            ]);
        } finally {
            f.dispose();
        }
    });

    it.each([
        ['worker.log', 'hardlink'],
        ['worker-error.log', 'symlink'],
    ])('leaves obsolete primary %s %s untouched while installing', (name, alias) => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-cleanup-log-alias-')));
        try {
            const directory = join(f.root, '.agents/lane-cleanup');
            mkdirSync(directory, { recursive: true });
            const target = join(foreign, 'unrelated-data');
            const bytes = 'unrelated private fixture bytes\n';
            writeFileSync(target, bytes);
            if (alias === 'hardlink') {
                linkSync(target, join(directory, name));
            } else {
                symlinkSync(target, join(directory, name));
            }

            const installed = installCleanupLanes(f.port);
            expect(f.events).toContainEqual(['bootstrap', 'gui/501', installed.plist]);
            expect(readFileSync(target, 'utf8')).toBe(bytes);
            expect(readFileSync(join(directory, name), 'utf8')).toBe(bytes);
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it.each([
        ['worker.log', 'hardlink'],
        ['worker.log', 'symlink'],
        ['worker-error.log', 'hardlink'],
        ['worker-error.log', 'symlink'],
    ])('refuses a current %s %s without changing its external target', (name, alias) => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-internal-log-alias-')));
        try {
            const logs = join(f.home, 'Library/Logs/Sourdaw/lane-cleanup');
            mkdirSync(logs, { recursive: true });
            const target = join(foreign, 'unrelated-data');
            writeFileSync(target, 'foreign bytes\n');
            if (alias === 'hardlink') {
                linkSync(target, join(logs, name));
            } else {
                symlinkSync(target, join(logs, name));
            }

            expect(() => installCleanupLanes(f.port)).toThrow('exclusive regular file');
            expect(readFileSync(target, 'utf8')).toBe('foreign bytes\n');
            expect(existsSync(join(f.root, '.agents/lane-cleanup'))).toBe(false);
            expect(f.events).toHaveLength(0);
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it('preserves ordinary existing one-link logs through installation and reinstallation', () => {
        const f = fixture();
        try {
            const directory = join(f.root, '.agents/lane-cleanup');
            const logs = join(f.home, 'Library/Logs/Sourdaw/lane-cleanup');
            mkdirSync(directory, { recursive: true });
            mkdirSync(logs, { recursive: true });
            for (const name of ['worker.log', 'worker-error.log']) {
                writeFileSync(join(directory, name), `existing ${name} bytes\n`);
                writeFileSync(join(logs, name), `internal ${name} bytes\n`);
            }
            const installed = installCleanupLanes(f.port);
            installCleanupLanes(f.port);
            expect(f.events).toContainEqual(['bootstrap', 'gui/501', installed.plist]);
            for (const name of ['worker.log', 'worker-error.log']) {
                expect(readFileSync(join(directory, name), 'utf8')).toBe(`existing ${name} bytes\n`);
                expect(readFileSync(join(logs, name), 'utf8')).toBe(`internal ${name} bytes\n`);
            }
        } finally {
            f.dispose();
        }
    });

    it('refuses locally modified or staged launcher bytes without overwriting them', () => {
        const f = fixture();
        try {
            writeFileSync(join(f.root, 'scripts/trustedGithubWriteBootstrap.ts'), 'local edit');
            expect(() => installCleanupLanes(f.port)).toThrow('local changes');
            expect(readFileSync(join(f.root, 'scripts/trustedGithubWriteBootstrap.ts'), 'utf8')).toBe('local edit');
            expect(f.events).toHaveLength(0);
        } finally {
            f.dispose();
        }
    });

    it.each(['hardlink', 'symlink', 'dangling symlink'])(
        'refuses an exclusion %s without modifying or creating its external target',
        (alias) => {
            const f = fixture();
            const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-exclude-alias-')));
            try {
                const target = join(foreign, 'exclude');
                const bytes = '# foreign exclusion bytes\nforeign-only';
                if (alias !== 'dangling symlink') {
                    writeFileSync(target, bytes);
                }
                const exclude = join(f.root, '.git/info/exclude');
                rmSync(exclude);
                if (alias === 'hardlink') {
                    linkSync(target, exclude);
                } else {
                    symlinkSync(target, exclude);
                }
                expect(() => installCleanupLanes(f.port)).toThrow();
                if (alias === 'dangling symlink') {
                    expect(existsSync(target)).toBe(false);
                } else {
                    expect(readFileSync(target, 'utf8')).toBe(bytes);
                }
                expect(readFileSync(join(f.root, 'scripts/trustedGithubWriteBootstrap.ts'), 'utf8')).toBe(
                    'old approved launcher\n'
                );
                expect(f.events).toHaveLength(0);
            } finally {
                f.dispose();
                rmSync(foreign, { recursive: true });
            }
        }
    );

    it('creates a missing exclusion file once and preserves existing regular-file bytes', () => {
        const f = fixture();
        try {
            const path = join(f.root, '.git/info/exclude');
            rmSync(path);
            installCleanupLanes(f.port);
            installCleanupLanes(f.port);
            expect(readFileSync(path, 'utf8')).toBe('/.agents/lane-cleanup/\n');
            writeFileSync(path, '# keep CRLF bytes\r\nother-only');
            installCleanupLanes(f.port);
            installCleanupLanes(f.port);
            expect(readFileSync(path, 'utf8')).toBe('# keep CRLF bytes\r\nother-only\n/.agents/lane-cleanup/\n');
        } finally {
            f.dispose();
        }
    });

    it.each(['new hardlink', 'replacement symlink'])(
        'refuses a %s introduced after the exclusion descriptor was opened',
        (race) => {
            const f = fixture();
            const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-exclude-race-')));
            try {
                const program = `
                    import fs from 'node:fs';
                    import {syncBuiltinESMExports} from 'node:module';
                    const root=${JSON.stringify(f.root)},foreign=${JSON.stringify(foreign)},race=${JSON.stringify(race)};
                    const path=root+'/.git/info/exclude',alias=foreign+'/exclude';
                    const read=fs.readFileSync,open=fs.openSync;
                    let owned,swapped=false;
                    fs.openSync=(file,...args)=>{const fd=open(file,...args);if(file===path)owned=fd;return fd;};
                    fs.readFileSync=(file,...args)=>{
                        const bytes=read(file,...args);
                        if(file===owned&&!swapped){
                            swapped=true;
                            if(race==='new hardlink')fs.linkSync(path,alias);
                            else{fs.renameSync(path,alias);fs.symlinkSync(foreign+'/missing',path);}
                        }
                        return bytes;
                    };
                    syncBuiltinESMExports();
                    const {ensureCleanupExcluded}=await import(${JSON.stringify(join(import.meta.dirname, '../cleanupLanes.ts'))});
                    let error;
                    try{ensureCleanupExcluded(root);}catch(caught){error=caught.message;}
                    console.log(JSON.stringify({swapped,error,bytes:read(alias,'utf8'),created:fs.existsSync(foreign+'/missing')}));
                `;
                const result = JSON.parse(
                    execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                        cwd: f.root,
                        encoding: 'utf8',
                        env: githubAuthorizationGitEnv(),
                    })
                );
                expect(result.swapped).toBe(true);
                expect(result.error).toContain('exclusively owned');
                expect(result.bytes).toBe('# preserve existing bytes\nlocal-only\n');
                expect(result.created).toBe(false);
            } finally {
                f.dispose();
                rmSync(foreign, { recursive: true });
            }
        }
    );

    it('refuses a launcher reached through a symlinked scripts parent before any refresh writes', () => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-foreign-launcher-')));
        try {
            const scripts = join(f.root, 'scripts');
            renameSync(scripts, join(foreign, 'scripts'));
            symlinkSync(join(foreign, 'scripts'), scripts, 'dir');
            writeFileSync(join(foreign, 'unrelated'), 'foreign data');
            const directory = join(f.root, '.agents/lane-cleanup');
            mkdirSync(directory, { recursive: true });
            expect(() => refreshCleanupLauncher(f.port, f.commit, directory)).toThrow('canonical');
            expect(readFileSync(join(foreign, 'scripts/trustedGithubWriteBootstrap.ts'), 'utf8')).toBe(
                'old approved launcher\n'
            );
            expect(readFileSync(join(foreign, 'unrelated'), 'utf8')).toBe('foreign data');
            expect(existsSync(join(directory, 'launcher-installation.json'))).toBe(false);
            expect(f.events).toHaveLength(0);
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it.each(['primary alias', 'launcher symlink'])('refuses a %s before launcher refresh writes', (escape) => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-launcher-alias-')));
        try {
            mkdirSync(join(f.root, '.agents/lane-cleanup'), { recursive: true });
            let root = f.root;
            const launcher = join(f.root, 'scripts/trustedGithubWriteBootstrap.ts');
            const target = join(foreign, 'launcher');
            if (escape === 'primary alias') {
                root = join(foreign, 'primary');
                symlinkSync(f.root, root, 'dir');
                writeFileSync(target, 'unrelated foreign data');
            } else {
                renameSync(launcher, target);
                symlinkSync(target, launcher);
            }
            expect(() =>
                refreshCleanupLauncher({ ...f.port, primaryRoot: root }, f.commit, join(root, '.agents/lane-cleanup'))
            ).toThrow('canonical');
            expect(readFileSync(target, 'utf8')).toBe(
                escape === 'primary alias' ? 'unrelated foreign data' : 'old approved launcher\n'
            );
            expect(existsSync(join(f.root, '.agents/lane-cleanup/launcher-installation.json'))).toBe(false);
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it('remains runnable when a disposable author directory is removed and fails closed on tampering', () => {
        const f = fixture();
        try {
            const installed = installCleanupLanes(f.port);
            // Runtime is sourced from approved Git objects, never the primary files or author directory.
            writeFileSync(join(f.root, 'scripts/cleanupLanes.ts'), "throw new Error('unapproved primary source');\n");
            const disposable = join(f.root, '.agents/worktrees/author');
            mkdirSync(disposable, { recursive: true });
            rmSync(disposable, { recursive: true });
            expect(runRuntime(installed.runtime, runtimeBinding(installed.runtime), f.home).status).toBe(0);
            expect(readFileSync(join(f.root, 'observed'), 'utf8')).toBe('ran');
            expect(existsSync(join(f.home, 'observed'))).toBe(false);
            writeFileSync(join(installed.runtime, 'scripts/cleanupLanes.ts'), "throw Error('tampered executed');\n");
            const result = runRuntime(installed.runtime);
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('source changed');
            expect(result.stderr).not.toContain('tampered executed');
        } finally {
            f.dispose();
        }
    });

    it('refuses tampered manifests, unsafe source paths and foreign primary registries before execution', () => {
        const f = fixture();
        try {
            const installed = installCleanupLanes(f.port);
            const binding = runtimeBinding(installed.runtime);
            writeFileSync(join(installed.runtime, 'manifest.json'), '{}\n');
            expect(runRuntime(installed.runtime, binding).stderr).toContain('manifest changed');
            expect(() =>
                cleanupRuntimeProgram(
                    { ...binding, sources: [{ path: '../outside.ts', hash: 'x' }] },
                    installed.runtime
                )
            ).toThrow('unsafe source path');
            const foreign = {
                ...f.port,
                capture: (command: string, args: string[]) =>
                    args.includes('list') ? 'worktree /foreign\0' : f.port.capture(command, args),
            };
            expect(() => installCleanupLanes(foreign)).toThrow('protected primary repository');
        } finally {
            f.dispose();
        }
    });

    it('refuses a symlinked runtime destination before writing outside the primary operational root', () => {
        const f = fixture();
        const foreign = mkdtempSync(join(tmpdir(), 'sourdaw-foreign-runtime-'));
        try {
            mkdirSync(join(f.root, '.agents/lane-cleanup'), { recursive: true });
            symlinkSync(foreign, join(f.root, '.agents/lane-cleanup/runtimes'), 'dir');
            expect(() => installCleanupLanes(f.port)).toThrow('runtime directory is not inside');
            expect(f.events).toHaveLength(0);
            expect(readFileSync(join(f.root, 'scripts/trustedGithubWriteBootstrap.ts'), 'utf8')).toBe(
                'old approved launcher\n'
            );
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it('rolls back and names the remediation when launchd cannot initialize the job', () => {
        const f = fixture();
        try {
            f.launch.prints = [printed({ runs: '1', exit: '78: EX_CONFIG' })];
            let message = '';
            try {
                installCleanupLanes(f.port);
            } catch (error) {
                message = error instanceof Error ? error.message : String(error);
            }
            expect(message).toContain(realpathSync(process.execPath));
            expect(message).toContain(f.root);
            expect(message).toContain('Inspect launchctl print and the macOS system log');
            expect(message).toContain(join(f.home, 'Library/Logs/Sourdaw/lane-cleanup/worker-error.log'));
            expect(message).toContain('Only if the macOS privacy log identifies a denial');
            expect(message).toContain('Removable Volumes access');
            expect(message).toContain('pnpm lane:cleanup:install');
            expect(f.events.findIndex((args) => args[0] === 'bootstrap')).toBeGreaterThanOrEqual(0);
            expect(f.events.at(-2)?.[0]).toBe('print');
            expect(f.events.at(-1)).toEqual(['bootout', `gui/501/${CLEANUP_LABEL}`]);
            expect(existsSync(join(f.home, 'Library/LaunchAgents', `${CLEANUP_LABEL}.plist`))).toBe(false);
            expect(readdirSync(join(f.root, '.agents/lane-cleanup/runtimes'))).toEqual([]);
            expect(f.waits).toHaveLength(0);
        } finally {
            f.dispose();
        }
    });

    it('restores and re-bootstraps the previous job and removes the new runtime when a reinstall cannot launch', () => {
        const f = fixture();
        try {
            const previous = installCleanupLanes(f.port);
            const previousBytes = readFileSync(previous.plist, 'utf8');
            const runtimes = dirname(previous.runtime);
            f.events.length = 0;
            f.launch.prints = [printed({ runs: '1', exit: '78: EX_CONFIG' })];

            expect(() => installCleanupLanes(f.port)).toThrow(/could not initialize.*Full Disk Access/);

            expect(readFileSync(previous.plist, 'utf8')).toBe(previousBytes);
            expect(f.events.slice(-3)).toEqual([
                ['print', `gui/501/${CLEANUP_LABEL}`],
                ['bootout', `gui/501/${CLEANUP_LABEL}`],
                ['bootstrap', 'gui/501', previous.plist],
            ]);
            expect(readdirSync(runtimes)).toEqual([basename(previous.runtime)]);
        } finally {
            f.dispose();
        }
    });

    it('says the previous job could not be restored when its re-bootstrap fails', () => {
        const f = fixture();
        try {
            const previous = installCleanupLanes(f.port);
            const previousBytes = readFileSync(previous.plist, 'utf8');
            f.launch.prints = [printed({ runs: '1', exit: '78: EX_CONFIG' })];
            let bootstraps = 0;
            const port: CleanupInstallationPort = {
                ...f.port,
                run: (command, args) => {
                    if (args[0] === 'bootstrap' && ++bootstraps === 2) {
                        throw new Error('Bootstrap failed: 5: Input/output error');
                    }
                    f.port.run(command, args);
                },
            };

            expect(() => installCleanupLanes(port)).toThrow(
                /could not initialize.*previous cleanup job could not be restored: Bootstrap failed: 5/
            );
            expect(readFileSync(previous.plist, 'utf8')).toBe(previousBytes);
        } finally {
            f.dispose();
        }
    });

    function failingFirstBootstrap(port: CleanupInstallationPort): CleanupInstallationPort {
        let bootstraps = 0;
        return {
            ...port,
            run: (command, args) => {
                if (args[0] === 'bootstrap' && ++bootstraps === 1) {
                    throw new Error('Bootstrap failed: 5: Input/output error');
                }
                port.run(command, args);
            },
        };
    }

    it('restores the previous job and removes the new runtime when the new bootstrap throws', () => {
        const f = fixture();
        try {
            const previous = installCleanupLanes(f.port);
            const previousBytes = readFileSync(previous.plist, 'utf8');
            f.events.length = 0;

            expect(() => installCleanupLanes(failingFirstBootstrap(f.port))).toThrow(
                /^Bootstrap failed: 5: Input\/output error$/
            );

            expect(readFileSync(previous.plist, 'utf8')).toBe(previousBytes);
            expect(f.events.slice(-2)).toEqual([
                ['bootout', `gui/501/${CLEANUP_LABEL}`],
                ['bootstrap', 'gui/501', previous.plist],
            ]);
            expect(readdirSync(dirname(previous.runtime))).toEqual([basename(previous.runtime)]);
        } finally {
            f.dispose();
        }
    });

    it('removes the new plist and runtime when the first bootstrap throws with no previous job', () => {
        const f = fixture();
        try {
            expect(() => installCleanupLanes(failingFirstBootstrap(f.port))).toThrow(
                /^Bootstrap failed: 5: Input\/output error$/
            );

            expect(existsSync(join(f.home, 'Library/LaunchAgents', `${CLEANUP_LABEL}.plist`))).toBe(false);
            expect(readdirSync(join(f.root, '.agents/lane-cleanup/runtimes'))).toEqual([]);
        } finally {
            f.dispose();
        }
    });

    function failingRollbackBootout(port: CleanupInstallationPort, message: string): CleanupInstallationPort {
        let bootouts = 0;
        const failing = failingFirstBootstrap(port);
        return {
            ...failing,
            run: (command, args) => {
                if (args[0] === 'bootout' && ++bootouts === 2) {
                    throw new Error(message);
                }
                failing.run(command, args);
            },
        };
    }

    it('still restores the previous job when the rollback finds the new job already unloaded', () => {
        const f = fixture();
        try {
            const previous = installCleanupLanes(f.port);
            const previousBytes = readFileSync(previous.plist, 'utf8');
            f.events.length = 0;
            const port = failingRollbackBootout(f.port, 'Boot-out failed: 3: No such process');

            expect(() => installCleanupLanes(port)).toThrow(/^Bootstrap failed: 5: Input\/output error$/);

            expect(readFileSync(previous.plist, 'utf8')).toBe(previousBytes);
            expect(f.events.at(-1)).toEqual(['bootstrap', 'gui/501', previous.plist]);
        } finally {
            f.dispose();
        }
    });

    it('reports a rollback bootout failure instead of re-bootstrapping over the loaded job', () => {
        const f = fixture();
        try {
            const previous = installCleanupLanes(f.port);
            const previousBytes = readFileSync(previous.plist, 'utf8');
            f.events.length = 0;
            const port = failingRollbackBootout(f.port, 'Boot-out failed: 5: Input/output error');

            expect(() => installCleanupLanes(port)).toThrow(
                /^Bootstrap failed: 5: Input\/output error The previous cleanup job could not be restored: Boot-out failed: 5: Input\/output error$/
            );
            expect(f.events.some((args) => args[0] === 'bootstrap')).toBe(false);
            const installed = readFileSync(previous.plist, 'utf8');
            expect(installed).not.toBe(previousBytes);
            const runtimes = dirname(previous.runtime);
            const named = readdirSync(runtimes).filter((entry) => installed.includes(join(runtimes, entry)));
            expect(named).toHaveLength(1);
            expect(named).not.toContain(basename(previous.runtime));
        } finally {
            f.dispose();
        }
    });

    it('prunes earlier runtimes only after the new launch is verified, skipping symlinked entries', () => {
        const f = fixture();
        const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-cleanup-runtime-alias-')));
        try {
            const first = installCleanupLanes(f.port);
            const runtimes = dirname(first.runtime);
            writeFileSync(join(foreign, 'keep'), 'foreign bytes\n');
            symlinkSync(foreign, join(runtimes, 'aliased-runtime'), 'dir');

            const second = installCleanupLanes(f.port);

            expect(readdirSync(runtimes).sort()).toEqual([basename(second.runtime), 'aliased-runtime'].sort());
            expect(existsSync(first.runtime)).toBe(false);
            expect(readFileSync(join(foreign, 'keep'), 'utf8')).toBe('foreign bytes\n');
        } finally {
            f.dispose();
            rmSync(foreign, { recursive: true });
        }
    });

    it('keeps observing a counted run that has not settled and rolls back when it then exits 78', () => {
        const f = fixture();
        try {
            f.launch.prints = [
                printed({ runs: '1', exit: '(never exited)' }),
                printed({ state: 'waiting', runs: '1', exit: '(never exited)' }),
                printed({ runs: '1', exit: '78: EX_CONFIG' }),
            ];
            expect(() => installCleanupLanes(f.port)).toThrow(/could not initialize.*Full Disk Access/);
            expect(f.waits).toHaveLength(2);
            expect(f.events.at(-1)).toEqual(['bootout', `gui/501/${CLEANUP_LABEL}`]);
            expect(existsSync(join(f.home, 'Library/LaunchAgents', `${CLEANUP_LABEL}.plist`))).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it.each([
        ['launchd never counts a run', printed({ state: 'waiting', runs: '0', exit: '(never exited)' })],
        ['a counted run never settles', printed({ state: 'waiting', runs: '1', exit: '(never exited)' })],
    ])('rolls back when %s within the bounded wait', (_name, print) => {
        const f = fixture();
        try {
            f.launch.prints = [print];
            expect(() => installCleanupLanes(f.port)).toThrow(
                /did not start or finish initializing the cleanup job.*within 10 seconds.*Full Disk Access/
            );
            expect(f.waits.length).toBeGreaterThan(0);
            expect(f.waits.reduce((total, milliseconds) => total + milliseconds, 0)).toBe(CLEANUP_LAUNCH_WAIT_MS);
            expect(f.events.at(-1)).toEqual(['bootout', `gui/501/${CLEANUP_LABEL}`]);
            expect(existsSync(join(f.home, 'Library/LaunchAgents', `${CLEANUP_LABEL}.plist`))).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('waits for the first launch and accepts a job that exited for an ordinary reason', () => {
        const f = fixture();
        try {
            f.launch.prints = [
                printed({ runs: '0', exit: '(never exited)' }),
                printed({ runs: '0', exit: '(never exited)' }),
                printed({ runs: '1', exit: '1' }),
            ];
            const installed = installCleanupLanes(f.port);
            expect(f.waits).toHaveLength(2);
            expect(f.events.some((args) => args[0] === 'bootout')).toBe(false);
            expect(existsSync(installed.plist)).toBe(true);
        } finally {
            f.dispose();
        }
    });

    it('accepts a job that is executing with a pid without waiting', () => {
        const f = fixture();
        try {
            f.launch.prints = [printed({ state: 'running', pid: '123', runs: '1', exit: '(never exited)' })];
            const installed = installCleanupLanes(f.port);
            expect(existsSync(installed.plist)).toBe(true);
            expect(f.events.at(-1)?.[0]).toBe('print');
            expect(f.events.some((args) => args[0] === 'bootout')).toBe(false);
            expect(f.waits).toHaveLength(0);
        } finally {
            f.dispose();
        }
    });

    it('states its platform limitation and does not hide launchctl inspection failures', () => {
        const f = fixture();
        try {
            expect(() => installCleanupLanes({ ...f.port, platform: 'linux' })).toThrow('requires macOS');
            expect(() =>
                installCleanupLanes({
                    ...f.port,
                    capture: (command, args) => {
                        if (command === '/bin/launchctl') {
                            throw new Error('permission denied');
                        }
                        return f.port.capture(command, args);
                    },
                })
            ).toThrow('permission denied');
        } finally {
            f.dispose();
        }
    });

    /**
     * The installer builds the scheduled runtime from the worker's local import closure and refuses
     * any source naming a module other than a Node builtin or a verified closure member. The launcher
     * takes a `yaml` dependency, so the worker must never reach it.
     */
    it('keeps the real worker closure installable: Node builtins and verified relative sources only', () => {
        const repositoryRoot = join(import.meta.dirname, '..', '..');
        const readSource = (path: string) => readFileSync(join(repositoryRoot, path), 'utf8');
        const closure = [...trustedLocalImportClosure('scripts/cleanupLanes.ts', readSource)];
        const verified = new Set(closure);

        expect(closure).toContain('scripts/removeLane.ts');
        expect(closure).toContain('scripts/lane-removal/ownership.ts');
        expect(closure).not.toContain('scripts/trustedGithubWriteBootstrap.ts');
        const foreign = closure.flatMap((path) =>
            snapshotImportSpecifiers(readSource(path))
                .filter((specifier) => {
                    if (specifier.startsWith('node:')) {
                        return false;
                    }
                    if (!specifier.startsWith('.')) {
                        return true;
                    }
                    return !verified.has(posix.normalize(posix.join(posix.dirname(path), specifier)));
                })
                .map((specifier) => `${path}: ${specifier}`)
        );
        expect(foreign).toEqual([]);
    });

    it('accepts a verified relative worker source and refuses a source naming an unlisted sibling', () => {
        const f = fixture();
        try {
            const installed = installCleanupLanes(f.port);
            expect(existsSync(installed.plist)).toBe(true);
            const runtimes = join(f.root, '.agents/lane-cleanup/runtimes');
            const before = readdirSync(runtimes).sort();
            const eventsBefore = f.events.length;
            let workerReads = 0;
            const port: CleanupInstallationPort = {
                ...f.port,
                capture: (command, args) => {
                    const output = f.port.capture(command, args);
                    if (
                        command === f.port.git &&
                        args[0] === 'show' &&
                        args[1]?.endsWith(':scripts/trusted-github/workerHelper.ts')
                    ) {
                        workerReads += 1;
                        if (workerReads > 1) {
                            // The closure is walked from the first read; the guard re-reads each
                            // verified source before installing it and must independently refuse
                            // a source whose relative import leaves that verified set.
                            return `${output}\nimport './unlistedSibling.ts';\n`;
                        }
                    }
                    return output;
                },
            };

            expect(() => installCleanupLanes(port)).toThrow(
                'cleanup runtime may use only verified relative sources and Node builtins'
            );
            expect(workerReads).toBeGreaterThanOrEqual(2);
            expect(f.events).toHaveLength(eventsBefore);
            expect(readdirSync(runtimes).sort()).toEqual(before);
        } finally {
            f.dispose();
        }
    });

    it('refuses a worker closure source importing a bare package specifier', () => {
        const f = fixture();
        try {
            replaceApprovedSource(
                f,
                'scripts/cleanupLanes.ts',
                "import { writeFileSync } from 'node:fs';\n" +
                    "import './trusted-github/workerHelper.ts';\n" +
                    "import 'yaml';\n" +
                    "export async function runCleanup(root: string) { writeFileSync(root + '/observed', 'ran'); }\n"
            );

            expect(() => installCleanupLanes(f.port)).toThrow(
                'cleanup runtime may use only verified relative sources and Node builtins'
            );
            expect(f.events).toHaveLength(0);
            expect(existsSync(join(f.root, '.agents/lane-cleanup'))).toBe(false);
        } finally {
            f.dispose();
        }
    });
});
