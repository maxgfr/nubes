//! Runs a sync: plan with nubes-core, apply the remote side (one commit per
//! repository that changes), then the local side, then store the new base.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use nubes_core::{
    plan, Action, Direction, Entry, Matcher, Placement, Plan, PlanInput, PoolChange, SkipReason,
    Snapshot,
};

use crate::config::{FileState, Folder, State};
use crate::github::{Change, Poll, RefMoved, RemoteState, SEALED_SUFFIX};
use crate::pool::{Pool, PoolState};
use crate::scan::{hash_file, is_exec, mtime_ns, scan, LocalFile};
use crate::util;

pub struct Options {
    pub direction: Direction,
    pub dry_run: bool,
    pub quiet: bool,
}

#[derive(Debug, Default)]
pub struct Outcome {
    pub plan: Plan,
    /// `(repository, commit)` for each repository that changed.
    pub commits: Vec<(String, String)>,
    /// Links here in the place of files of the repository, left as they are there.
    pub links: BTreeSet<String>,
}

pub fn base_snapshot(state: &State) -> Snapshot {
    state
        .files
        .iter()
        .map(|(p, f)| {
            (
                p.clone(),
                Entry {
                    sha: f.sha.clone(),
                    size: f.size,
                },
            )
        })
        .collect()
}

fn local_snapshot(files: &BTreeMap<String, LocalFile>) -> Snapshot {
    files
        .iter()
        .map(|(p, f)| {
            (
                p.clone(),
                Entry {
                    sha: f.sha.clone(),
                    size: f.size,
                },
            )
        })
        .collect()
}

/// The line for a link of [`Outcome::links`], for `status` and `sync`.
pub fn describe_link(path: &str) -> String {
    format!("- {path}: a link here, left as it is in the repository (nubes does not follow links)")
}

/// One line per action, for `status` and `sync`.
pub fn describe(a: &Action) -> String {
    match a {
        Action::Upload { path, size, .. } => format!("↑ {path} ({})", util::human_size(*size)),
        Action::Download { path, size, .. } => format!("↓ {path} ({})", util::human_size(*size)),
        Action::DeleteLocal { path } => format!("✗ {path} (deleted remotely)"),
        Action::DeleteRemote { path } => format!("✗ {path} (deleted locally)"),
        Action::Conflict {
            path,
            renamed_to,
            upload,
            ..
        } => format!(
            "! {path}: changed on both sides, your copy kept as {renamed_to}{}",
            if *upload { "" } else { " (local only)" }
        ),
        Action::Skip { path, reason } => match reason {
            SkipReason::TooLarge => {
                format!("- {path}: skipped, too large for GitHub (100 MB per file)")
            }
            SkipReason::UnsafePath => format!("- {path}: skipped, not a valid path"),
            SkipReason::PathClash => {
                format!("- {path}: skipped, a file and a folder share this path")
            }
            SkipReason::OtherDirection => {
                format!("- {path}: changed on the other side (run `nubes sync`)")
            }
        },
    }
}

fn commit_message(changes: &[Change], remote: &RemoteState, device: &str) -> String {
    let (mut added, mut updated, mut deleted) = (0, 0, 0);
    for c in changes {
        match &c.sha {
            None => deleted += 1,
            Some(_) if remote.files.contains_key(&c.path) => updated += 1,
            Some(_) => added += 1,
        }
    }
    let mut parts = Vec::new();
    if added > 0 {
        parts.push(format!("{added} added"));
    }
    if updated > 0 {
        parts.push(format!("{updated} updated"));
    }
    if deleted > 0 {
        parts.push(format!("{deleted} deleted"));
    }
    format!("nubes: {} (from {device})", parts.join(", "))
}

fn mode_for(local: Option<&LocalFile>, remote: Option<&crate::github::RemoteFile>) -> String {
    match (local, remote) {
        (Some(l), _) if l.executable => "100755".into(),
        (Some(_), Some(r)) if r.mode == "100755" => "100644".into(),
        (_, Some(r)) => r.mode.clone(),
        _ => "100644".into(),
    }
}

