"""Read-only project atlas for HTTP, CLI, and tool clients."""
from __future__ import annotations

from collections import Counter, defaultdict
from functools import cache
import json
from pathlib import Path
import re
from threading import RLock

from codeweave import atlas_store as store
from codeweave.atlas_graph import Comparison, Snapshot, CALLS, read_part
from codeweave.index import IndexError, MAX_SOURCE_BYTES

OPS = ("versions", "overview", "locate", "neighbors", "sites", "source", "paths", "diff", "impact")
PARAMETERS = ("op", "a", "b", "q", "profile", "view", "focus", "target", "path", "kind",
              "direction", "changes", "edges", "offset", "limit", "line", "depth")
_SHA = re.compile(r"[a-f0-9]{40}(?:[a-f0-9]{24})?")
_CACHE = {}
_LOCK = RLock()
_PAGE_BYTES = 236000  # Leave room inside the 256 KiB project gateway envelope.
_TOOL_BYTES = 12 * 1024


def _size(value):
    return len(json.dumps(value, ensure_ascii=False).encode("utf-8")) + 2


def _number(value, low, high=2**31 - 1):
    if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 10:
        value = int(value)
    if type(value) is not int or not low <= value <= high:
        raise IndexError("invalid_arguments", f"Expected an integer in {low}..{high}")
    return value


def _validate(req):
    if not isinstance(req, dict) or req.get("op") not in OPS or req.keys() - set(PARAMETERS):
        raise IndexError("invalid_arguments", "Unknown atlas operation or field")
    op = req["op"]
    for k, v in req.items():
        if k in ("line", "limit", "offset", "depth"):
            _number(v, 0 if k == "offset" else 1, 150 if k == "limit" else 2**31-1)
        elif not isinstance(v, str) or len(v) > 4096 or "\x00" in v:
            raise IndexError("invalid_arguments", "Expected short text fields")
    if (op != "versions" or "b" in req) and not _SHA.fullmatch(req.get("b", "")):
        raise IndexError("invalid_commit", "Use a complete commit SHA from versions")
    if "a" in req and req["a"] != "empty" and not _SHA.fullmatch(req["a"]):
        raise IndexError("invalid_commit", "Invalid baseline SHA")
    if "edges" in req and not (
        req["edges"] == "0" and op in ("overview", "diff") or
        req["edges"] == "map" and op in ("overview", "diff", "neighbors", "paths", "impact")
    ):
        raise IndexError("invalid_arguments", "Invalid tree option")
    view = req.get("view", "functional")
    if (
        view not in {"functional", "source", "files"}
        or (view == "files" and op not in ("overview", "diff", "sites"))
        or req.get("direction", "both") not in {"in", "out", "both"}
        or req.get("changes", "1") != "1"
    ):
        raise IndexError("invalid_arguments", "Invalid view, filter or direction")
    required = {"source": ["path", "line"], "locate": ["q"], "neighbors": ["focus"],
                "paths": ["focus", "target"], "sites": ["focus", "target"], "diff": ["a"]}
    if any(not req.get(k) for k in required.get(op, [])) or \
            (op == "impact" and not (req.get("focus") or req.get("a"))):
        raise IndexError("invalid_arguments", "Missing operation parameters")


