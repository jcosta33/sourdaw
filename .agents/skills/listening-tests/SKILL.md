---
name: listening-tests
description: >-
    Judge what Sourdaw renders and plays by capturing audio, measuring it and reading spectrogram
    images against declared acoustic expectations. ALWAYS apply when you author or run a listening
    scenario, run `pnpm listen` or `pnpm listen:run`, judge playback, loop seams, export or mixdown
    output by its audio, or report an audible defect — even if the prompt only says "check how it
    sounds". Skip DSP unit tests (test-design), offline render code (native-audio-engine,
    web-audio-engine), UI-only inspection (playwright-ui-bridge) and anything that needs taste.
---

## Purpose

Agents cannot hear. They capture what the product renders (offline mixdown export) and plays (live loopback through BlackHole 2ch), turn the audio into measurements and spectrogram PNGs, look at the PNGs with the Read tool and judge against acoustic expectations declared in a scenario. The checks are properties and nulls against fresh renders. No golden audio is committed, and no audio at all is committed: captures live in the artifact workspace.

Two commands: `pnpm listen` analyzes one WAV. `pnpm listen:run` drives the app, captures and then analyzes every capture through the same code path as `pnpm listen`.

## Host prerequisites

- macOS with BlackHole 2ch and `SwitchAudioSource` installed.
- The lane's unpackaged app built. The runner never builds and refuses, naming the missing output, when the renderer bundle, Electron main, preload or native addon is absent. Build in the lane with these guarded commands, in order:

```bash
pnpm guard --profile focused --show-output -- pnpm exec install-electron
pnpm guard --profile focused --show-output -- pnpm exec vite build --sourcemap false
pnpm guard --profile focused --show-output -- pnpm exec tsc -p electron/tsconfig.build.json
pnpm guard --profile focused --show-output -- node scripts/buildElectronPreload.ts
pnpm guard --profile focused --show-output -- node scripts/buildNativeAddon.ts
```

These are the `desktop:build` steps minus packaging. `BUILD_COMMANDS` in `scripts/listening/runner/buildInputs.ts` is the source if they drift.

## Capture

```bash
pnpm listen:run <scenario.json...> --out <dir outside the checkout>
```

A run that ends with the output held on BlackHole leaves the host silent. Once no app process of that run is alive, run `pnpm listen:restore`; if it refuses, follow its message. It runs no scenario: it takes the live-capture lock (a live run refuses it), recovers the pending-restore record as described under Serialization, and, only when it recovered a record, reports the default input without ever switching it. Exit 0 when it restored, found the output already moved, or found no record with the output on a real device; exit 2 when the lock is refused (nothing is switched), and on a recovery refusal (read in its message whether the output is held and mute it if not, then kill any survivors and rerun; reset it by hand only once no app process of the old run is alive, for example when the restore itself failed because the recorded device no longer exists), and also when there is no record while the output reads BlackHole or cannot be read.

`--out` must be outside the git checkout; use the artifact workspace `/Volumes/Development/.agents/artifacts/sourdaw/listening/`. Scenarios run one after another. Each run writes `<out>/<scenario id>/<UTC timestamp>/` holding:

