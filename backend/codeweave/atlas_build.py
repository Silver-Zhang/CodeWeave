"""Build versioned maps from trusted recipes and immutable, read-only Git blobs."""
from __future__ import annotations

from concurrent.futures import ProcessPoolExecutor
import json
import multiprocessing
from pathlib import Path
import re
import subprocess
import tempfile

from codeweave import atlas_store as store, git_snapshot, snapshot
from codeweave.atlas_facts import ROOT, assemble, compact
from codeweave.index import IndexError, _json, _sha256, _trusted_root
from codeweave.workspace import compilation_commands, worker_limits


def digest(value):
    return _sha256(_json(value).encode())


def _analyze(job):
    command, analyzer, mounts, runtime, stage = job
    with tempfile.TemporaryDirectory(dir=stage) as tmp:
        folder = Path(tmp)
        ccdb, output = folder/"commands", folder/"output"
        ccdb.mkdir()
        output.mkdir()
        (ccdb/"compile_commands.json").write_text(_json([command]))
        args = snapshot.sandbox(analyzer, mounts, runtime, ccdb, output, ROOT,
                                {Path(command["directory"])}, protocol=4)
        try:
            result = subprocess.run(args, capture_output=True, env=snapshot.ENV,
                                    preexec_fn=worker_limits, timeout=180)
            facts = output/"facts.jsonl"
            if result.returncode or not facts.exists():
                message = result.stderr.decode("utf-8", "replace")
                if facts.exists():
                    with facts.open() as stream:
                        for line in stream:
                            if '"type":"unit"' in line:
                                diagnostics = json.loads(line).get("diagnostics", [])
                                message = next((d["message"] for d in diagnostics
                                                if d["level"] in ("fatal", "error")), message)
                return None, ("analysis_failed", message[:500])
            records = [json.loads(line) for line in snapshot.read_regular(facts, 268435456).splitlines()]
            return compact(records, command), None
        except IndexError as error:
            return None, (error.code, str(error))
        except subprocess.TimeoutExpired:
            return None, ("analysis_timeout", "Translation unit exceeded its time budget")


def _prepare(cfg, stage):
    analyzer = Path(cfg["analyzer"]).resolve(strict=True)
    resource = _trusted_root(Path(cfg["resource_dir"]))
    deps = [_trusted_root(Path(p)) for p in cfg.get("dependency_roots", [])]
    search, system = snapshot.header_configuration(
        resource, [_trusted_root(Path(p)) for p in cfg.get("toolchain_roots", [])])
    roots = [(p, False) for p in deps] + [(p, True) for p in system]
    manifests, mounts = snapshot.capture(roots, stage, set())
    runtime, binary = snapshot.seal_runtime(analyzer, mounts, stage)
    aliases = {str(Path(m["root"])/e["path"]): e for m in manifests for e in m["entries"]
               if e["kind"] == "link"}
    # Analysis time and checkout mtimes must never change a historical graph.
    flags = ["-nostdinc", "-nostdinc++", "-resource-dir", str(resource),
             "-Xclang", "-source-date-epoch", "-Xclang", "0"]
    for directory in search:
        flags.extend(["-isystem", str(directory)])
    toolchain = digest([4, binary, manifests, flags])
    return analyzer, mounts, runtime, flags, aliases, toolchain


def _commands(spec, base, namespace, mounts, flags, aliases, sha, rejected=None):
    if isinstance(spec, str):
        spec = {"compilation_database": spec}
    if not isinstance(spec, dict) or not spec.get("compilation_database"):
        raise IndexError("configuration_unavailable", "No compilation database was supplied")
    origin = Path(spec.get("project_root", base).replace("{sha}", sha)).absolute()
    path = Path(spec["compilation_database"].replace("{sha}", sha))
    if path.is_dir():
        path /= "compile_commands.json"
    sealed = snapshot.resolver(aliases)

    def resolve(p):
        # The absolute paths in a build recipe describe the original checkout,
        # never permission to read a working copy.
        p = sealed(p)
        return ROOT/p.relative_to(origin) if p.is_relative_to(origin) else p

    commands = compilation_commands(snapshot.read_regular(path, 67108864), ROOT,
                                    [ROOT, *(p for _, p in mounts)], namespace, resolve, rejected=rejected)
    for cmd in commands:
        cmd["arguments"].extend(flags)
    return commands


def _stamp_arguments(arguments, names):
    """Mask only the value of one explicit literal -D per revision stamp."""
    if not names:
        return None
    seen, masked = set(), []
    for arg in arguments:
        if arg in ("-D", "-U"):
            return None  # Split definitions require parsing the next argument.
        if arg[:2] in ("-D", "-U"):
            name, _, value = arg[2:].partition("=")
            if name.partition("(")[0] in names:
                if (arg.startswith("-U") or name not in names or name in seen or
                        not re.fullmatch(r'"[-\w.:/+]*"|0|[1-9][0-9]*', value, re.ASCII)):
                    return None
                seen.add(name)
                arg = "-D" + name + "="
        masked.append(arg)
    return masked if seen == names else None