def _versions(db, project, name, req, offset, limit):
    refs = defaultdict(list)
    for ref, sha in db.execute("SELECT name,sha FROM refs ORDER BY name"):
        refs[sha].append(ref)
    term = req.get("q", "").casefold()
    total = 0
    if "b" in req:
        rows = [store.revision(db, req["b"])[0]]
    elif not term:
        total = db.execute("SELECT COUNT(*) FROM catalog").fetchone()[0]
        rows = (json.loads(info) for info, in db.execute(
            "SELECT info FROM catalog ORDER BY stamp DESC, rowid DESC LIMIT ? OFFSET ?", (limit, offset)))
    else:
        rows = (json.loads(info) for info, in db.execute(
            "SELECT info FROM catalog ORDER BY stamp DESC, rowid DESC"))
    versions, room = [], _PAGE_BYTES
    paged = "b" not in req and not term
    for row in rows:
        row.pop("stamp", None)
        row["refs"] = refs[row["sha"]]
        if any(term in field.casefold() for field in (row["sha"], row["subject"], *row["refs"])):
            if (paged or total >= offset) and len(versions) < limit and room > 0:
                room -= _size(row)
                if room >= 0 or not versions:
                    versions.append(row)
            if not paged:
                total += 1
    return dict(project=project, name=name, versions=versions,
                total=total, more=offset+len(versions) < total)


def _source(db, project, req, oid, identity):
    path = req["path"]
    with _LOCK:
        sources = next((snap.sources for k, pair in _CACHE.items() if k[:3] == identity
                        for snap in (pair.a, pair.b) if snap.oid == oid), None)
    key = (sources if sources is not None else store.read(db, oid)["sources"]).get(path)
    if not key:
        raise IndexError("source_not_registered", "This file was not observed at the requested commit")
    data = store.read(db, key, raw=True)
    lines = data.split(b"\n")
    if len(lines) > 1 and not lines[-1]:
        lines.pop()
    line = int(req["line"])
    if line > len(lines):
        raise IndexError("invalid_line", "Line is outside the captured file")
    lo, hi = max(0, line-21), min(len(lines), line+20)
    while len(b"\n".join(lines[lo:hi])) > MAX_SOURCE_BYTES:
        if hi-lo == 1:
            raise IndexError("invalid_line", "Source line exceeds the display budget")
        if line-1-lo > hi-line:
            lo += 1
        else:
            hi -= 1
    return dict(project=project, b=req["b"], path=path, sha256=key, start=lo+1,
                text=b"\n".join(lines[lo:hi]).decode("utf-8", "replace"), total_lines=len(lines))


def _comparison(db, identity, req, b):
    a = req.get("a")
    old = store.revision(db, a)[1] if a and a != "empty" else None
    selected = req.get("profile")
    key = (*identity, old, b, a == "empty", selected)
    with _LOCK:
        if key not in _CACHE:
            # Reuse the immutable side when toggling between one revision and A/B.
            known = {s.oid: s for k, pair in _CACHE.items() if k[:3] == identity and k[-1] == selected
                     for s in (pair.a, pair.b)}
            # Local to this transaction. No database handle survives the pair.
            load = cache(read_part) if old and old not in known and b not in known else read_part
            before = known.get(old) or Snapshot(db, old, selected, load)
            after = before if old == b else known.get(b) or Snapshot(db, b, selected, load)
            result = Comparison(before, after, compare=bool(a), root=a == "empty")
            if len(_CACHE) >= 3:
                _CACHE.pop(next(iter(_CACHE)))
            _CACHE[key] = result
        return _CACHE[key]


def _lookup(pair, text):
    q = text.strip().casefold()
    matches = []
    for key, sym in pair.symbols.items():
        name = sym.name.casefold()
        short = name.rsplit("::", 1)[-1].rsplit("/", 1)[-1]
        if q in name or q in sym.signature.casefold() or (sym.unit and q in (name + " " + sym.unit.casefold())):
            rank = 0 if q == name else 1 if q == short else 2 if short.startswith(q) else 3
            matches.append((rank, name, sym.signature, sym.unit or "", key))
    # Surface distinct overloads before a second TU instance of the same one.
    seen, first, repeated = set(), [], []
    for _, name, signature, unit, key in sorted(matches):
        (repeated if unit and (name, signature) in seen else first).append(key)
        seen.add((name, signature))
    return first + repeated