/// Makes sure the bytes about to be uploaded are the ones that were planned.
fn read_verified(root: &Path, path: &str, sha: &str) -> Result<Vec<u8>> {
    let full = root.join(path);
    let data = fs::read(&full).with_context(|| format!("reading {}", full.display()))?;
    if nubes_core::git_blob_sha(&data) != sha {
        bail!("{path} changed during the sync: run it again");
    }
    Ok(data)
}

/// Whether the local file is still what the scan saw (so it is safe to replace or delete).
fn unchanged_since_scan(root: &Path, path: &str, scanned: Option<&LocalFile>) -> bool {
    let meta = fs::symlink_metadata(root.join(path)).ok();
    match (meta, scanned) {
        (None, None) => true,
        (Some(m), Some(s)) => m.is_file() && m.len() == s.size && mtime_ns(&m) == s.mtime,
        _ => false,
    }
}

/// The link here at `path`, or on the way to it. The scan does not follow
/// links: what is behind one is not deleted, only out of sight, and a file
/// written there would be outside the folder.
fn link_over<'a>(root: &Path, path: &'a str) -> Option<&'a str> {
    path.match_indices('/')
        .map(|(i, _)| &path[..i])
        .chain([path])
        .find(|p| root.join(p).is_symlink())
}

struct Writer<'a> {
    folder: &'a Folder,
    n: u32,
}

impl Writer<'_> {
    /// Writes through `.nubes/tmp` and a rename: a reader never sees half a file.
    /// Who may read it stays as for `like`, the file it replaces, if there is one.
    fn write(&mut self, path: &str, data: &[u8], executable: bool, like: &str) -> Result<()> {
        let dest = self.folder.root.join(path);
        if let Some(dir) = dest.parent() {
            fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
        let tmp_dir = self.folder.tmp_dir();
        fs::create_dir_all(&tmp_dir)?;
        self.n += 1;
        let tmp = tmp_dir.join(format!("{}-{}", std::process::id(), self.n));
        let writing = || format!("writing {}", tmp.display());
        let mut file = fs::File::create(&tmp).with_context(writing)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(self.folder.root.join(like))
                .map_or(0o644, |m| m.permissions().mode() & 0o666);
            // Who may read an executable may run it.
            let exec = if executable { (mode & 0o444) >> 2 } else { 0 };
            file.set_permissions(fs::Permissions::from_mode(mode | exec))?;
        }
        #[cfg(not(unix))]
        let _ = (executable, like);
        file.write_all(data).with_context(writing)?;
        drop(file);
        fs::rename(&tmp, &dest).with_context(|| format!("writing {}", dest.display()))?;
        Ok(())
    }
}

/// Removes now-empty parent folders of `path`, up to the synced root.
fn prune_dirs(root: &Path, path: &str) {
    let mut dir: Option<PathBuf> = root.join(path).parent().map(Path::to_path_buf);
    while let Some(d) = dir {
        if d == root || fs::remove_dir(&d).is_err() {
            break;
        }
        dir = d.parent().map(Path::to_path_buf);
    }
}