- `run.json`: the record. It has the lane HEAD, build input mtimes, every step with timing, device snapshots before, during and after, registry verification, engine observation per capture, the Play press time and each analysis. From the first step on it is rewritten at every step's start and end, and a step still running has `finishedAt: null`; it is written again once the output has settled. So a run killed after its first step started still shows where it stopped, and a SIGKILL before that step leaves only `progress.log`.
- `progress.log`: one line per step start and end, plus an export heartbeat every 30 s (elapsed time, the dialog's progress bar value and its status line). The same lines go to the console, but the resource guard holds a command's output until it exits, so read this file to follow a guarded run.
- `captures/<id>.wav`: export captures (stereo, float or 24-bit) and loopback captures (mono).
- `analysis/<id>/`: `report.json`, `report.md`, `spectrogram.png` and, for a null, `difference-spectrogram.png`.
- `summary.md`: the verdict per expectation. Start here, then Read the PNGs.

Exit codes: 0 every applicable expectation passed, 1 an expectation failed or none was applicable, 2 a harness or setup failure (also a changed real app-data location, a failed output restore or a broken analysis).

### Guard profile and export time

Run each live scenario under the broad profile, one scenario per guarded command:

```bash
pnpm guard --profile broad --max-rss-mib 6144 --show-output -- node --import tsx scripts/listenRun.ts <scenario.json> --out <dir>
```

Keep pnpm out of the guarded command: through pnpm, a guard stop can leave the output on BlackHole, and `pnpm listen:restore` recovers it.

Use `--max-rss-mib 8192` instead for a scenario with a live capture of Glass Canopy (`glass-canopy-loop-seam`, `glass-canopy-transport-long`); every other scenario keeps 6144. The live-capture lock serializes live runs, so only one such budget is reserved at a time.

The focused profile stops a command at 10 minutes, and one export can take that long. Broad allows 30 minutes. The runner has no total export-time cap: it ends an export as stalled only after 3 minutes with no change in the dialog text (`EXPORT_NO_PROGRESS_MS` in `scripts/listening/runner/exportDriver.ts`), matching the product's no-progress abort. The broad guard's 30-minute profile is therefore what bounds a whole run, so size a scenario's exports from their end beat, as below, to finish inside it; the runner will not fail a slow-but-progressing export before the guard does. A guard kill skips the runner's analysis and summary. With the command above, its SIGTERM starts the bounded emergency path (see Isolation and safety invariants), which restores the default output or holds it on BlackHole. A SIGKILL that cuts that path off leaves the output held on BlackHole with the pending-restore record, and the next `pnpm listen:run` or `pnpm listen:restore` recovers it or refuses as Serialization describes. Never let the guard be the stop: size the RSS budget above the measured peak, and read the default output after any guard failure. Measured guard peaks on the wave-1 demos: 2.7 to 4.9 GiB for runs that only export, 3.5 to 5.0 GiB for Concrete Pulse runs with a live capture, and 5.9 GiB (loop seam) to over 6 GiB (90 s from bar 1) for Glass Canopy live captures; the guard killed the latter at 6148 MiB against a 6144 MiB budget.

An export renders from timeline zero and crops the history before the requested range afterwards, so stateful devices hear the same prior events as a full playthrough. Its cost therefore follows the range's end beat, not its length: a 4-bar and an 8-bar loop that both end on beat 304 of Concrete Pulse took 414 s and 393 to 425 s. In single runs on one machine, measured against all the audio rendered (history, range and tail), Concrete Pulse exported at about 2.7 times real time and Glass Canopy at about 1.5 times; a whole-song Concrete Pulse export was still rendering after 600 s. Size each export from its end beat so that a scenario's exports, plus about a minute of launch and quit, finish well inside 30 minutes, and measure a new fixture with one short export first. The render-twice scenarios export eight-bar loops for this reason.

A loop export also renders the auto-detected tail after the loop end: 12.26 s on Concrete Pulse and 16.53 s on Glass Canopy, the same for every loop length. The tail holds only the release and effect decay of what started inside the loop, except that a frozen track's print still plays on into it (#8676).

## Analysis

```bash
pnpm listen <wav> --out <dir> [--reference <wav> --reference-capture <id>] [--scenario <file> --capture <id>] [--title <text>]
```

`--scenario` and `--capture` come together and evaluate that capture's expectations. `--reference` adds a null and a difference image. Exit codes: 0 success, 1 failed expectations, 2 usage or input error. Output goes under `--out`, outside the checkout. Use it to re-judge an existing capture without relaunching the app.

What the report measures:

- Loudness: integrated, momentary and short-term LUFS, true peak (dBTP) and sample peak (dBFS).
- `clipping`: runs of full-scale samples. `dcOffsetDbfs`: constant offset.
- `clicks`: impulses and steps found on the second difference. Sharp musical transients also trigger it.
- `discontinuities`: value jumps in the waveform itself, as at a bad seam, a dropped-sample splice or a polarity flip. Each sample is predicted by a quadratic extrapolation of the three before it. A jump is a prediction error above an absolute floor (about -34 dBFS) that also stands 12 times above the local error RMS, measured around the sample without its own neighbourhood. It works inside sounding material and in near-silence. Each event gives the time of the first sample, the `step` (the error there), its level and its ratio over the context. Hard musical attacks that a parabola cannot follow, such as a drum hit or a note starting from silence, are reported too, so a scenario must confine the check to a seam or a quiet region.
- `nonFinite`: runs of NaN or infinite samples with their start time and length. Every other metric reads those samples as a held previous value, so the faulty run neither passes as silence nor hides clicks after it. Any non-finite sample fails the capture with the built-in result `no-non-finite-samples` (exit 1 in the CLI and the runner), with or without a scenario.
- `silenceGaps`: digital silence inside the program that is long enough to hear as a dropout, plus lead-in and tail silence.
- `stereo`: correlation overall and per window. Absent for mono captures.
- `noiseFloorDbfs`, `tailSeconds` (how long the sound decays), `onsets` (detected attack times for grid checks).
- `comparison`: residual in dB after aligning the capture to its reference, plain and gain-matched, with the worst window.

## Scenario format

JSON with `"schema": "sourdaw.listening-scenario/v1"`, `id`, `description`, `fixture`, `steps` and `expectations`. The types in `scripts/listening/scenarioTypes.ts` are the contract. `scripts/listening/scenarios/` holds working examples; copy one rather than writing from memory.

- `fixture`: `{ "kind": "template", "template": "<demo template id>" }` opens a built-in demo in the isolated app.
- `engine`: declared sample rate and buffer size. The runner refuses a scenario that sets it; leave it out.
- `steps`, in order: `setLoop {startBar,endBar}`, `loopOff`, `seek {bar}`, `play`, `stop`, `wait {seconds}`, and `capture {id, capture}`. A capture is `{kind:"export", range:"song"|"loop"}` (mixdown WAV through the real export dialog) or `{kind:"loopback", seconds, fromBar?}` (live, through BlackHole, starting slightly before Play).
- `expectations`, each `{id, capture, kind, ...}`:
    - `threshold`: a report metric with `min` and/or `max` (for example `integratedLufs`, `truePeakDbtp`, `tailSeconds`, `onsets.count`, `durationSeconds`).
    - `absent`: no `clicks`, `discontinuities`, `silenceGaps`, `clipping` or `nonFinite`, in the whole capture, in `withinSeconds`, or in `aroundSeam {periodBeats,bpm,index,halfWidthSeconds}`. The seam sits `index * periodBeats * 60 / bpm` seconds after the Play press recorded in `run.json`. A scoped check fails on any event that overlaps the window, including a gap or clipping run that starts before it.
    - `report`: lists the `clicks` or `discontinuities` in an `aroundSeam` window and never passes or fails (status `informational`, `INFO`, under its own heading in `report.md` and `summary.md`). Each hit gives its time, its ratio in dB, its offset from the predicted seam and, with `reference` naming an export that starts at the loop start, the export hits within the half width of the same offset. The seam is predicted from the Play press and ignores output latency and seek error, so the offset and the export position are approximate. A run whose only expectations are informational exits 1. On a `demo-*` fixture the parser refuses `absent` discontinuities, scoped or not: use `report` there.
    - Silence gaps count only between the first and last sounding sample, so an all-silent capture or playback that stops early shows no gap. Every live capture therefore also bounds `integratedLufs`, `silenceGaps.leadingSilenceSeconds` and `silenceGaps.trailingSilenceSeconds`.
    - `null`: this capture against another capture (`reference`) with `maxResidualDb`, optional `gainMatched` and `alignMaxMs`. A plain null measures only the aligned overlap, so a truncated, padded or shifted render can still read as a perfect null. The comparison always reports `lengthDifferenceSamples` and the lag. Set `strict: true` for an exact repeat such as render-twice: the captures must align at lag 0 (otherwise the expectation fails and names the lag) and samples outside the overlap count as residual energy against silence. `strict` cannot be combined with `gainMatched`. A NaN residual always fails.
    - `periodic`: successive periods of one capture null against each other within `maxResidualDb`, optionally after `skipSeconds`.

Bar convention: bars are 1-based, `endBar` is exclusive, and bar-to-beat mapping assumes a constant tempo in 4/4. A fixture with tempo or meter changes cannot use bar steps.

Extension rule: additive kinds (new steps, captures, fixtures, metrics, per-capture settings) keep v1. A change that alters or removes the meaning of an existing field bumps the schema string.

## Isolation and safety invariants

The runner has to leave the owner's machine and projects untouched.

- The app runs with `SOURDAW_DESKTOP_RUNTIME_SCOPE_ROOT` pointing at a fresh scope under the run directory on the SSD. Before and after, the runner lists the real locations by role: app data, caches and logs, and the default projects folder (`Documents/Sourdaw Projects`). The listing is recursive, stat-only, read-only and fails closed. It never follows a symlink inside a location. A location whose root is itself a symlink (for example a projects folder on another drive) is resolved once and its target walked, and the root's own stat and target are compared, so a replaced or retargeted location is a difference. It opens no real file but `plugin-registry.json` (hashed), writes nothing and stops with exit 2 past 20000 entries instead of passing partially. `run.json` keeps only entry counts and a listing hash per location, plus at most 20 changed paths on a difference. Any difference fails the run with exit 2. An earlier live check overwrote a real project; this is why.
- The only test seam is a main-process stub of the native save dialog that routes the export to the run directory. There is no product hook, flag or test-only code path in the app.
- The default output is switched to BlackHole for the whole session and verified before every Play. A watchdog polls it every 250 ms from before the app is launched until the app's tree is confirmed stopped, so a change is detected within 250 ms. Stop does not disarm it, because effect tails, previews and UI sounds can play after Stop; a step that needs quiet waits with the watch armed. The run's lifecycle (`runLive`) is the only place that disarms it, once, after the confirmed tree stop and before the output is restored. When the tree is not confirmed gone, the watch stays armed, the output is held and the remaining scenarios are not run. On a trip it acts synchronously, in this order: SIGKILL the app's whole process tree (silence does not wait for the UI), wait until none of it is alive, restore the default output to the snapshot and read the input back, then record the observed device, the tree stop and the read-backs in `run.json` and `summary.md`. The run is a harness failure with exit 2 and a message naming the device. Between the change and the detection, audio can reach the new device for up to 250 ms plus the kill; the watchdog bounds that exposure, it does not prevent it.
- The tree is the Electron process group (Playwright launches it as a group leader, so renderers and the audio service share its group id, and orphans keep it) plus every descendant by parent id. A helper that leaves the group, as the native plugin-scan workers do (`process_group(0)`), is found only while its parent is alive; on a normal finish the app quits before the stop lists the tree, so such a helper can be missed. No scenario step starts a plugin scan. `stopAppTree` lists it with `ps`, SIGKILLs the group and each member, and polls for up to 3 s until no member is alive (a zombie counts as exited). The output goes back to a real device only after that confirmation: every stop path (trip, normal finish, a launch that failed or was interrupted, SIGHUP, SIGINT, SIGTERM and uncaught errors) uses the same stop and settle. The pid is learned while the launch is still pending: a 100 ms `pgrep` poll finds this process's direct child running the lane's `electron/out/main.js`. If any member cannot be confirmed gone, a launch started but its pid was never learned, or the process table cannot be read, the output is switched to BlackHole instead, the console says so loudly with the surviving pids, and the run exits 2: silence beats sound. Each restore is read back. A run whose app was not confirmed to have exited also exits 2.
- The emergency path (SIGHUP, SIGINT, SIGTERM, uncaught errors) is bounded and runs once: the resource guard SIGKILLs a stopped command's tree a fixed time after its SIGTERM (#8651), and a SIGKILL skips all cleanup. The tree stop gets a short timeout, each `SwitchAudioSource` call is capped, and `listenEmergencyBudget.spec.ts` keeps the sum under `GUARD_TERM_GRACE_MS`, which it checks against the guard's own source. A later signal is logged and ignored. Emergency lines go out by synchronous `writeSync`, because a pipe write before `process.exit` can be lost, and `run.json` is written before the exit. `listen:run` starts with `node --import tsx`, not the `tsx` CLI, because the CLI kills a child that is too busy to acknowledge a signal, which would cut this cleanup off.
- Before the output moves to BlackHole, the run writes the pending-restore record `.live-capture.restore.json` beside the lock: runner pid, scenario, run directory, the output to restore, the app marker (`electron/out/main.js`) and the app pid once learned. If that write fails the output does not move. The record is cleared only after a restore that read back ok, or when recovery finds the output already moved, and is kept while the output is held. `run.json` names its path. A SIGKILL that cuts off the emergency path therefore leaves the output held on BlackHole, silent, with the record as its report, and the next `pnpm listen:run` or `pnpm listen:restore` recovers it or refuses as Serialization describes.
- Nothing audible, ever. If playback might reach speakers, stop.
- Never answer an OS permission dialog (such as microphone access) for the user. The runner reports it; the owner answers and reruns.
- `--out` must resolve outside the checkout. Captures are never committed.

## Serialization

A live capture records all system output, so only one live run may exist host-wide. The runner enforces it with the lock file `/Volumes/Development/.agents/artifacts/sourdaw/listening/.live-capture.lock`, which names the holder pid, scenario and start time. While a run holds the default output on BlackHole the whole host is silent to its owner, calls and notifications included, and any other app's sound lands in the capture. Run live captures only when nobody needs the speakers, and treat unexplained content as contamination. While a run is live, do no other audible work on the host (no other player, no other lane's app with sound). A lock whose pid is gone is stale: the next run takes over and reports it. The takeover is atomic: exactly one run wins, and the others refuse without switching anything. A lock that is not valid is refused; inspect it and remove it by hand. Never delete a lock whose holder is alive.

