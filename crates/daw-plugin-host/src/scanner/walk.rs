use super::format::{detect_format, FormatScanSupport, PluginFormat};
use super::limits::MAX_WALK_DEPTH;
use crate::pinned_directory::{
    DirectoryIdentity, EntryIdentity, EntryKind, PinRefusal, PinnedDirectory,
};
use std::path::{Path, PathBuf};
use std::time::Instant;

// ── Directory scanning ──────────────────────────────────────────────────

/// One file the walk recognised, and the format it was recognised as.
///
/// The format travels with the path because the caller has to route the file to
/// that format's extractor. Ordered by path first so the caller's `sort`/`dedup`
/// keeps the order it always had — a path is recognised as exactly one format,
/// so the second field never decides a comparison.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ScanCandidate {
    pub path: PathBuf,
    pub format: PluginFormat,
    pub parent_identity: DirectoryIdentity,
    pub entry_kind: EntryKind,
    pub entry_identity: EntryIdentity,
}

impl ScanCandidate {
    /// Re-open this candidate's parent directory without following links,
    /// confirming it still has the authorized `parent_identity`, and verify
    /// that the candidate entry itself is still a non-link of the same kind
    /// and identity observed during the walk.
    ///
    /// Keeping the returned [`PinnedDirectory`] alive pins the parent
    /// directory handle across the subsequent read/helper step.
    pub fn bind(&self) -> Result<PinnedDirectory, PinRefusal> {
        let parent = self.path.parent().ok_or(PinRefusal::NotCanonical)?;
        let name = self.path.file_name().ok_or(PinRefusal::NotCanonical)?;
        let pinned_parent = PinnedDirectory::open_with_identity(parent, self.parent_identity)?;
        pinned_parent.verify_entry(name, self.entry_kind, self.entry_identity)?;
        Ok(pinned_parent)
    }
}

/// Scan walk error collector that caps stored error rows at production time so
/// formatting and allocation stop once `limit` is reached while omitted rows
/// remain counted accurately.
#[derive(Debug)]
pub struct BoundedScanErrors {
    limit: usize,
    reported: Vec<String>,
    omitted: usize,
}

impl BoundedScanErrors {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            reported: Vec::new(),
            omitted: 0,
        }
    }

    pub fn push(&mut self, row: impl FnOnce() -> String) {
        if self.reported.len() >= self.limit {
            self.omitted = self.omitted.saturating_add(1);
            return;
        }
        self.reported.push(row());
    }

    pub fn reported(&self) -> &[String] {
        &self.reported
    }

    pub fn omitted(&self) -> usize {
        self.omitted
    }

    pub fn is_empty(&self) -> bool {
        self.reported.is_empty() && self.omitted == 0
    }

    pub fn into_parts(self) -> (Vec<String>, usize) {
        (self.reported, self.omitted)
    }
}

/// The bounded walk over `dir`, which must be canonical: a root reached
/// through a link is refused, and on Windows a spelling other than the
/// canonical one is refused as moved.
#[cfg(test)]
pub(super) fn scan_directory(
    dir: &Path,
    candidates: &mut Vec<ScanCandidate>,
    errors: &mut Vec<String>,
    notices: &mut Vec<String>,
) {
    let root = match PinnedDirectory::open(dir) {
        Ok(root) => root,
        Err(refusal) => {
            errors.push(open_refusal_row(dir, &refusal));
            return;
        }
    };
    let mut bounded_errors = BoundedScanErrors::new(usize::MAX);
    let deadline = Instant::now() + std::time::Duration::from_secs(5);
    let _ = scan_directory_bounded(
        &root,
        candidates,
        &mut bounded_errors,
        notices,
        (usize::MAX, deadline),
    );
    errors.extend(bounded_errors.into_parts().0);
}

/// Walk one authorized root, collecting loadable candidates.
///
/// The walk lists each directory from the handle it holds and descends only
/// through children opened relative to it, never by name, so it reaches only
/// what was under the root when the root was opened. A link is reported and
/// skipped wherever it sits.
///
/// `errors` and `notices` are two channels because they mean two different
/// things to the user: something failed, versus something the scan wants them to
/// know. A recognised-but-unloadable format is the second — see
/// [`ScanResult::notices`] — and routing it through `errors` makes an entirely
/// healthy scan report as broken.
pub fn scan_directory_bounded(
    dir: &PinnedDirectory,
    candidates: &mut Vec<ScanCandidate>,
    errors: &mut BoundedScanErrors,
    notices: &mut Vec<String>,
    budget: (usize, Instant),
) -> bool {
    walk_folder(dir, 0, candidates, errors, notices, budget)
}