/// Files that cannot be read look like files that were deleted: refused, or
/// the sync would delete them here too.
fn require_readable(state: &State, pool: &Pool<'_>, ps: &PoolState) -> Result<()> {
    let known = |repo: &str| match pool.auto {
        Some(_) => state.heads.contains_key(repo),
        None => state.head.is_some() || !state.files.is_empty(),
    };
    let empty = pool
        .members
        .iter()
        .zip(&ps.members)
        .find(|(m, s)| s.head.is_none() && known(&m.full))
        .map(|(m, _)| &m.full);
    let missing = state
        .heads
        .keys()
        .find(|repo| pool.members.iter().all(|m| m.full != **repo));
    if let Some(repo) = empty.or(missing) {
        bail!("{repo} had files of this folder and is now empty, or cannot be found: nothing was changed. If that is on purpose, delete .nubes/state.json: the next sync then sends this folder's files again");
    }
    // Made again under the same name (or another one renamed to it), it knows
    // nothing of the last sync: the files it lacks were not deleted there.
    for (m, s) in pool.members.iter().zip(&ps.members) {
        let Some(synced) = state.head_of(&m.full) else {
            continue;
        };
        if s.head.as_deref() != Some(synced) && !pool.gh.has_commit(&m.full, synced)? {
            bail!("{} is not the repository of the last sync any more, another one took its name (or its history was erased): nothing was changed. If that is on purpose, delete .nubes/state.json: the next sync then keeps the files of both", m.full);
        }
    }
    let altered = ps
        .members
        .iter()
        .flat_map(|m| &m.foreign)
        .filter_map(|f| f.strip_suffix(SEALED_SUFFIX))
        .find(|p| state.files.contains_key(*p) && !ps.view.files.contains_key(*p));
    if let Some(path) = altered {
        bail!("{path} is in the repository, but .nubes/manifest.json does not describe it any more: nothing was changed. Restore that file from the repository's history");
    }
    Ok(())
}

