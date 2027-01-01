//! The plugin scan policy: constructors, root ranking and path authorization.

use std::path::{Path, PathBuf};

use super::roots::{
    default_plugin_scan_roots, path_has_symlink_component, resolve_allowed_root, resolve_scan_path,
};
use super::types::{AuthorizedDirectory, AuthorizedScanRoot, ScanPathRefusal, ScanRootOpenError};
use crate::host::plugin_folder_grants::{self, ForbiddenRoots};
use daw_plugin_host::pinned_directory::{PinRefusal, PinnedDirectory};

#[derive(Debug, Clone)]
pub struct PluginScanPolicy {
    /// The platform's own plugin folders, in priority order.
    pub(super) allowed_roots: Vec<PathBuf>,
    /// Folders the user granted through a native folder pick, canonical and
    /// valid at the moment this policy was built, in grant order. Kept apart
    /// from `allowed_roots` because they answer to different rules: they rank
    /// after every platform folder and never take the own-root symlink arm.
    pub(super) granted_roots: Vec<PathBuf>,
}

impl PluginScanPolicy {
    /// The platform's plugin folders alone: what `get_default_plugin_paths`
    /// reports, with no user grant.
    pub fn platform_defaults() -> Self {
        Self {
            allowed_roots: default_plugin_scan_roots(),
            granted_roots: Vec::new(),
        }
    }

    /// The policy every scan, hydration and load enforces: the platform's
    /// plugin folders plus the user's granted folders that are valid now.
    ///
    /// The one production route that widens a policy past the defaults. The
    /// grant store is read fresh on every call, so a grant the main process
    /// just recorded or revoked is what the scan process enforces next.
    ///
    /// A refused runtime scope leaves only the platform defaults: no grant can
    /// be validated against storage the scope would have located.
    pub fn production() -> Self {
        let Ok(forbidden) = ForbiddenRoots::production() else {
            return Self::platform_defaults();
        };
        Self::over_grant_store(
            default_plugin_scan_roots(),
            plugin_folder_grants::production_store_location().as_deref(),
            &forbidden,
        )
    }

    /// `allowed_roots` plus the valid grants in the store at `store`, if any.
    /// Separate from [`Self::production`] so tests can point it at temporary
    /// folders and a temporary store.
    pub(crate) fn over_grant_store(
        allowed_roots: Vec<PathBuf>,
        store: Option<&Path>,
        forbidden: &ForbiddenRoots,
    ) -> Self {
        let granted_roots = store
            .map(|store| plugin_folder_grants::valid_grants_at(store, forbidden))
            .unwrap_or_default();
        Self {
            allowed_roots,
            granted_roots,
        }
    }

    /// A policy over an explicit root set, for tests only.
    ///
    /// Test-gated on purpose: the roots are the authority, so production code
    /// must obtain a policy only from the platform defaults and the native
    /// grant store, and have no way to widen one. Tests need it because the
    /// platform defaults are the developer's real plugin folders, which no test
    /// may write into.
    #[cfg(test)]
    pub(crate) fn with_allowed_roots(allowed_roots: Vec<PathBuf>) -> Self {
        Self {
            allowed_roots,
            granted_roots: Vec::new(),
        }
    }

    /// A policy over explicit platform and granted roots, for tests only. The
    /// grants are not validated: it is how a test builds a granted root the
    /// store would have refused.
    #[cfg(test)]
    pub(crate) fn with_granted_roots(
        allowed_roots: Vec<PathBuf>,
        granted_roots: Vec<PathBuf>,
    ) -> Self {
        Self {
            allowed_roots,
            granted_roots,
        }
    }

    pub fn allowed_roots_as_strings(&self) -> Vec<String> {
        self.allowed_roots
            .iter()
            .map(|path| path.display().to_string())
            .collect()
    }

    /// Where `path` sits in the platform's priority order, or `None` for a path
    /// under no allowed root.
    ///
    /// The order of the allowed roots is priority — per-user, then machine-wide,
    /// then network — and this is what carries that order to a caller that was
    /// handed its paths in some other one. The lowest index wins, so a path
    /// under two nested roots ranks with the more specific of them. Granted
    /// roots rank after every platform root, in grant order, so a copy of a
    /// plugin in a default folder always wins over one in a granted folder.
    pub fn root_rank(&self, path: &Path) -> Option<usize> {
        let platform_rank = self.allowed_roots.iter().position(|allowed_root| {
            let allowed_root = resolve_allowed_root(allowed_root);
            path == allowed_root || path.starts_with(&allowed_root)
        });
        platform_rank.or_else(|| {
            self.granted_roots
                .iter()
                .position(|granted_root| path.starts_with(granted_root))
                .map(|grant_rank| self.allowed_roots.len() + grant_rank)
        })
    }