/// One folder of [`scan_directory_bounded`]'s walk, `depth` levels below its root.
fn walk_folder(
    dir: &PinnedDirectory,
    depth: usize,
    candidates: &mut Vec<ScanCandidate>,
    errors: &mut BoundedScanErrors,
    notices: &mut Vec<String>,
    budget: (usize, Instant),
) -> bool {
    if candidates.len() >= budget.0 || Instant::now() >= budget.1 {
        return false;
    }
    let parent_identity = match dir.identity() {
        Ok(identity) => identity,
        Err(e) => {
            errors.push(|| format!("Cannot inspect {}: {}", dir.path().display(), e));
            return true;
        }
    };
    let entries = match dir.entries() {
        Ok(entries) => entries,
        Err(e) => {
            errors.push(|| format!("Cannot read {}: {}", dir.path().display(), e));
            return true;
        }
    };

    for entry in entries {
        if candidates.len() >= budget.0 || Instant::now() >= budget.1 {
            return false;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                errors.push(|| format!("Cannot read {}: {}", dir.path().display(), e));
                break;
            }
        };
        let entry_path = dir.path().join(&entry.name);
        let kind = match &entry.kind {
            Ok(kind) => *kind,
            Err(e) => {
                errors.push(|| format!("Cannot inspect {}: {}", entry_path.display(), e));
                continue;
            }
        };
        if kind == EntryKind::Link {
            errors.push(|| open_refusal_row(&entry_path, &PinRefusal::Link));
            continue;
        }

        let is_dir = kind == EntryKind::Directory;

        if let Some(format) = detect_format(&entry_path, is_dir) {
            match format.scan_support() {
                // No extractor is registered for this format, so there is
                // nothing to ask the file. Say why, once per format and not once
                // per bundle: a user with two hundred VST3 plugins needs the
                // reason, not two hundred copies of it, and this list is shown to
                // them verbatim.
                FormatScanSupport::NoExtractor(refusal) => {
                    if !notices.iter().any(|notice| notice == refusal) {
                        notices.push(refusal.to_string());
                    }
                    continue;
                }
                FormatScanSupport::Extractor => match dir.inspect_entry(&entry.name) {
                    Err(refusal) => {
                        errors.push(|| open_refusal_row(&entry_path, &refusal));
                        continue;
                    }
                    Ok((EntryKind::Link, _)) => {
                        errors.push(|| open_refusal_row(&entry_path, &PinRefusal::Link));
                        continue;
                    }
                    Ok((actual_kind, _)) if actual_kind != kind => {
                        errors.push(|| open_refusal_row(&entry_path, &PinRefusal::Moved));
                        continue;
                    }
                    Ok((entry_kind, entry_identity)) => candidates.push(ScanCandidate {
                        path: entry_path,
                        format,
                        parent_identity,
                        entry_kind,
                        entry_identity,
                    }),
                },
            }
            continue;
        }
        if !is_dir {
            continue;
        }
        if depth == MAX_WALK_DEPTH {
            errors.push(|| {
                format!(
                    "Skipping plugin folder nested deeper than {MAX_WALK_DEPTH} levels: {}",
                    entry_path.display()
                )
            });
            continue;
        }
        let child = match dir.open_child(&entry) {
            Ok(child) => child,
            Err(refusal) => {
                errors.push(|| open_refusal_row(&entry_path, &refusal));
                continue;
            }
        };
        if !walk_folder(&child, depth + 1, candidates, errors, notices, budget) {
            return false;
        }
    }
    true
}

/// The walk's row for a directory it would not open. A folder the OS refuses
/// to open is one the walk cannot read, and says so as a listing failure does.
pub fn open_refusal_row(path: &Path, refusal: &PinRefusal) -> String {
    match refusal {
        PinRefusal::Link => format!("Skipping symlinked plugin path: {}", path.display()),
        PinRefusal::Io(error) => format!("Cannot read {}: {error}", path.display()),
        refusal => format!("Cannot open {}: {refusal}", path.display()),
    }
}