pub fn run(folder: &Folder, pool: &mut Pool<'_>, opts: &Options) -> Result<Outcome> {
    let ignore = folder.ignore_lines()?;
    let matcher = Matcher::new(&ignore).map_err(anyhow::Error::msg)?;
    let device = folder.config.device.clone();
    pool.discover()?;
    'attempt: for attempt in 0..6 {
        let state = folder.load_state()?;
        let stamp = util::stamp(util::now_secs());
        let mut ps = pool.state(&device, &stamp)?;
        require_readable(&state, pool, &ps)?;
        if ps.encrypted() {
            folder.remember_encrypted()?;
        }
        if opts.dry_run || opts.direction == Direction::Pull {
            // Nothing is written to get ready: a token that may only read is
            // enough, and an old manifest stays for the next sync. The key is
            // needed to compare a sealed manifest, and to download from any
            // encrypted folder.
            if ps.locked() || !opts.dry_run {
                pool.unlock(&ps)?;
            }
            if ps.locked() {
                ps = pool.state(&device, &stamp)?;
                if ps.locked() {
                    continue; // the key file changed meanwhile
                }
            }
        } else {
            let mut ready = false;
            for _ in 0..3 {
                ready = !pool.ready(&ps)?;
                if ready {
                    break;
                }
                ps = pool.state(&device, &stamp)?;
            }
            // Something keeps undoing it (a key file deleted again and again): start over.
            if !ready {
                continue;
            }
        }
        if attempt == 0 && !opts.quiet {
            for f in ps.members.iter().flat_map(|m| &m.foreign) {
                eprintln!("- {f}: left alone, not written by nubes in this encrypted folder");
            }
        }
        let local = scan(&folder.root, &state.files, &matcher)?;
        for s in &local.skipped {
            eprintln!("- {s}: skipped, not a valid nubes path");
        }
        let (mut base, mut remote) = (base_snapshot(&state), ps.view.files.clone());
        // Files changed here during the sync, or behind a link: left for the next one.
        let mut left: Vec<String> = Vec::new();
        let mut links = BTreeSet::new();
        for path in base.keys().chain(remote.keys()) {
            if local.files.contains_key(path) || matcher.is_ignored(path) {
                continue;
            }
            if let Some(link) = link_over(&folder.root, path) {
                if remote.contains_key(path) {
                    links.insert(link.to_string());
                }
                left.push(path.clone());
            }
        }
        for path in &left {
            base.remove(path);
            remote.remove(path);
        }
        let input = PlanInput {
            base,
            local: local_snapshot(&local.files),
            remote,
            direction: opts.direction,
            ignore: ignore.clone(),
            device: device.clone(),
            stamp,
            // Encryption adds a little: keep the sealed blob under the limit.
            max_size: ps.encrypted().then_some(nubes_core::GITHUB_MAX_ENCRYPTED),
        };
        let p = plan(&input).map_err(anyhow::Error::msg)?;
        if opts.dry_run {
            return Ok(Outcome {
                plan: p,
                commits: Vec::new(),
                links,
            });
        }

        // 1. Remote side: one commit per repository that changes.
        let mut wanted: Vec<PoolChange> = Vec::new();
        // Path in the repository → (local file to read, mode).
        let mut sources: HashMap<String, (String, String)> = HashMap::new();
        for a in &p.actions {
            match a {
                Action::Upload { path, sha, size } => {
                    wanted.push(PoolChange {
                        path: path.clone(),
                        sha: Some(sha.clone()),
                        size: *size,
                    });
                    let mode = mode_for(local.files.get(path), ps.file(path));
                    sources.insert(path.clone(), (path.clone(), mode));
                }
                Action::DeleteRemote { path } => wanted.push(PoolChange {
                    path: path.clone(),
                    sha: None,
                    size: 0,
                }),
                Action::Conflict {
                    path,
                    renamed_to,
                    local_sha,
                    local_size,
                    upload: true,
                    ..
                } => {
                    wanted.push(PoolChange {
                        path: renamed_to.clone(),
                        sha: Some(local_sha.clone()),
                        size: *local_size,
                    });
                    let mode = mode_for(local.files.get(path), None);
                    sources.insert(renamed_to.clone(), (path.clone(), mode));
                }
                _ => {}
            }
        }
        // A path in two repositories is cleaned up by the next sync: `pull` writes nothing there.
        let placement = if opts.direction == Direction::Pull {
            Placement::default()
        } else {
            pool.place(&ps, &wanted)?
        };
        if placement.create > 0 {
            pool.create(placement.create)?;
            continue; // plan again with the new repositories
        }
        let mut heads = pool.heads(&ps);
        let mut commits = Vec::new();
        for assigned in &placement.members {
            let i = (assigned.index - 1) as usize;
            let (m, rs) = (&pool.members[i], &ps.members[i]);
            let mut changes = Vec::new();
            for c in &assigned.changes {
                let Some(sha) = &c.sha else {
                    changes.push(Change {
                        path: c.path.clone(),
                        mode: "100644".into(),
                        sha: None,
                    });
                    continue;
                };
                let mode = match sources.get(&c.path) {
                    Some((src, mode)) => {
                        if !m.has(sha, rs) {
                            let data = read_verified(&folder.root, src, sha)?;
                            m.put(&data, sha, rs)?;
                        }
                        mode.clone()
                    }
                    // A duplicate renamed in place: its content is already there.
                    None => rs
                        .files
                        .values()
                        .find(|f| f.sha == *sha)
                        .map_or_else(|| "100644".into(), |f| f.mode.clone()),
                };
                changes.push(Change {
                    path: c.path.clone(),
                    mode,
                    sha: Some(sha.clone()),
                });
            }
            let msg = commit_message(&changes, rs, &device);
            match m.commit(&changes, &msg, rs) {
                Ok(c) => {
                    if rs.head.as_deref() != Some(c.as_str()) {
                        commits.push((m.full.clone(), c.clone()));
                    }
                    heads.insert(m.full.clone(), c);
                }
                Err(e) if e.downcast_ref::<RefMoved>().is_some() => {
                    if !opts.quiet {
                        eprintln!(
                            "{} changed meanwhile, planning again ({})",
                            m.full,
                            attempt + 1
                        );
                    }
                    continue 'attempt;
                }
                Err(e) => return Err(e),
            }
        }

        // 2. Local side. What the folder now holds, for the hash cache.
        let mut known = local.files.clone();
        let written = |path: &str, sha: &str| -> Result<LocalFile> {
            let m = fs::symlink_metadata(folder.root.join(path))
                .with_context(|| format!("reading {path}"))?;
            Ok(LocalFile {
                sha: sha.to_string(),
                size: m.len(),
                mtime: mtime_ns(&m),
                executable: is_exec(&m),
            })
        };
        let mut writer = Writer { folder, n: 0 };
        // Conflict copies sent but not written here: the next sync downloads them.
        let mut not_here: Vec<String> = Vec::new();
        // Deletions first: a file can take the place of a folder, or of the same
        // name in another case (one file on macOS).
        let (gone, others): (Vec<_>, Vec<_>) =
            (p.actions.iter()).partition(|a| matches!(a, Action::DeleteLocal { .. }));
        for a in gone.into_iter().chain(others) {
            match a {
                Action::Download { path, .. } if link_over(&folder.root, path).is_some() => {
                    // Made since the scan.
                    eprintln!("! {path} not written: a link here is in its place, and nubes does not follow links");
                    left.push(path.clone());
                }
                Action::Download { path, sha, .. } => {
                    let data = pool.get(&ps, path, sha)?;
                    if nubes_core::git_blob_sha(&data) != *sha {
                        bail!("downloaded {path} does not match its id {sha}");
                    }
                    // After the download, which takes a while: an edit saved meanwhile is kept.
                    if !unchanged_since_scan(&folder.root, path, local.files.get(path)) {
                        eprintln!("! {path} changed during the sync, left as is (run sync again)");
                        left.push(path.clone());
                        continue;
                    }
                    let exec = ps.file(path).is_some_and(|f| f.mode == "100755");
                    writer.write(path, &data, exec, path)?;
                    known.insert(path.clone(), written(path, sha)?);
                }
                Action::DeleteLocal { path } => {
                    if !unchanged_since_scan(&folder.root, path, local.files.get(path)) {
                        eprintln!("! {path} changed during the sync, not deleted (run sync again)");
                        left.push(path.clone());
                        continue;
                    }
                    fs::remove_file(folder.root.join(path))
                        .with_context(|| format!("deleting {path}"))?;
                    prune_dirs(&folder.root, path);
                    known.remove(path);
                }
                Action::Conflict {
                    path,
                    renamed_to,
                    local_sha,
                    remote_sha,
                    ..
                } => {
                    let data = pool.get(&ps, path, remote_sha)?;
                    if nubes_core::git_blob_sha(&data) != *remote_sha {
                        bail!("downloaded {path} does not match its id {remote_sha}");
                    }
                    // After the download, which takes a while: an edit saved meanwhile is kept.
                    if !unchanged_since_scan(&folder.root, path, local.files.get(path)) {
                        eprintln!("! {path} changed during the sync, left as is (run sync again)");
                        left.push(path.clone());
                        not_here.push(renamed_to.clone());
                        continue;
                    }
                    let to = folder.root.join(renamed_to);
                    if to.exists() {
                        bail!("{renamed_to} already exists");
                    }
                    fs::rename(folder.root.join(path), &to)
                        .with_context(|| format!("renaming {path} to {renamed_to}"))?;
                    known.insert(renamed_to.clone(), written(renamed_to, local_sha)?);
                    known.remove(path);
                    let exec = ps.file(path).is_some_and(|f| f.mode == "100755");
                    writer.write(path, &data, exec, renamed_to)?;
                    known.insert(path.clone(), written(path, remote_sha)?);
                }
                _ => {}
            }
        }

        // 3. The new base. A file's mtime is cached only when its content is
        // known to be the base's (as read or written then, not as it is now: it
        // may have been edited since), and not if it is so recent that a later
        // write in the same clock tick could go unnoticed.
        let recent = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0)
            .saturating_sub(2_000_000_000);
        let mut files = BTreeMap::new();
        for (path, e) in &p.next_base {
            let mut fsx = FileState {
                sha: e.sha.clone(),
                size: e.size,
                mtime: 0,
            };
            if let Some(k) = known.get(path).filter(|k| k.sha == e.sha) {
                if k.mtime < recent {
                    fsx.mtime = k.mtime;
                }
                fsx.size = k.size;
            }
            files.insert(path.clone(), fsx);
        }
        for path in &not_here {
            files.remove(path);
        }
        // As before this sync for the files left alone: the next one then sees
        // a change made here (one that did not exist before included).
        for path in &left {
            match state.files.get(path) {
                Some(old) => files.insert(
                    path.clone(),
                    FileState {
                        mtime: 0,
                        ..old.clone()
                    },
                ),
                None => files.remove(path),
            };
        }
        let mut next = State {
            files,
            ..State::default()
        };
        if pool.auto.is_some() {
            next.heads = heads;
            next.members = pool.member_states();
        } else {
            next.head = heads.into_values().next();
        }
        folder.save_state(&next)?;
        let _ = fs::remove_dir(folder.tmp_dir());
        return Ok(Outcome {
            commits,
            plan: p,
            links,
        });
    }
    bail!("the repository kept changing during the sync; try again")
}