def _tests(db, snapshot, sha, profile, reached):
    """Only claim tests for lines in the actual definition range of a reached symbol."""
    rows = [row for row in snapshot.tests if row["profile"] == profile]
    if not rows:
        return set()
    by_path = defaultdict(list)
    for key in reached:
        sym = snapshot.symbols[key][profile]
        if sym.span:
            path, begin, end = sym.span
            by_path[path].append((begin, end))
    hits = set()
    for row in rows:
        path = row["path"]
        if path not in by_path:
            continue
        data = store.read(db, snapshot.sources[path], raw=True)
        for start, end in by_path[path]:
            first = data.count(b"\n", 0, start)+1
            last = first + data.count(b"\n", start, end)
            if any(first <= n <= last for n in row["lines"]):
                hits.add((row["name"], profile, sha))
                break
    return hits


def _impact(db, pair, req, *, toward=None):
    focus, depth = req.get("focus"), req.get("depth")
    sides = [(1, req["b"], pair.b)]
    if focus and focus not in pair.b.symbols:
        raise IndexError("symbol_not_found", "Impact requires a symbol in the requested commit")
    if not focus and req.get("a") != "empty":
        sides.append((0, req["a"], pair.a))
    impact, witnesses = {}, ({}, {})
    hits = set()
    for side, sha, snapshot in sides:
        for p in snapshot.profiles:
            if focus:
                starts = [focus] if p in snapshot.symbols[focus] else []
            else:
                starts = [k for k, versions in snapshot.symbols.items()
                          if p in versions and pair.delta[k].get(p) in {"modified", "added", "removed"}]
            if not starts:
                continue
            previous = None if toward is None else toward[side].setdefault(p, {})
            reached = snapshot.walk(starts, p, depth=int(depth) if depth else None, toward=previous)
            witnesses[side][p] = reached
            hits.update(_tests(db, snapshot, sha, p, reached))
            for k, n in reached.items():
                impact[k] = min(n, impact.get(k, n))
    return impact, [dict(name=n, profile=p, sha=s) for n, p, s in sorted(hits)], witnesses


def _sites(pair, req, offset, limit):
    focus, target = req["focus"], req["target"]
    view = req.get("view", "functional")
    # A source file is both a symbol and the group of declarations inside it.
    if view in ("source", "files"):
        tree = pair.hierarchy("source")
        if not tree.leaves.get(focus) or not tree.leaves.get(target):
            raise IndexError("symbol_not_found", "Unknown relation endpoint")
        matches = ((side, edge, profile, sites)
                   for side, _, edge, profile, sites in tree.source_connections({focus}, target=target)
                   if edge[2] == req.get("kind", edge[2]))
    else:
        if focus not in pair.symbols or target not in pair.symbols:
            tree = pair.hierarchy(view)
            left, right = set(tree.leaves.get(focus, ())), set(tree.leaves.get(target, ()))
        else:
            left, right = {focus}, {target}
        if not left or not right:
            raise IndexError("symbol_not_found", "Unknown relation endpoint")
        matches = ((side, edge, profile, sites)
                   for side, snap in enumerate((pair.a, pair.b))
                   for edge, profiles in snap.edges.items()
                   if edge[0] in left and edge[1] in right and edge[2] == req.get("kind", edge[2])
                   for profile, sites in profiles.items())
    items = []
    snapshots = pair.a, pair.b
    for side, (source, dest, kind), profile, sites in matches:
        for at in sites:
            items.append(dict(side="ab"[side], profile=profile, kind=kind, source=source, target=dest,
                              **snapshots[side].anchor(at)))
    items.sort(key=lambda x: ((x["source"], x["target"], x["kind"]) not in pair.changed_edges,
                              x["side"], x["profile"], x["path"], x["line"], x["column"],
                              x["kind"], x["source"], x["target"]))
    return dict(items=items[offset:offset+limit], total=len(items), more=offset+limit < len(items))