A run that is taking over holds a claim file beside the lock, `.live-capture.lock.takeover-…`, which names its pid. A run killed during a takeover can leave that file. While the same stale lock is there, every run then refuses and names the file. When the pid in it is gone, remove the file by hand and run again. When that pid looks alive, check what it is first (`ps -p <pid> -o command`), and remove the file only if it is not a listening run. When the file cannot be read, check that no listening run is alive before removing it.

The pending-restore record is owner-checked as a backstop. Settling clears only the run's own record. Recovery re-reads the dead run's record right before it restores or clears it. If that record is gone or is another run's, recovery refuses, holds the output on BlackHole and leaves the record alone.

A run takes the lock, then recovers a record a killed run left (before it snapshots the devices, so BlackHole is never taken as the restore target), then snapshots. It restores the recorded output only when the old runner is dead, no process of the old app tree is alive (the recorded pid and its group, and any command line holding the app marker), and the output still reads BlackHole. It refuses, with the record untouched, when the old runner or any of its processes is alive, when the process list (or one that lacks this running process) or the marker search fails, when the record is unreadable (it does not parse as a valid record), or when the restore does not read back. A record the filesystem refuses to read is instead reported as an error, with nothing switched. When the refusal is because the runner or an app process may be alive, or the record is unreadable, and the output reads a real device or cannot be read, the refusal first attempts to move it onto BlackHole, silent, and reports both the read and the switch; the already-moved path never switches. `pnpm listen:restore` never switches the output when the lock is refused: a live run may hold the host and be mid-restore. The command reports the lock error and exits 2. When the record is readable it also reports its `restoreTo` and the next step. If another run holds the lock, is taking it over or has just done so, rerun once no listening run holds the lock. Otherwise follow the lock error, then rerun. A record that is absent, invalid or unreadable is only reported as such. A hold counts only when it reads back BlackHole: a hold that throws or reads back a real device is reported as FAILED (the output may be audible, mute it), the record stays, and the run still exits 2 and stops the batch. A recovery or preparation refusal is a `RecoveryRefusal`: the run records `outputHeld` from the hold (an output already on BlackHole counts), and `pnpm listen:run` starts no further scenario after one held. The batch headline tells three stop cases apart; `summary.md` and the failure text also report a restore that failed to read back. Held: the output reads BlackHole. Not confirmed held (a failed hold, or a refusal that attempted none): the output may be audible, so mute it. After either, once no app process of that run is alive, run `pnpm listen:restore`; if it refuses, follow its message. Already on BlackHole with no record: set the real output by hand once no app process of an earlier run is alive, and run again, because `pnpm listen:restore` has nothing to restore. All three stop the batch. When the watchdog held the output and the end-of-run settle then confirmed the app gone and restored it, the failure text reports that restore and its read-back, not the watchdog's held message. Recovery reads the same record path the run writes. A tree stop is likewise never confirmed from a process list that lacks this process. A restore that fails to read back after a confirmed stop keeps the record: run `pnpm listen:restore`. An output someone already moved clears the record without a switch. `run.json` and `summary.md` report the outcome. A run whose default output still reads BlackHole after recovery, with no record to restore from, refuses before it switches anything; set the real output by hand once no app process of an earlier run is alive, and run again. The record keeps the input found at the start; recovery reports it beside the current one, notes a mismatch and never switches it, because the runner never did. Recovery with no learned app pid relies on the `main.js` marker alone. A signal that arrives while the runner is blocked in a synchronous stop or switch starts the emergency path late, so the guard's SIGKILL can cut it off. When the SIGKILL lands after the switch to BlackHole and before the output has settled, the output stays held, the record stays and `run.json` keeps its last step-boundary write (before the first step there is only `progress.log`). A restore that has switched back but not yet cleared the record leaves the output restored and the record in place, and `run.json` stays at that step boundary until the settled output is written to it. When the SIGKILL lands after that write, `run.json` shows the restore or hold as it happened, without the final outcome, and the record has been cleared after a restore that read back ok and kept otherwise. A refusal naming a pid may name an unrelated process that reused it: check it with `ps -p <pid> -o command` before killing anything. `pnpm listen:restore` runs this same recovery on demand. On a refusal, read in its message whether the output is held and mute it if not, then kill the survivors and run it again. Reset the output by hand and delete the record only once no app process of the old run is alive.