    /// Whether `path` is one of the platform's own scan roots, rather than a
    /// folder somewhere under one.
    ///
    /// `root_rank` cannot answer this: it ranks a descendant with the root that
    /// contains it, so a caller that has to tell a folder the platform defines
    /// from one the user added under it needs the exact match.
    pub fn is_platform_default_root(&self, path: &Path) -> bool {
        self.allowed_roots
            .iter()
            .any(|allowed_root| resolve_allowed_root(allowed_root).as_path() == path)
    }

    /// Authorize a scan root, returning the resolved path that was authorized.
    ///
    /// The resolved path, not the caller's spelling: the checks below are made
    /// against the canonical path, so walking anything else would walk a
    /// directory this function never looked at.
    ///
    /// The whole rule in one place: a request with a symlink component is
    /// refused unless it is component-equal to one of this policy's own
    /// allowed roots — the platform's own layout, not a user-supplied escape
    /// attempt, for example a Linux distribution that symlinks `/usr/lib64`
    /// to `/usr/lib` — in which case it is authorized to its canonical path.
    /// An allowed root is otherwise matched by its resolved path, not its
    /// spelling, so a descendant reached by naming exactly what the scan
    /// walked — a symlinked allowed root's own canonical path — is
    /// authorized too; only a request that itself carries a symlink
    /// component and is not an own root is refused.
    pub fn authorize_scan_root(&self, requested_path: &Path) -> Result<PathBuf, ScanPathRefusal> {
        if requested_path.as_os_str().is_empty() {
            return Err(ScanPathRefusal::Empty);
        }

        if !requested_path.is_absolute() {
            return Err(ScanPathRefusal::Relative(requested_path.to_path_buf()));
        }

        // Every component that exists is inspected, whether or not the whole
        // path does: a missing tail below a link still resolves through it.
        match path_has_symlink_component(requested_path) {
            Ok(true) if self.is_own_allowed_root(requested_path) => {
                return resolve_scan_path(requested_path);
            }
            Ok(true) => return Err(ScanPathRefusal::Unauthorized(requested_path.to_path_buf())),
            Ok(false) => {}
            Err(error) => return Err(error),
        }

        let requested_path = resolve_scan_path(requested_path)?;

        let is_authorized = self.allowed_roots.iter().any(|allowed_root| {
            let allowed_root = resolve_allowed_root(allowed_root);
            requested_path == allowed_root || requested_path.starts_with(&allowed_root)
        });
        // Granted roots are stored canonical and re-validated to resolve to
        // exactly that path, so they match by that path alone. A request that
        // reached one through a symlink was refused above: the own-root arm
        // looks only at the platform's roots.
        let is_granted = self
            .granted_roots
            .iter()
            .any(|granted_root| requested_path.starts_with(granted_root));

        if is_authorized || is_granted {
            return Ok(requested_path);
        }

        Err(ScanPathRefusal::Unauthorized(requested_path))
    }

    /// Authorize a scan root and bind the decision to the directory on disk
    /// at authorization time without retaining an open handle.
    pub fn authorize_scan_root_with_identity(
        &self,
        requested_path: &Path,
    ) -> Result<AuthorizedScanRoot, ScanRootOpenError> {
        let canonical = self
            .authorize_scan_root(requested_path)
            .map_err(ScanRootOpenError::Policy)?;
        let directory = match PinnedDirectory::open(&canonical) {
            Ok(dir) => {
                let identity = dir
                    .identity()
                    .map_err(|error| ScanRootOpenError::Pin(PinRefusal::Io(error)))?;
                AuthorizedDirectory::Present(identity)
            }
            Err(PinRefusal::NotFound | PinRefusal::NotADirectory) => AuthorizedDirectory::Absent,
            Err(refusal) => return Err(ScanRootOpenError::Pin(refusal)),
        };
        Ok(AuthorizedScanRoot {
            canonical,
            directory,
        })
    }

    /// Whether `path` is one of this policy's own platform roots, compared
    /// component by component. Granted roots never qualify: a granted folder
    /// later replaced by a symlink must not be followed.
    ///
    /// The platform defines these paths itself, so a symlink component in one
    /// of them — a Linux distribution's `/usr/lib64` pointing at `/usr/lib`
    /// — is the platform's own layout choice, not a path a caller built to
    /// slip past the symlink check. `Path`'s `PartialEq` compares components,
    /// so it looks past a `.` segment, a repeated separator, or a trailing
    /// slash — but it performs no `..` resolution and no symlink resolution:
    /// `get_default_plugin_paths` hands out one component spelling per root,
    /// and only a request matching that spelling, `..` and symlinks aside,
    /// may take this arm. Lexical normalization pops a `..` component before
    /// any symlink in the path resolves, so `<allowed-root>/S/../VST3`
    /// through a symlink `S` that leaves the tree would normalize back to the
    /// allowed root's own spelling and wrongly match here, even though the
    /// path it names — once `S` actually resolves — sits outside every
    /// allowed root.
    fn is_own_allowed_root(&self, path: &Path) -> bool {
        self.allowed_roots
            .iter()
            .any(|allowed_root| allowed_root == path)
    }
}