def _graph(db, pair, req, offset, limit):
    op, focus = req["op"], req.get("focus")
    whole = req.get("edges") == "map"
    toward = ({}, {}) if whole and op == "impact" and "view" in req else None
    warnings = pair.warnings.copy()
    if op == "impact" and "missing" in (pair.a.coverage, pair.b.coverage):
        warnings.append("coverage_missing")
    result = dict(profiles=pair.profiles, partial=bool(warnings), warnings=warnings)
    if op == "sites":
        return dict(result, **_sites(pair, req, offset, limit))
    tree = None
    related = None
    distance = {}
    name = lambda key: (pair.symbols[key].name.casefold(), key)
    if op in {"overview", "diff"}:
        view = req.get("view", "functional")
        tree = pair.hierarchy("source" if view == "files" else view)
        if focus and focus not in tree.labels:
            raise IndexError("symbol_not_found", "No such group in this view")
        result["trail"] = tree.trail(focus)
        if view == "files" and not focus:
            # Source groups cover declarations; file symbols also cover indexed files with no declarations.
            child_keys = {key for key, (kind, _) in tree.labels.items() if kind == "file"}
            child_keys.update(key for key, symbol in pair.symbols.items() if symbol.kind == "file")
        else:
            child_keys = tree.children.get(focus, ())
        children = [tree.node(k, focus) for k in child_keys]
        result["changes"] = dict(Counter(row["change"] for row in children))
        if op == "diff" or req.get("changes"):
            children = [row for row in children if row["change"] != "unchanged"]
        def tree_order(row):
            # Source files with indexed symbols expand too, but belong with the other files.
            group = row["kind"] == "directory" if view in ("source", "files") else row["expandable"]
            return not group, row["name"].casefold(), row.get("unit", ""), row["id"]

        children.sort(key=tree_order)
        keys = [row["id"] for row in children]
    elif op == "locate":
        keys = _lookup(pair, req["q"])
        result["exact_total"] = sum(pair.symbols[k].name == req["q"] for k in keys)
        related = set()
    elif op == "neighbors":
        if focus not in pair.symbols:
            raise IndexError("symbol_not_found", "No such symbol")
        direction = req.get("direction", "both")
        related = {k for k in pair.edges if (k[0] == focus and direction != "in")
                   or (k[1] == focus and direction != "out")}
        changed = {v for k in related if k in pair.changed_edges for v in k[:2]}
        keys = sorted({v for k in related for v in k[:2]} - {focus},
                      key=lambda k: (k not in changed, name(k)))
        keys.insert(0, focus)
        result["definitions"] = {}
        for side, snapshot in (("a", pair.a), ("b", pair.b)):
            locations = []
            room = 24000
            for loc in snapshot.definitions(db, focus):
                room -= _size(loc)
                if room < 0:
                    result["partial"] = True
                    warnings.append("definitions_truncated")
                    break
                locations.append(loc)
            if locations:
                result["definitions"][side] = locations
    elif op == "paths":
        keys, profiles = pair.shortest(focus, req["target"])
        result.update(path=keys, path_profiles=profiles)
        links = set(zip(keys, keys[1:]))
        related = {k for k in pair.b.edges if k[:2] in links and k[2] in CALLS
                   and set(profiles).intersection(pair.b.edges[k])}
    else:
        distance, tests, witnesses = _impact(db, pair, req, toward=toward)
        result["coverage"] = {"b": pair.b.coverage}
        if not focus and req["a"] != "empty":
            result["coverage"]["a"] = pair.a.coverage
        result["tests"] = tests[:limit]
        result["test_total"] = len(tests)
        if len(tests) > limit:
            warnings.append("tests_truncated")
            result["partial"] = True
        keys = sorted(distance, key=lambda k: (distance[k], name(k)))
    page = keys if whole else keys[offset:offset+limit]
    if op == "neighbors" and offset and page:
        page = [focus, *page]
    hierarchy = pair.hierarchy(req["view"]) if "view" in req and (
        op in ("neighbors", "locate") or toward is not None
    ) else None
    impact_paths = hierarchy.impact_paths(witnesses, toward) if toward is not None else None
    room, nodes = _PAGE_BYTES - _size(result), []
    for i, key in enumerate(page):
        row = children[offset+i] if tree else pair.node(key)
        if impact_paths is not None:
            row["impact_paths"] = impact_paths[key]
        elif hierarchy:
            row["trail"] = hierarchy.trail(hierarchy.parent[key])
        if distance:
            row["distance"] = distance[key]
        if not whole:
            room -= _size(row)
            if room < 0 and nodes and not (op == "neighbors" and offset and i == 1):
                break
        nodes.append(row)
    selected = {row["id"] for row in nodes}
    step = len(nodes) - int(op == "neighbors" and offset > 0 and bool(nodes))
    result.update(nodes=nodes, edges=[], total=len(keys), more=offset+step < len(keys))
    if req.get("edges") == "0":
        return result

    def connections():
        candidates = pair.edges if related is None else related
        visible = (k for k in candidates if k[0] in selected and k[1] in selected)
        for key in sorted(visible, key=lambda k: (k not in pair.changed_edges, k)):
            allowed = None
            if op == "paths":
                allowed = profiles, profiles
            if op == "impact":
                allowed = [{p for p, seen in side.items() if key[0] in seen and key[1] in seen
                            and p not in snap.conflicts.get(key[0], ()) and p not in snap.conflicts.get(key[1], ())}
                           for side, snap in zip(witnesses, (pair.a, pair.b))]
            edge = pair.edge(key, allowed)
            if edge:
                yield edge
    # Avoid returning a dense all-to-all subgraph when a client requests a
    # very large page. Every omitted edge can still be queried via neighbors.
    links = tree.relations(selected, focus) if tree else connections()
    if whole:
        result["edges"] = list(links)
        return result
    budget = _PAGE_BYTES - _size(result)
    for edge in links:
        budget -= _size(edge)
        if budget < 0:
            warnings.append("edges_truncated")
            result["partial"] = True
            break
        result["edges"].append(edge)
    return result