def _profile(db, pool, stage, prepared, tree, sources, commands, version_macros, batch_size):
    analyzer, mounts, runtime, _, _, toolchain = prepared
    layout = digest(sorted(sources))
    settings, features, units, failures, work = {}, {}, {}, {}, {}
    for command in commands:
        path = str(Path(command["file"]).relative_to(ROOT))
        settings[path] = digest([command, toolchain])
        masked = _stamp_arguments(command["arguments"], version_macros)
        features[path] = digest([masked or command["arguments"], command["directory"], toolchain])
        recipe = digest([settings[path], layout])
        alternate = digest(["stamp-v1", features[path], layout, sorted(version_macros)]) if masked else None
        cached = store.cached(db, recipe, sources)
        if not cached and alternate:
            cached = store.cached(db, alternate, sources)
        if cached:
            units[path] = cached
        else:
            work[path] = (recipe, alternate, (command, analyzer, [(tree, ROOT), *mounts], runtime, stage))
    reused = len(units)
    # Only the parent writes SQLite. Bound completed result buffers even for
    # unusually slow translation units in large compilation databases.
    jobs = list(work)
    for start in range(0, len(jobs), batch_size):
        batch = jobs[start:start+batch_size]
        for path, (result, error) in zip(batch, pool.map(_analyze, [work[p][2] for p in batch])):
            if error:
                failures[path] = error
                continue
            inputs, chunks, unused = result
            if any(sources.get(name) != sha for name, sha in inputs.items()):
                raise IndexError("inconsistent_input", "Analysis did not consume the pinned source blobs")
            recipe, alternate, _ = work[path]
            unit = {"inputs": inputs, "parts": sorted(chunks), "recipe": recipe}
            # Only Clang can establish non-use, including indirect macro expansion.
            if alternate and version_macros.issubset(unused):
                unit["unused_stamps"] = sorted(version_macros)
            with db:
                db.executemany("INSERT OR IGNORE INTO objects VALUES(?,?)", chunks.items())
                oid = store.save(db, unit)
                db.execute("INSERT OR IGNORE INTO units VALUES(?,?)", (recipe, oid))
                if "unused_stamps" in unit:
                    db.execute("INSERT OR IGNORE INTO units VALUES(?,?)", (alternate, oid))
            units[path] = (oid, unit)
    with db:
        profile = assemble(db, {p: unit for p, (_, unit) in units.items()})
        # A variant can be included by hundreds of TUs. Load its provenance
        # only on inspection, never on every overview or source request.
        profile["conflicts"] = {k: store.save(db, v) for k, v in profile["conflicts"].items()}
    profile.update(units={p: oid for p, (oid, _) in units.items()}, settings=settings, features=features,
                   files=sorted({k for _, unit in units.values() for k in unit["inputs"]}))
    return profile, failures, reused


def _coverage(path, sha, sources, profiles):
    if not path:
        return []
    try:
        report = json.loads(snapshot.read_regular(Path(path.replace("{sha}", sha))))
    except ValueError as error:
        raise IndexError("coverage_mismatch", "Invalid coverage JSON") from error
    if not isinstance(report, dict) or not isinstance(report.get("tests"), list):
        raise IndexError("coverage_mismatch", "Expected a coverage test list")
    if report.get("sha") != sha:
        raise IndexError("coverage_mismatch", "Test evidence belongs to another revision")
    for row in report["tests"]:
        if not (isinstance(row, dict) and isinstance(row.get("name"), str) and row["name"]
                and isinstance(row.get("profile"), str) and row["profile"] in profiles
                and row.get("path") in profiles[row["profile"]]["files"]
                and row.get("sha256") == sources[row["path"]] and isinstance(row.get("lines"), list)
                and all(type(line) is int and line > 0 for line in row["lines"])):
            raise IndexError("coverage_mismatch", "Test evidence does not match this profile and file")
    return report["tests"]


