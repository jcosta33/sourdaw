use super::export_manifest::{
    export_file_identity, export_manifest_mac, refuse_export_symlink, validate_export_temp,
    verified_export_temp, ExportManifest, ExportTempRecord, EXPORT_MANIFEST_VERSION,
    MAX_EXPORT_CHUNK_BYTES, MAX_EXPORT_MANIFEST_BYTES,
};
use super::io::{
    ensure_parent_directory, sync_parent_directory_best_effort, write_bytes_atomically,
};
use super::paths::{create_private_state_directory, resolve_writable_file_path};
use super::refusals::ExportFileError;
use std::io::Write;
use std::path::{Path, PathBuf};

#[cfg(any(feature = "napi-addon", test))]
pub(crate) struct ExportFileTransaction {
    pub(crate) record: ExportTempRecord,
    pub(crate) generation: u64,
    pub(crate) file: Option<std::fs::File>,
    pub(crate) sealed: bool,
}

#[cfg(any(feature = "napi-addon", test))]
pub(crate) struct ExportFileLock {
    pub(crate) file: std::fs::File,
}

#[cfg(any(feature = "napi-addon", test))]
impl ExportFileLock {
    fn acquire(file: std::fs::File) -> Result<Self, ExportFileError> {
        file.try_lock()
            .map_err(|_| ExportFileError::OwnedByAnotherHost)?;
        Ok(Self { file })
    }
}

#[cfg(any(feature = "napi-addon", test))]
impl Drop for ExportFileLock {
    fn drop(&mut self) {
        // Passive duplicates must not extend ownership beyond this acquired owner's lifetime.
        let _ = self.file.unlock();
    }
}

#[cfg(any(feature = "napi-addon", test))]
/// One host holds an OS lock for its entire lifetime. Recovery never races another live host.
/// The authenticated manifest is private native state, never renderer-authored delete authority.
pub(crate) struct ExportFileRegistry {
    pub(crate) _lock: ExportFileLock,
    pub(crate) initializing: bool,
    pub(crate) manifest_path: PathBuf,
    pub(crate) key: [u8; 32],
    pub(crate) transactions: std::collections::BTreeMap<String, ExportFileTransaction>,
}

