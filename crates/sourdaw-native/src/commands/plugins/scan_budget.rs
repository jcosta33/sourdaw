use crate::host::plugin_registry_store::FileFingerprint;
use crate::host::plugin_scan_worker;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::ScannedPlugin;
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;
use std::time::Instant;

/// The most plugin files a single scan will index.
///
/// `pub(crate)` because the plugin registry store derives its own row cap from
/// it: a document carrying more rows than a scan can produce was not written by
/// one. The two bounds have to move together, or the cap quietly stops meaning
/// what it says.
pub(crate) const MAX_SCAN_CANDIDATES: usize = 4096;
/// How many candidate files a single chunk inspects before yielding progress
/// and returning `next_offset` to the caller.
pub(crate) const SCAN_CHUNK_CANDIDATES: usize = 64;
/// How many distinct scan roots one scan opens. Each is held open from
/// authorization until the walk reaches it, beside the two the walk holds per
/// folder level, so this bounds the descriptors a request can make the scan
/// hold at once.
pub(crate) const MAX_SCAN_ROOTS: usize = 32;
/// How many paths a single scan request may name. Comfortably covers the
/// platform default roots plus `MAX_PLUGIN_FOLDER_GRANTS` (64) with headroom,
/// while bounding per-request allocation and authorization probes.
pub(crate) const MAX_SCAN_REQUEST_PATHS: usize = 128;

/// The most bytes of one candidate's helper failure text a scan reports.
///
/// That text can be the helper's own `Err`, which is the plugin's bytes and
/// bounded only by the response limit (16 MiB). A few hundred bytes carry any
/// real diagnostic; the rest is cut on a character boundary and marked with
/// [`TRUNCATED_SCAN_ERROR_MARKER`].
pub(crate) const MAX_SCAN_ERROR_TEXT_BYTES: usize = 512;

pub(crate) const TRUNCATED_SCAN_ERROR_MARKER: &str = "… (truncated)";

/// The most candidate failures one scan reports by name. The rest are
/// counted in one closing entry, so a folder of broken bundles answers with a
/// short list rather than one row per candidate the walk reached.
pub(crate) const MAX_REPORTED_CANDIDATE_ERRORS: usize = 32;

/// The whole enumeration's clock.
///
/// Sized against the shell supervisor that owns the scan invocation (120 s):
/// this has to fit inside that bound with room for the response to be built and
/// returned, or the supervisor kills a walk that was about to answer and the
/// user sees a failure instead of a partial list.
///
/// It only has to cover the candidates a run actually inspects. An unchanged
/// file's rows are reused without spawning a helper, so a settled plugin folder
/// costs the walk almost nothing however large it is, and this budget is spent
/// on what is new or changed.
pub(crate) const MAX_SCAN_DURATION: Duration = Duration::from_secs(90);
pub(crate) static PLUGIN_SCAN_PERMIT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/// The two clocks a scan runs under.
///
/// `walk` bounds the whole enumeration; `candidate` is what a single
/// candidate's helper is handed, and it is never divided — see
/// [`covers_a_whole_candidate`]. Passed in rather than read from the constants
/// so a test can prove both rules in milliseconds.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ScanBudget {
    pub(crate) walk: Duration,
    pub(crate) candidate: Duration,
    pub(crate) chunk_candidates: usize,
}

/// The budget every production scan runs under.
pub(crate) const PRODUCTION_SCAN_BUDGET: ScanBudget = ScanBudget {
    walk: MAX_SCAN_DURATION,
    candidate: plugin_scan_worker::WORKER_TIMEOUT,
    chunk_candidates: SCAN_CHUNK_CANDIDATES,
};

/// Whether `deadline` still leaves room to hand a candidate its whole budget.
///
/// A helper started with the walk's leftover is killed for the walk's clock
/// rather than its own, and it reports that as a helper timeout — which
/// [`quarantine_if_process_failure`] cannot tell from a plugin that genuinely
/// hangs, so the walk would permanently blame a plugin for a budget it was
/// never given. A candidate is therefore started whole or not started.
pub(crate) fn covers_a_whole_candidate(deadline: Instant, budget: ScanBudget) -> bool {
    deadline.saturating_duration_since(Instant::now()) >= budget.candidate
}

/// Drop every candidate whose path an earlier one already claimed.
///
/// Order preserving, which a `sort` + `dedup` is not: two authorized roots can
/// nest, or resolve to the same folder, and the survivor has to be the copy the
/// higher-priority root offered.
pub(crate) fn retain_first_candidate_per_path(candidates: &mut Vec<scanner::ScanCandidate>) {
    let mut claimed_paths = HashSet::new();
    candidates.retain(|candidate| claimed_paths.insert(candidate.path.clone()));
}

/// Drop every plugin whose format-scoped identity an earlier one already
/// claimed.
///
/// One plugin installed in two roots is one plugin. The scan meets the roots in
/// priority order, so the first copy of an identity is the one the user
/// installed most deliberately, and the shadowed copies never reach the registry
/// or the browser. This is the VST3 specification's own rule for its folders —
/// first found for a class id wins — read against the identity field every
/// format now fills.
///
/// A plugin with no identity is never deduplicated: an absent id is not evidence
/// that two files are the same plugin.
pub(crate) fn retain_first_plugin_per_identity(plugins: &mut Vec<ScannedPlugin>) {
    let mut claimed_identities = HashSet::new();
    plugins.retain(|plugin| {
        plugin.descriptor_id.is_empty()
            || claimed_identities.insert((plugin.format.clone(), plugin.descriptor_id.clone()))
    });
}

/// Pair every scanned plugin with the registry keys it answers to.
///
/// Two keys per scanned plugin, on purpose. The primary key is `ScannedPlugin::id`,
/// a hash of the file path — which is exactly why it is fragile: move the plugin
/// or install a version under a new path and a saved project's recorded id
/// resolves nothing. The secondary key is the plugin's own descriptor id — the
/// CLAP descriptor id, or the VST3 class id — which carries no path and
/// therefore survives the move.
///
/// Additive by construction: every primary key is claimed first and a
/// descriptor id may only fill a vacancy, never displace one. Nothing that
/// resolves today stops resolving, and there is no migration to run. Making the
/// descriptor id primary would be the stronger fix, but it would change every
/// saved project's recorded id at once — deliberately not done here, and it
/// stays available once there is a migration story.
///
/// An empty descriptor id is never a key: a format with no identity of its own
/// would otherwise have every plugin collide on `""`.
///
/// The most registry keys [`key_scanned_plugins`] writes for one scanned
/// plugin: its path hash, and its own descriptor id.
///
/// `pub(crate)` because the plugin registry store multiplies its row cap by it.
/// The producer owns the number, so a key this function starts writing raises
/// that cap in the same edit rather than
/// silently overflowing a bound restated elsewhere — which would refuse, at
/// every launch, a document this build's own scan wrote.
pub(crate) const SCANNED_PLUGIN_KEY_CAPACITY: usize = 2;

/// The fingerprint a scan took of each file it read, keyed by the path its
/// plugins were scanned at (`ScannedPlugin::path`).
///
/// Taken while the file's helpers ran, never after the walk: see
/// [`ScanRow`]. A path missing from it is a file the scan could not vouch
/// for, and its rows carry no fingerprint.
pub(crate) type ScanFingerprints = HashMap<String, FileFingerprint>;

/// A candidate path as [`ScanFingerprints`] keys it: the spelling
/// `scanned_bundle_plugins` writes into `ScannedPlugin::path`.
pub(crate) fn scanned_path_key(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