## Expectation rules that prevent false positives

- Cross-engine nulls: a live-vs-export null is meaningful only when both run the native engine. The runner samples the status-bar engine title during each live capture and records it per capture in `run.json`. A null whose live capture was not native is reported as not-applicable, neither pass nor fail. The reason is the product contract: `crates/sourdaw-native/CLAUDE.md` keeps Web Audio the live path until the D3.c cutover, and a strip plays natively only when its whole chain (devices, output path and sends) has native bodies (`stripCarriers.ts`). Live-vs-export parity is therefore testable only on such strips. Read the engine title in `run.json` rather than assuming one. If every expectation is not applicable the run exits 1, since nothing was proved.
- Seams and free-running content: consecutive loop passes, and live takes of content with free-running LFOs, tremolo, delay or reverb tails across the seam, or grain and random devices, are not expected to null. Test seams with `absent` for `silenceGaps` using `aroundSeam`, and `report` their discontinuities. Use `periodic` or deep nulls (for example below -80 dB) only on deterministic, stateless fixtures.
- Export determinism: render the same range twice and null the second against the first with `strict: true`. The pilot measured about -112 dB, so a deep bound is appropriate here. Offline export has no timing noise.
- Click counts: the click detector also flags sharp musical transients. Prefer `discontinuities` over whole-song click counts. The discontinuity detector fires on musical attacks too, and it has no measured margin on dense material. It flags a prediction-error ratio of at least 21.6 dB (`DISCONTINUITY_DETECTION.ratio` in `scripts/listening/clickMetrics.ts`, 12 times the local error RMS). On the Amber Crumb pilots a real 37-sample splice cleared that threshold by 0.9 dB, export content (hats, grain textures) by 0.8 dB, and loaded live runs added several near-threshold hits at changing positions from run to run. A pass or fail from it on such material is close to a coin flip wherever the window sits, so demo scenarios only `report` seam discontinuities. Seam pass/fail waits for a deterministic dry fixture, where the detector's margin must be measured first. Cross-check every reported hit against the export at the same musical position before calling it a defect. If the export has it there, it is part of the content. A live-only hit is a lead to investigate, not a verdict.
- Mono loopback: live captures are mono because the receive worklet averages channels. Stereo metrics are unavailable live, and nulls downmix the reference to its channel mean before comparing.
- Truncated event lists: a seam-scoped `absent` fails if the report's event list was capped and showed nothing in range, because absence is then unproven. Narrow the scenario or fix the cause instead of widening the window.