#[cfg(any(feature = "napi-addon", test))]
impl ExportFileRegistry {
    pub(crate) fn open(directory: &Path) -> Result<Self, ExportFileError> {
        use std::io::Read;
        refuse_export_symlink(directory)?;
        create_private_state_directory(directory).map_err(ExportFileError::StateUncreatable)?;
        let directory = directory
            .canonicalize()
            .map_err(ExportFileError::StateDirectoryUnresolvable)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
                .map_err(ExportFileError::StatePermissionsUnset)?;
        }
        let lock_path = directory.join("export-files.lock");
        refuse_export_symlink(&lock_path)?;
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
            .map_err(ExportFileError::LockUnopenable)?;
        let lock = ExportFileLock::acquire(lock)?;
        let key_path = directory.join("export-files.key");
        refuse_export_symlink(&key_path)?;
        let mut key = [0_u8; 32];
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&key_path)
        {
            Ok(mut file) => {
                key[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
                key[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
                file.write_all(&key)
                    .and_then(|_| file.sync_all())
                    .map_err(ExportFileError::KeyUnwritable)?;
                sync_parent_directory_best_effort(&key_path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let mut file =
                    std::fs::File::open(&key_path).map_err(ExportFileError::KeyUnreadable)?;
                if file
                    .metadata()
                    .map_err(ExportFileError::KeyUnreadable)?
                    .len()
                    != 32
                {
                    return Err(ExportFileError::InvalidKey);
                }
                file.read_exact(&mut key)
                    .map_err(ExportFileError::KeyUnreadable)?;
            }
            Err(error) => return Err(ExportFileError::KeyUncreatable(error)),
        }
        let manifest_path = directory.join("export-files.json");
        refuse_export_symlink(&manifest_path)?;
        let mut registry = Self {
            _lock: lock,
            initializing: true,
            manifest_path,
            key,
            transactions: std::collections::BTreeMap::new(),
        };
        if registry.manifest_path.exists() {
            let file = std::fs::File::open(&registry.manifest_path)
                .map_err(ExportFileError::ManifestUnreadable)?;
            if file
                .metadata()
                .map_err(ExportFileError::ManifestUnreadable)?
                .len()
                > MAX_EXPORT_MANIFEST_BYTES
            {
                return Err(ExportFileError::ManifestTooLarge);
            }
            let manifest: ExportManifest =
                serde_json::from_reader(file).map_err(ExportFileError::InvalidManifest)?;
            let expected = export_manifest_mac(&registry.key, manifest.version, &manifest.records)?;
            if ![1, EXPORT_MANIFEST_VERSION].contains(&manifest.version)
                || manifest.authentication.len() != expected.len()
                || manifest
                    .authentication
                    .bytes()
                    .zip(expected.bytes())
                    .fold(0_u8, |difference, (a, b)| difference | (a ^ b))
                    != 0
            {
                return Err(ExportFileError::UnauthenticatedManifest);
            }
            if manifest.version == 1 && !manifest.records.is_empty() {
                return Err(ExportFileError::LegacyManifest);
            }
            // Prove the entire document before deleting anything, retaining each proven object.
            let verified: Vec<_> = manifest
                .records
                .iter()
                .map(|record| verified_export_temp(record, None))
                .collect::<Result<_, _>>()?;
            for (record, retained) in manifest.records.iter().zip(&verified) {
                let _current = verified_export_temp(record, retained.as_ref())?;
                match std::fs::remove_file(&record.temp) {
                    Ok(()) => sync_parent_directory_best_effort(&record.temp),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(ExportFileError::RecoveryUnremovable(error)),
                }
            }
        }
        registry.persist()?;
        registry.initializing = false;
        Ok(registry)
    }

    pub(crate) fn persist(&self) -> Result<(), ExportFileError> {
        let records: Vec<_> = self
            .transactions
            .values()
            .map(|transaction| transaction.record.clone())
            .collect();
        let manifest = ExportManifest {
            version: EXPORT_MANIFEST_VERSION,
            authentication: export_manifest_mac(&self.key, EXPORT_MANIFEST_VERSION, &records)?,
            records,
        };
        let bytes =
            serde_json::to_vec(&manifest).map_err(ExportFileError::ManifestUnserializable)?;
        if bytes.len() as u64 > MAX_EXPORT_MANIFEST_BYTES {
            return Err(ExportFileError::ManifestTooLarge);
        }
        Ok(write_bytes_atomically(&self.manifest_path, &bytes)?)
    }

    pub(crate) fn begin(
        &mut self,
        path: String,
        generation: u64,
    ) -> Result<String, ExportFileError> {
        let target = resolve_writable_file_path(&path)?;
        ensure_parent_directory(&target)?;
        // Resolve again after directory creation; every stored parent is canonical and already exists.
        let target = resolve_writable_file_path(&path)?;
        if self
            .transactions
            .values()
            .any(|entry| entry.record.target == target)
        {
            return Err(ExportFileError::AlreadyStaged);
        }
        let name = target
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(ExportFileError::InvalidTargetName)?;
        let token = uuid::Uuid::new_v4().to_string();
        let temp = target.with_file_name(format!(".{name}.sourdaw-export-{token}.tmp"));
        let record = ExportTempRecord {
            token: token.clone(),
            target,
            temp,
            identity: None,
        };
        validate_export_temp(&record)?;
        let key = token.to_string();
        self.transactions.insert(
            key.clone(),
            ExportFileTransaction {
                record: record.clone(),
                generation,
                file: None,
                sealed: false,
            },
        );
        // Crash before create_new is recoverable too; the durable plan precedes the first temp byte.
        if let Err(error) = self.persist() {
            self.transactions.remove(&key);
            return Err(error);
        }
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&record.temp)
        {
            Ok(file) => {
                let identity = export_file_identity(&file)?;
                let transaction = self
                    .transactions
                    .get_mut(&key)
                    .ok_or(ExportFileError::UnknownTransaction)?;
                transaction.record.identity = Some(identity);
                transaction.file = Some(file);
                self.persist()?;
                Ok(key)
            }
            Err(error) => {
                self.transactions.remove(&key);
                self.persist()?;
                Err(ExportFileError::TemporaryFileUncreatable(error))
            }
        }
    }

    fn transaction(
        &mut self,
        token: &str,
        generation: u64,
    ) -> Result<&mut ExportFileTransaction, ExportFileError> {
        let transaction = self
            .transactions
            .get_mut(token)
            .ok_or(ExportFileError::UnknownTransaction)?;
        if transaction.generation != generation {
            return Err(ExportFileError::StaleTransaction);
        }
        Ok(transaction)
    }

    pub(crate) fn append(
        &mut self,
        token: &str,
        data: &[u8],
        generation: u64,
    ) -> Result<(), ExportFileError> {
        if data.len() > MAX_EXPORT_CHUNK_BYTES {
            return Err(ExportFileError::ChunkTooLarge);
        }
        let transaction = self.transaction(token, generation)?;
        if transaction.sealed {
            return Err(ExportFileError::AlreadySealed);
        }
        transaction
            .file
            .as_mut()
            .ok_or(ExportFileError::NoWritableFile)?
            .write_all(data)
            .map_err(ExportFileError::AppendFailed)
    }

    pub(crate) fn seal(&mut self, token: &str, generation: u64) -> Result<(), ExportFileError> {
        let transaction = self.transaction(token, generation)?;
        if transaction.sealed {
            return Err(ExportFileError::AlreadySealed);
        }
        let file = transaction
            .file
            .as_ref()
            .ok_or(ExportFileError::NoWritableFile)?;
        let _verified = verified_export_temp(&transaction.record, Some(file))?
            .ok_or(ExportFileError::TemporaryFileMissing)?;
        file.sync_all().map_err(ExportFileError::SealFailed)?;
        // Keep the created object alive through commit/abort, including after unlink on Unix.
        // Rust's default Windows sharing permits delete/rename while this handle remains open.
        transaction.sealed = true;
        Ok(())
    }

    pub(crate) fn commit(
        &mut self,
        tokens: &[String],
        generation: u64,
    ) -> Result<(), ExportFileError> {
        let unique: std::collections::BTreeSet<_> = tokens.iter().collect();
        if tokens.is_empty() || unique.len() != tokens.len() {
            return Err(ExportFileError::InvalidCommitBatch);
        }
        for token in tokens {
            let transaction = self.transaction(token, generation)?;
            if !transaction.sealed {
                return Err(ExportFileError::NotSealed);
            }
            let _verified = verified_export_temp(&transaction.record, transaction.file.as_ref())?
                .ok_or(ExportFileError::TemporaryFileMissing)?;
            let target = &transaction.record.target;
            if resolve_writable_file_path(target.to_str().ok_or(ExportFileError::InvalidPath)?)?
                != *target
            {
                return Err(ExportFileError::TargetIdentityChanged);
            }
        }
        // Each rename is atomic. Several destinations cannot be one filesystem transaction.
        for token in tokens {
            let record = self.transaction(token, generation)?.record.clone();
            // Recheck authority immediately before this particular irreversible rename.
            if resolve_writable_file_path(
                record.target.to_str().ok_or(ExportFileError::InvalidPath)?,
            )? != record.target
            {
                return Err(ExportFileError::TargetIdentityChanged);
            }
            let transaction = self.transaction(token, generation)?;
            let _verified = verified_export_temp(&record, transaction.file.as_ref())?
                .ok_or(ExportFileError::TemporaryFileMissing)?;
            std::fs::rename(&record.temp, &record.target).map_err(ExportFileError::CommitFailed)?;
            sync_parent_directory_best_effort(&record.target);
            self.transactions.remove(token);
            self.persist()?;
        }
        Ok(())
    }

    pub(crate) fn abort(&mut self, tokens: &[String]) -> Result<(), ExportFileError> {
        let mut errors = Vec::new();
        for token in tokens {
            let Some(transaction) = self.transactions.get(token) else {
                continue;
            };
            let _verified =
                match verified_export_temp(&transaction.record, transaction.file.as_ref()) {
                    Ok(file) => file,
                    Err(error) => {
                        errors.push(error);
                        continue;
                    }
                };
            match std::fs::remove_file(&transaction.record.temp) {
                Ok(()) => {
                    sync_parent_directory_best_effort(&transaction.record.temp);
                    self.transactions.remove(token);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    self.transactions.remove(token);
                }
                Err(error) => errors.push(ExportFileError::AbortUnremovable(error)),
            }
        }
        self.persist()?;
        if errors.is_empty() {
            Ok(())
        } else {
            Err(ExportFileError::Aborted(errors))
        }
    }

    pub(crate) fn abort_all(&mut self) -> Result<(), ExportFileError> {
        let tokens: Vec<_> = self.transactions.keys().cloned().collect();
        self.abort(&tokens)
    }
}

#[cfg(any(feature = "napi-addon", test))]
impl Drop for ExportFileRegistry {
    fn drop(&mut self) {
        if !self.initializing {
            let _ = self.abort_all();
        }
    }
}