/// Quiet time after a file event before syncing (an editor saving, a copy in progress).
const DEBOUNCE: Duration = Duration::from_secs(2);
/// A burst of events never delays a sync longer than this.
const DEBOUNCE_MAX: Duration = Duration::from_secs(20);
/// Full rescan even without events, in case the platform dropped some.
const RESCAN: Duration = Duration::from_secs(300);

/// The files here if they differ from the last synced base, else `None` (a
/// cheap scan: the hash cache skips unchanged files).
fn local_changed(folder: &Folder) -> Result<Option<BTreeMap<String, LocalFile>>> {
    let state = folder.load_state()?;
    // Read each time, as `run` does: it can change while the folder is watched.
    let matcher = Matcher::new(&folder.ignore_lines()?).map_err(anyhow::Error::msg)?;
    let local = scan(&folder.root, &state.files, &matcher)?;
    let local_snap = local_snapshot(&local.files);
    let base = base_snapshot(&state);
    let changed = local_snap.len() != base.len()
        || !local_snap
            .iter()
            .all(|(p, e)| base.get(p).is_some_and(|b| b.sha == e.sha));
    Ok(changed.then_some(local.files))
}

/// One sync, its result told; false if it failed. `links`: those already told.
fn sync_once(folder: &Folder, pool: &mut Pool<'_>, links: &mut BTreeSet<String>) -> bool {
    let opts = Options {
        direction: Direction::Both,
        dry_run: false,
        quiet: true,
    };
    match run(folder, pool, &opts) {
        Ok(out) => {
            for path in out.links.difference(links) {
                println!("{}", describe_link(path));
            }
            *links = out.links;
            for a in &out.plan.actions {
                println!("{}", describe(a));
            }
            for (repo, c) in &out.commits {
                println!("committed {} in {repo}", &c[..7.min(c.len())]);
            }
            true
        }
        Err(e) => {
            eprintln!("sync failed: {e:#}");
            false
        }
    }
}

