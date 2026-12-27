"""Private per-project atlas. Only the final small catalog update publishes a build."""
from __future__ import annotations

from contextlib import contextmanager
import json
from pathlib import Path
import sqlite3
import zlib

from codeweave.index import IndexError, _json, _sha256

_SCHEMA = """
CREATE TABLE IF NOT EXISTS atlas(project TEXT PRIMARY KEY, name TEXT, format INTEGER);
CREATE TABLE IF NOT EXISTS objects(id TEXT PRIMARY KEY, data BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS units(recipe TEXT, id TEXT, PRIMARY KEY(recipe,id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS revisions(sha TEXT, id TEXT, built TEXT DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(sha,id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS catalog(sha TEXT PRIMARY KEY, stamp INTEGER, info TEXT, id TEXT);
CREATE TABLE IF NOT EXISTS refs(name TEXT PRIMARY KEY, sha TEXT);
"""


@contextmanager
def connect(database: Path, project: str | None = None, *, create: str | None = None):
    if create is None and not database.is_file():
        raise IndexError("database_not_found", "No atlas is available for this project")
    uri = database.absolute().as_uri() + ("?mode=ro" if create is None else "?mode=rwc")
    try:
        db = sqlite3.connect(uri, uri=True, timeout=20)
        try:
            db.execute("PRAGMA trusted_schema = OFF")
            if create is not None:
                if not project:
                    raise IndexError("invalid_project", "A project ID is required")
                existing = {r[0] for r in db.execute("SELECT name FROM sqlite_master")}
                if existing and "atlas" not in existing:
                    raise IndexError("schema_incompatible", "Select a separate atlas database")
                db.executescript(_SCHEMA)
                with db:
                    db.execute("BEGIN IMMEDIATE")
                    if not db.execute("SELECT 1 FROM atlas").fetchone():
                        db.execute("INSERT INTO atlas VALUES(?,?,1)", (project, create))
            else:
                db.execute("BEGIN")
            row = db.execute("SELECT project,name,format FROM atlas").fetchone()
            if not row or row[2] != 1:
                raise IndexError("schema_incompatible", "This atlas format is unsupported")
            if project is not None and row[0] != str(project):
                raise IndexError("project_mismatch", "This project has no matching atlas")
            yield db, row[0], row[1]
        finally:
            db.close()
    except sqlite3.Error as error:
        raise IndexError("database_error", "The atlas could not be opened or read") from error


def pack(value: dict | bytes) -> tuple[str, bytes]:
    data = value if isinstance(value, bytes) else _json(value).encode()
    return _sha256(data), zlib.compress(data, 2)


def save(db, value: dict | bytes) -> str:
    oid, data = pack(value)
    db.execute("INSERT OR IGNORE INTO objects VALUES(?,?)", (oid, data))
    return oid


def read(db, oid: str, *, raw=False):
    row = db.execute("SELECT data FROM objects WHERE id=?", (oid,)).fetchone()
    try:
        if row:
            data = zlib.decompress(row[0])
            if _sha256(data) == oid:
                return data if raw else json.loads(data)
    except (ValueError, zlib.error, TypeError):
        pass
    raise IndexError("source_integrity_error", "Atlas object is missing or inconsistent")


def cached(db, recipe: str, sources: dict) -> tuple[str, dict] | None:
    for oid, in db.execute("SELECT id FROM units WHERE recipe=?", (recipe,)):
        unit = read(db, oid)
        if all(sources.get(path) == digest for path, digest in unit["inputs"].items()):
            return oid, unit
    return None


def revision(db, sha: str) -> tuple[dict, str]:
    row = db.execute("SELECT info,id FROM catalog WHERE sha=?", (sha,)).fetchone()
    if not row:
        raise IndexError("index_not_found", "No atlas has been built for this commit")
    return json.loads(row[0]), row[1]


def update_refs(db, refs):
    db.execute("DELETE FROM refs")
    db.executemany("INSERT INTO refs VALUES(?,?)", refs.items())


def publish(db, info: dict, manifest: dict, refs: dict, *, replace=False) -> bool:
    """Keep a usable snapshot when a background refresh loses coverage."""
    sha = info["sha"]
    with db:
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute("SELECT info,id FROM catalog WHERE sha=?", (sha,)).fetchone()
        if previous and not replace:
            new = {p["name"]: p for p in info["profiles"]}
            published = read(db, previous[1])["profiles"]
            for old in json.loads(previous[0])["profiles"]:
                name = old["name"]
                if not old["done"]:
                    continue
                if name not in new or old["state"] == "ready" and new[name]["state"] != "ready":
                    return False
                # Equal counts can hide a different successful set of source files.
                if published[name]["units"].keys() - manifest["profiles"][name]["units"].keys():
                    return False
        oid = save(db, manifest)
        db.execute("INSERT OR IGNORE INTO revisions(sha,id) VALUES(?,?)", (sha, oid))
        db.execute("INSERT OR REPLACE INTO catalog VALUES(?,?,?,?)",
                   (sha, info["stamp"], _json(info), oid))
        update_refs(db, refs)
    return True