def _map_chunk(db, pair, req, offset, limit):
    """Compute relationships for the whole layer before splitting the wire response."""
    key = {k: v for k, v in req.items() if k != "offset"}
    saved = next((m for m in (pair.layer_map, pair.single_chunk_map) if m and m[0] == key), None)
    if not saved:
        info = _graph(db, pair, key, 0, limit)
        nodes, edges = info.pop("nodes"), info.pop("edges")
        info.update(edge_total=len(edges), snapshots=[pair.a.oid, pair.b.oid])
        # Most rows share the same build configurations, often dozens of names.
        if nodes or edges:
            groups = Counter(tuple(item["profiles"]) for item in nodes + edges)
            info["common_profiles"] = list(groups.most_common(1)[0][0])
        saved = key, info, nodes, edges
    _, info, nodes, edges = saved
    result = dict(info, nodes=[], edges=[])
    room = _PAGE_BYTES - _size(result)
    cursor = offset
    end = len(nodes) + len(edges)
    while cursor < end and len(result["nodes"]) < limit:
        is_node = cursor < len(nodes)
        item = nodes[cursor] if is_node else edges[cursor-len(nodes)]
        if item["profiles"] == info["common_profiles"]:
            item = dict(item, profiles=None)
        room -= _size(item)
        if room < 0:
            if cursor == offset:
                raise IndexError("invalid_arguments", "Map record exceeds the display budget")
            break
        result["nodes" if is_node else "edges"].append(item)
        cursor += 1
    result["more"] = cursor < end
    if cursor < end:
        # A single-chunk focus query should not evict the full layer.
        pair.layer_map = saved
        result["next_offset"] = cursor
    elif not offset:
        pair.single_chunk_map = saved
    return result