def _build_one(db, pool, git, refs, sha, cfg, stage, prepare, replace, jobs):
    tree = stage/"tree"
    info, sources = git_snapshot.revision(git, sha, cfg.get("source_roots", ["."]), tree)
    namespace = {str(ROOT/p): {"kind": "file"} for p in sources}
    base = cfg.get("project_root", cfg["repository"])
    profiles, builds, stats = {}, [], []
    for name, spec in cfg["profiles"].items():
        commands = []
        rejected = {}
        try:
            prepared = prepare(spec)
            commands = _commands(spec, base, namespace, prepared[1], prepared[3], prepared[4], sha, rejected)
            macros = set(cfg.get("revision_defines", []))
            profile, errors, reused = _profile(db, pool, stage, prepared, tree, sources,
                                               commands, macros, 2 * jobs)
            errors.update(rejected)
        except (FileNotFoundError, IndexError) as error:
            errors = {"configuration": (getattr(error, "code", "configuration_unavailable"), str(error))}
            profile = dict(parts=[], files=[], units={}, settings={}, conflicts={}, symbols=0, edges=0)
            reused = 0
        done = len(profile["units"])
        state = "failed" if not done else "partial" if errors else "ready"
        total = len(commands) + len(rejected)
        if not total and isinstance(spec, dict) and type(spec.get("expected_units")) is int:
            total = max(0, spec["expected_units"])
        status = dict(name=name, state=state, total=total, done=done, files=len(profile["files"]),
                      context_variants=len(profile.get("context_variants", ())),
                      conflicts=len(profile["conflicts"]), configuration=digest(profile["settings"]))
        if errors:
            status["reason"] = next(iter(errors.values()))[0]
        builds.append(status)
        profile["errors"] = {path: err[0] for path, err in errors.items()}
        profiles[name] = profile
        stats.append(dict(status, reused=reused, errors=errors, symbols=profile["symbols"],
                          edges=profile["edges"], files=len(profile["files"])))
    included = {path for profile in profiles.values() for path in profile["files"]}
    with db:
        snapshots = {}
        for path in sorted(included):
            key = sources[path]
            if not db.execute("SELECT 1 FROM objects WHERE id=?", (key,)).fetchone():
                if store.save(db, snapshot.read_regular(tree/path)) != key:
                    raise IndexError("inconsistent_input", "Git source changed before publication")
            snapshots[path] = key
    try:
        tests = _coverage(cfg.get("coverage"), sha, snapshots, profiles)
        coverage = "available" if cfg.get("coverage") else "not_supplied"
    except FileNotFoundError:
        tests, coverage = [], "missing"
    manifest = dict(profiles=profiles, sources=snapshots, paths=sorted(sources), modules=cfg.get("modules", {}),
                    tests=tests, coverage=coverage)
    info["coverage"] = coverage
    info["profiles"] = builds
    published = store.publish(db, info, manifest, refs, replace=replace)
    return dict(sha=sha, published=published, profiles=stats, files=len(included), coverage=coverage)


def build(database: Path, config: Path, revisions: list[str], *, jobs: int = 2,
          history: bool = False, after: str | None = None, replace: bool = False) -> list[dict]:
    cfg = json.loads(snapshot.read_regular(config))
    if not isinstance(cfg, dict) or not all(cfg.get(key) for key in (
            "project", "repository", "analyzer", "resource_dir", "profiles")):
        raise IndexError("invalid_configuration", "Project, repository, toolchain and profiles are required")
    if not isinstance(cfg["profiles"], dict) or jobs < 1:
        raise IndexError("invalid_configuration", "Use named profiles and at least one worker")
    repository = _trusted_root(Path(cfg["repository"]))
    gitdir = repository/".git" if (repository/".git").exists() else repository
    if database.resolve().is_relative_to(repository):
        raise IndexError("invalid_state_directory", "Store the atlas outside the imported project")
    database.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="codeweave-atlas-") as tmp:
        stage = Path(tmp)
        git = git_snapshot.reader(gitdir, stage/"git")
        refs = git_snapshot.references(git)
        shas = git_snapshot.commits(git, revisions or ["HEAD"], history, after)
        if not shas:
            with store.connect(database, str(cfg["project"]), create=cfg.get("name", repository.name)) as (db, _, _):
                with db:
                    store.update_refs(db, refs)
            return []
        environments = {}

        def prepare(spec):
            # Parallel and serial builds may need mutually exclusive headers.
            # Seal and fingerprint each distinct SDK selection exactly once.
            overrides = spec if isinstance(spec, dict) else {}
            roots = {k: overrides.get(k, cfg.get(k, [])) for k in ("dependency_roots", "toolchain_roots")}
            key = digest(roots)
            if key not in environments:
                folder = stage/key
                folder.mkdir(exist_ok=True)
                environments[key] = _prepare(cfg | roots, folder)
            return environments[key]

        result = []
        with store.connect(database, str(cfg["project"]), create=cfg.get("name", repository.name)) as (db, _, _), \
                ProcessPoolExecutor(jobs, mp_context=multiprocessing.get_context("spawn")) as pool:
            for sha in shas:
                with tempfile.TemporaryDirectory(dir=stage) as directory:
                    try:
                        report = _build_one(db, pool, git, refs, sha, cfg, Path(directory),
                                            prepare, replace, jobs)
                    except IndexError as error:
                        if len(shas) == 1:
                            raise
                        report = dict(sha=sha, published=False, profiles=[], reason=error.code)
                    result.append(report)
        return result