/// How many polls between two checks for a repository another device added to the pool.
const DISCOVER_EVERY: u32 = 4;

/// Watches the folder for file events (synced after 2 s of quiet) and polls
/// each repository's branch every `interval` with its ETag (an unchanged
/// branch costs no rate limit). Without file events (unsupported file
/// system), scans the folder every `interval` instead.
pub fn watch(folder: &Folder, pool: &mut Pool<'_>, interval: Duration) -> Result<()> {
    use notify::{RecursiveMode, Watcher};
    use std::sync::mpsc::{channel, RecvTimeoutError};

    let (tx, rx) = channel::<()>();
    let own = folder.root.join(crate::config::DIR);
    let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        // nubes' own state (.nubes/) changes on every sync: not a reason to sync.
        if res.is_ok_and(|ev| ev.paths.iter().any(|p| !p.starts_with(&own))) {
            let _ = tx.send(());
        }
    });
    let watcher = watcher.and_then(|mut w| {
        w.watch(&folder.root, RecursiveMode::Recursive)?;
        Ok(w)
    });
    let live = match &watcher {
        Ok(_) => true,
        Err(e) => {
            eprintln!(
                "file events unavailable ({e}), scanning every {}s",
                interval.as_secs()
            );
            false
        }
    };
    eprintln!(
        "watching {} ⇄ {} (remote checked every {}s; Ctrl-C to stop)",
        folder.root.display(),
        pool.describe(),
        interval.as_secs()
    );
    let rescan = if live { RESCAN } else { interval };
    let mut etags: Vec<Option<String>> = Vec::new();
    let mut polls = 0u32;
    let mut next_poll = Instant::now() + interval;
    let mut next_scan = Instant::now() + rescan;
    let mut pending = true; // the first round always syncs
    let mut failed = false;
    let mut links = BTreeSet::new();
    // What the last sync was given and could not send (refused, too large):
    // the same files are no reason to sync again at once.
    let mut tried = None;
    loop {
        if pending {
            failed = !sync_once(folder, pool, &mut links);
            // Edits made during the sync are caught by the check below
            // (the sync's own writes match the new base: no second sync).
            pending = false;
            next_scan = Instant::now();
        }
        let mut check_local = false;
        let wait = next_poll
            .min(next_scan)
            .saturating_duration_since(Instant::now());
        match rx.recv_timeout(wait) {
            Ok(()) => {
                let burst = Instant::now();
                while burst.elapsed() < DEBOUNCE_MAX {
                    match rx.recv_timeout(DEBOUNCE) {
                        Ok(()) => continue,
                        Err(_) => break,
                    }
                }
                check_local = true;
            }
            Err(RecvTimeoutError::Timeout) => {}
            // No watcher: nothing will ever be sent.
            Err(RecvTimeoutError::Disconnected) => std::thread::sleep(wait),
        }
        let now = Instant::now();
        if now >= next_scan {
            check_local = true;
            next_scan = now + rescan;
        }
        if check_local {
            match local_changed(folder) {
                Ok(changed) => {
                    pending |= changed.is_some() && changed != tried;
                    tried = changed;
                }
                Err(e) => eprintln!("scan failed: {e:#}"),
            }
        }
        if now >= next_poll {
            next_poll = now + interval;
            pending |= failed;
            polls += 1;
            if polls.is_multiple_of(DISCOVER_EVERY) {
                match pool.discover() {
                    Ok(found) => pending |= found,
                    Err(e) => eprintln!("checking the repositories failed: {e:#}"),
                }
            }
            etags.resize(pool.members.len(), None);
            let state = folder.load_state().ok();
            for (m, etag) in pool.members.iter().zip(etags.iter_mut()) {
                match m.gh.head_if_changed(&m.full, &m.branch, etag.as_deref()) {
                    Ok(Poll::NotModified) => {}
                    Ok(Poll::Changed { head, etag: e }) => {
                        *etag = e;
                        pending |= state
                            .as_ref()
                            .is_none_or(|s| s.head_of(&m.full) != head.as_deref());
                    }
                    Err(e) => eprintln!("checking {} failed: {e:#}", m.full),
                }
            }
        }
    }
}