def query(database: Path, request: dict, *, project: str | None = None) -> dict:
    _validate(request)
    op = request["op"]
    offset, limit = int(request.get("offset", 0)), int(request.get("limit", 60))
    with store.connect(database, project) as (db, project, name):
        if op == "versions":
            return _versions(db, project, name, request, offset, limit)
        info, oid = store.revision(db, request["b"])
        if request.get("a") == "empty" and info["parents"]:
            raise IndexError("invalid_commit", "An empty base is valid only for a root commit")
        stat = database.stat()
        identity = (stat.st_dev, stat.st_ino, project)
        if op == "source":
            return _source(db, project, request, oid, identity)
        pair = _comparison(db, identity, request, oid)
        read = _map_chunk if request.get("edges") == "map" else _graph
        payload = read(db, pair, request, offset, limit)
        return dict(project=project, a=request.get("a"), b=request["b"], **payload)


def query_tool(database: Path, request: dict, *, project: str | None = None) -> dict:
    """A short page from the same pinned graph, suitable for an agent context."""
    _validate(request)
    if request.get("edges") == "map":
        raise IndexError("invalid_arguments", "Full map is for the interactive view")
    if request["op"] != "source":
        request = dict(request, limit=min(int(request.get("limit", 8)), 12))
    result = query(database, request, project=project)
    if request["op"] == "diff":
        # Keep the web layout intact. A tool diff only needs changed relations.
        result["edges"] = [e for e in result["edges"] if e["change"] != "unchanged"]
    if result.get("more"):
        offset = int(request.get("offset", 0))
        rows = result.get("nodes") or result.get("items") or result.get("versions")
        step = len(rows) - int(request["op"] == "neighbors" and offset > 0)
        result["next_offset"] = offset + step
    # Hundreds of repeated per-profile labels crowd out the actual answer.
    warnings = result.get("warnings", [])
    grouped = Counter(w.rsplit(":", 1)[1] for w in warnings if ":" in w)
    repeated = len(grouped) < sum(grouped.values())
    if request["op"] == "source" or (not repeated and _size(result) <= _TOOL_BYTES):
        return result

    result["brief"] = True
    if "versions" in result:
        for row in result["versions"]:
            profiles = row["profiles"]
            row["states"] = dict(Counter(p["state"] for p in profiles))
            if request.get("b"):
                row["profiles"] = [{k: p[k] for k in ("name", "state", "done", "total", "conflicts")}
                                   for p in profiles]
            else:
                del row["profiles"]
        return result

    # Keep identity, observed locations and changes. The caller can request
    # a named profile or individual sites instead of receiving a dense graph.
    if not request.get("profile"):
        result["profile_count"] = len(result.pop("profiles"))
        if grouped:
            result["warning_counts"] = dict(grouped)
            result["warnings"] = [w for w in result["warnings"] if ":" not in w]
        for row in result.get("nodes", []):
            row["profile_count"] = len(row.pop("profiles"))
            if "profile_changes" in row:
                row["change_counts"] = dict(Counter(row.pop("profile_changes").values()))
        for side, definitions in result.get("definitions", {}).items():
            if len(definitions) > 2:
                result["definitions"][side] = definitions[:2]
                result["warnings"].append("definitions_truncated")
                result["partial"] = True
    if "edges" not in result and _size(result) <= _TOOL_BYTES:
        return result
    edges = result.pop("edges", [])
    result["edges"] = []
    room = _TOOL_BYTES - _size(result) - 32
    for edge in edges:
        if not request.get("profile"):
            edge["profile_count"] = len(edge.pop("profiles"))
            for field in ("added_profiles", "removed_profiles"):
                edge[field + "_count"] = len(edge.pop(field))
        room -= _size(edge)
        if room < 0:
            result["warnings"].append("edges_truncated")
            result["partial"] = True
            break
        result["edges"].append(edge)
    if _size(result) > _TOOL_BYTES and request["limit"] > 1:
        return query_tool(database, dict(request, limit=request["limit"] // 2), project=project)
    return result