## Defect or owner audition

Report as a defect, with evidence, only what a measurement shows: dropouts or silence gaps during playback, discontinuities at seams or edits on a fixture whose detector margin is measured, clipping or true-peak overs that the source does not have, export nondeterminism, a failing null between same-engine renders, a missing tail, DC offset, onsets off the grid.

A defect report names the scenario id, capture id, timestamp, the analyzer message, the spectrogram path and the `run.json` path. Say what you measured and what you did not. Product defects are reported, never fixed inside a listening-test PR; file or update an issue per the root rules.

Anything without a measurable property needs the owner's ears: tone, balance, musical taste, subjective quality, sound-design intent. Flag it as "owner audition" with the capture path. Do not call it a defect and do not pass it silently.

Judging the spectrogram is part of the job: Read `spectrogram.png` (and the difference image for nulls) and say what you see, for example a vertical line at a seam, a hole in the band, or a smeared tail. Treat the image as corroboration of the numbers, not a replacement.

## Limits

- The runner drives the unpackaged lane build through Playwright's Electron API, not the packaged app. That leaves unverified the packaged app's fused runtime, packaged asset paths, code signing and entitlements, microphone permission as a packaged app, and the packaged native addon.
- Live capture timing is relative: capture starts slightly before Play, and `playPressedAtSeconds` is an upper bound.
- Live runs cannot be collected by CI. PR CI runs only the small specs for the analyzer and runner helpers.
- Under Vitest the runner's host-touching defaults refuse (`scripts/listening/runner/hostInterlock.ts`): the default audio device switch, the live-capture lock, the pending-restore record, the real-location walk, launching the app, and signals to any process the test did not start. A spec that forgets to inject a double fails loudly instead of touching the host.
- Thresholds in committed scenarios are pilot bounds, not acceptance truth. Tighten them from measurements, and say so in the scenario description.
