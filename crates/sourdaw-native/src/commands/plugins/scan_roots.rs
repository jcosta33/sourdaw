use super::scan_budget::{MAX_SCAN_REQUEST_PATHS, MAX_SCAN_ROOTS};
use super::scan_registry::CandidateErrors;
use crate::host::plugin_scan_policy::AuthorizedDirectory;
use crate::host::plugin_scan_policy::AuthorizedScanRoot;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_policy::ScanRootOpenError;
use daw_plugin_host::pinned_directory::PinRefusal;
use daw_plugin_host::pinned_directory::PinnedDirectory;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;

pub async fn get_default_plugin_paths() -> Result<Vec<String>, String> {
    Ok(PluginScanPolicy::platform_defaults().allowed_roots_as_strings())
}

/// The scan roots this policy allows, in the platform's own priority order,
/// paired with the reasons the rest were refused.
///
/// The path kept is the canonical one the policy authorized, not the caller's
/// spelling of it: the checks are made against the canonical path, so walking
/// anything else walks a directory the policy never looked at.
///
/// The ranking is the point of the sort. Which copy of a plugin installed in two
/// folders wins is decided by the order the roots are walked in, and that
/// decision belongs to the platform's priority order — per-user, then
/// machine-wide, then network — not to the order a caller happened to list them.
/// The sort is stable, so roots the platform does not list keep the caller's
/// order among themselves and come last.
///
/// A platform default root that is not a directory is skipped in silence,
/// because every scan requests all of them and a machine that has never
/// installed a format has none of that format's folders. Reporting those would
/// make the ordinary state of a machine look like a failed scan. A root under
/// one — a folder the user added — is still refused by name: the user typed it,
/// so its absence is theirs to see and fix.
///
/// Two requested roots that authorize to the same canonical folder — a Linux
/// distribution's `/usr/lib64 -> /usr/lib` symlink hands out exactly this —
/// keep only the first: pushing both would walk that folder's bundles twice
/// before `retain_first_candidate_per_path` runs, and a large-enough folder
/// walked twice exhausts `MAX_SCAN_CANDIDATES` on its own duplicate and drops
/// every root behind it.
pub(crate) fn prepare_authorized_scan_roots(
    policy: &PluginScanPolicy,
    requested: Vec<PathBuf>,
    reported_errors: &mut CandidateErrors,
) -> (Vec<(PathBuf, AuthorizedScanRoot)>, Vec<String>) {
    let mut ranked = Vec::new();
    let mut already_authorized = HashSet::new();
    let mut limit_errors = Vec::new();

    if requested.len() > MAX_SCAN_REQUEST_PATHS {
        limit_errors.push(format!(
            "Plugin scan request path limit exceeded: only the first {MAX_SCAN_REQUEST_PATHS} requested paths are considered"
        ));
    }

    for path in requested.into_iter().take(MAX_SCAN_REQUEST_PATHS) {
        let authorized = match policy.authorize_scan_root_with_identity(&path) {
            Ok(authorized) => authorized,
            Err(ScanRootOpenError::Policy(error)) => {
                reported_errors.push(|| error.to_string());
                continue;
            }
            Err(ScanRootOpenError::Pin(refusal)) => {
                reported_errors
                    .push(|| format!("Cannot open plugin scan path {}: {refusal}", path.display()));
                continue;
            }
        };
        if already_authorized.insert(authorized.canonical.clone()) {
            ranked.push((path, authorized));
        }
    }
    // Ranked before the limit applies, so the folders dropped are the
    // lowest-ranked ones, never the platform's own ahead of a user's.
    ranked.sort_by_key(|(_, root)| policy.root_rank(&root.canonical).unwrap_or(usize::MAX));
    (ranked, limit_errors)
}

pub(crate) fn open_authorized_scan_roots(
    policy: &PluginScanPolicy,
    ranked: Vec<(PathBuf, AuthorizedScanRoot)>,
    limit_errors: &mut Vec<String>,
    reported_errors: &mut CandidateErrors,
) -> Vec<PinnedDirectory> {
    let mut authorized = Vec::new();
    for (path, root) in ranked {
        if authorized.len() == MAX_SCAN_ROOTS {
            limit_errors.push(format!(
                "Plugin scan path limit exceeded: only the first {MAX_SCAN_ROOTS} folders are scanned"
            ));
            break;
        }
        // Re-open the directory and verify it carries the exact platform
        // identity recorded when the policy authorized it.
        let open_result = match root.directory {
            AuthorizedDirectory::Present(expected) => {
                PinnedDirectory::open_with_identity(&root.canonical, expected)
            }
            AuthorizedDirectory::Absent => match PinnedDirectory::open(&root.canonical) {
                Ok(_) => Err(PinRefusal::Moved),
                Err(error) => Err(error),
            },
        };
        let pinned = match open_result {
            Ok(pinned) => pinned,
            Err(PinRefusal::NotFound | PinRefusal::NotADirectory) => {
                if !policy.is_platform_default_root(&root.canonical) {
                    reported_errors.push(|| format!("Not a directory: {}", path.display()));
                }
                continue;
            }
            Err(refusal) => {
                reported_errors
                    .push(|| format!("Cannot open plugin scan path {}: {refusal}", path.display()));
                continue;
            }
        };
        authorized.push(pinned);
    }
    authorized
}

pub(crate) fn authorize_scan_roots(
    policy: &PluginScanPolicy,
    requested: Vec<PathBuf>,
    reported_errors: &mut CandidateErrors,
) -> (Vec<PinnedDirectory>, Vec<String>) {
    let (ranked, mut limit_errors) =
        prepare_authorized_scan_roots(policy, requested, reported_errors);
    let authorized = open_authorized_scan_roots(policy, ranked, &mut limit_errors, reported_errors);
    (authorized, limit_errors)
}

/// Whether the production scan policy would authorize `path` as a scan root.
///
/// The settings UI's add-a-folder action runs on this verdict, so it can only
/// offer what a scan can honor — the same authority `scan_plugins` enforces,
/// asked before the path is saved instead of being rejected on every scan
/// after. Every refusal reason (empty, relative, symlinked, outside the
/// platform roots and the granted folders) collapses to `false`: the caller
/// needs the verdict, and the user-facing wording is the renderer's, which
/// names the roots.
pub async fn is_scan_path_authorized(path: String) -> Result<bool, String> {
    Ok(PluginScanPolicy::production()
        .authorize_scan_root(Path::new(&path))
        .is_ok())
}