/// Writes an older version of `path` over the file here. Refused when the file
/// has content that is nowhere else (not in the last sync, nor in `remote`, the
/// current version), unless `force`.
pub fn restore(
    folder: &Folder,
    path: &str,
    data: &[u8],
    remote: Option<&str>,
    force: bool,
) -> Result<()> {
    let dest = folder.root.join(path);
    let executable = match fs::symlink_metadata(&dest) {
        Ok(m) if m.is_file() => is_exec(&m),
        Ok(_) => bail!("{path} is not a regular file here: nothing was restored"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e).with_context(|| format!("reading {}", dest.display())),
    };
    if let (Some(sha), false) = (local_sha(folder, path)?, force) {
        let state = folder.load_state()?;
        let synced = state.files.get(path).map(|f| f.sha.as_str());
        if synced != Some(sha.as_str()) && remote != Some(sha.as_str()) {
            bail!("{path} has changes that were never synced, restoring would lose them: run `nubes sync` first to keep them as a version, or add --force to replace them");
        }
    }
    Writer { folder, n: 0 }.write(path, data, executable, path)?;
    let _ = fs::remove_dir(folder.tmp_dir());
    Ok(())
}

/// Hash of one local file, for `restore` and tests.
pub fn local_sha(folder: &Folder, path: &str) -> Result<Option<String>> {
    let p = folder.root.join(path);
    match fs::metadata(&p) {
        Ok(m) if m.is_file() => Ok(Some(hash_file(&p, m.len())?)),
        _ => Ok(None),
    }
}
