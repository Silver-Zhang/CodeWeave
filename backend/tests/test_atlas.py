"""End-to-end version atlas using two authored Git commits and real Clang facts."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

from fastapi.testclient import TestClient
import pytest

from codeweave import atlas_store as store
from codeweave.app import create_app
from codeweave.atlas import query
from codeweave.atlas_build import build
from codeweave.atlas_graph import file_id
from codeweave.index import IndexError


HEADER = """#pragma once
namespace lab {
struct Meter { virtual int measure(int x) { return x; } };
struct Sensor : Meter { int gain = 3; int measure(int x) override { return gain*x; } };
}
"""
MODEL = """#include "model.hpp"
namespace lab {
int scale(int x) { return 2*x; }
double scale(double x) { return 2*x; }
int sample(int x) {
#ifdef PARALLEL
    return scale(x);
#else
    return x;
#endif
}
int report(int x) { return sample(x) + sample(x); }
int run(int x) { return report(x); }
int via(Meter &m, int x) { return m.measure(x); }
int indirect(int (*fn)(int)) { return fn(3); }
int finish() { return 5; }
int middle() {
#ifdef PARALLEL
    return finish();
#else
    return 0;
#endif
}
int start() {
#ifdef PARALLEL
    return 0;
#else
    return middle();
#endif
}
int loop(int n) { return n ? loop(n-1) : 0; }
}
"""
EDIT = "// Shift all physical anchors.\n" + MODEL.replace(
    "    return x;", "    return scale(x);").replace("sample(x) + sample(x)", "sample(x)")


def git(root, *args):
    return subprocess.check_output(["git", "-c", "user.email=example@example.invalid",
                                    "-c", "user.name=Test", "-c", "core.hooksPath=/dev/null",
                                    "-C", str(root), *args], env={"PATH": "/usr/bin:/bin",
                                    "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"},
                                   text=True).strip()


def commit(root, subject):
    git(root, "add", ".")
    git(root, "commit", "-qm", subject)
    return git(root, "rev-parse", "HEAD")


def setup_project(tmp):
    project = tmp/"fixture"
    project.mkdir()
    git(project, "init", "-q", "-b", "main")
    (project/"model.cpp").write_text(MODEL)
    (project/"model.hpp").write_text(HEADER)
    (project/"other.cpp").write_text("int stable() { return 7; }\n")
    a = commit(project, "original")
    git(project, "tag", "initial")
    (project/"model.cpp").write_text(EDIT)
    b = commit(project, "revised")
    config = tmp/"atlas.json"
    profiles = {}
    for name, flags in (("serial", []), ("parallel", ["-DPARALLEL"])):
        commands = [{"directory": str(project), "file": name,
                     "arguments": ["clang++", "-std=c++17", *flags, "-c", name]}
                    for name in ("model.cpp", "other.cpp")]
        path = tmp/(name+".json")
        path.write_text(json.dumps(commands))
        profiles[name] = str(path)
    cfg = dict(repository=str(project), project="42", name="Workshop", profiles=profiles,
               analyzer=os.environ["CODEWEAVE_ANALYZER"], resource_dir=os.environ["CODEWEAVE_RESOURCE_DIR"],
               coverage=str(tmp/"{sha}.json"), modules={"Model": ["model.*"], "Other": ["*"]})
    config.write_text(json.dumps(cfg))
    for sha, body in ((a, MODEL), (b, EDIT)):
        test = dict(name="drive", path="model.cpp", profile="serial",
                    sha256=hashlib.sha256(body.encode()).hexdigest(),
                    lines=[next(n for n, line in enumerate(body.splitlines(), 1) if "int run(" in line)])
        (tmp/(sha+".json")).write_text(json.dumps(dict(sha=sha, tests=[test])))
    return project, tmp/"atlas.db", config, a, b


@pytest.fixture(scope="module")
def atlas(tmp_path_factory):
    project, db, config, a, b = setup_project(tmp_path_factory.mktemp("atlas"))
    (project/"model.cpp").write_text("unsaved work must not enter a revision\n")
    dirty = git(project, "status", "--porcelain")
    reports = build(db, config, ["main"], jobs=2, history=True)
    assert [r["sha"] for r in reports] == [a, b]
    assert all(profile["done"] == 2 for r in reports for profile in r["profiles"])
    assert all(p["reused"] == 1 for p in reports[1]["profiles"])
    assert git(project, "status", "--porcelain") == dirty
    return db, a, b


def find(db, sha, name, **fields):
    nodes = query(db, dict(op="locate", b=sha, q=name, **fields))["nodes"]
    return [row for row in nodes if row["name"] == name]


def uid(db, sha, name):
    return find(db, sha, "lab::"+name)[0]["id"]


def test_pinned_versions_and_root(atlas):
    db, a, b = atlas
    result = query(db, {"op": "versions", "limit": "1"})
    assert result["total"] == 2 and result["more"]
    assert result["versions"][0]["sha"] == b
    old = query(db, {"op": "versions", "q": "tags/initial"})["versions"]
    assert old[0]["sha"] == a and not old[0]["parents"]
    assert query(db, dict(op="versions", b=a))["total"] == 1
    assert query(db, dict(op="diff", a="empty", b=a))["changes"] == {"added": 2}
    with pytest.raises(IndexError, match="root commit"):
        query(db, dict(op="diff", a="empty", b=b))
    with pytest.raises(IndexError, match="matching atlas"):
        query(db, dict(op="versions"), project="43")


def test_symbol_identity_and_bounded_evidence(atlas):
    db, a, b = atlas
    overloads = find(db, b, "lab::scale", a=a)
    assert len({n["signature"] for n in overloads}) == len({n["id"] for n in overloads}) == 2
    assert {n["change"] for n in overloads} == {"unchanged"}
    assert all(n["before"]["line"]+1 == n["after"]["line"] for n in overloads)
    for sha, original in ((a, MODEL), (b, EDIT)):
        source = query(db, dict(op="source", b=sha, path="model.cpp", line=1))
        assert source["sha256"] == hashlib.sha256(original.encode()).hexdigest()
        assert source["start"] == 1 and original.startswith(source["text"])
        assert "unsaved" not in source["text"]
    with pytest.raises(IndexError, match="not observed"):
        query(db, dict(op="source", b=b, path="../fixture/model.cpp", line=1))


def test_call_counts_and_profile_delta(atlas):
    db, a, b = atlas
    sample, report = (uid(db, b, n) for n in ("sample", "report"))
    result = query(db, dict(op="neighbors", a=a, b=b, focus=sample))
    # The changed line is in the inactive #else branch for parallel builds.
    assert result["nodes"][0]["profile_changes"] == {"serial": "modified", "parallel": "unchanged"}
    edge = next(e for e in result["edges"] if e["source"] == report)
    assert (edge["before_count"], edge["after_count"], edge["change"]) == (2, 1, "modified")
    scales = {sym["id"] for sym in find(db, b, "lab::scale")}
    target = next(e for e in result["edges"] if e["target"] in scales)
    assert target["added_profiles"] == ["serial"] and target["change"] == "modified"
    result = query(db, dict(op="sites", a=a, b=b, focus=report, target=sample, kind="direct"))
    assert result["total"] == 6
    assert len({x["column"] for x in result["items"] if x["side"] == "a"}) == 2
    assert all(s["profile"] in {"serial", "parallel"} for s in result["items"])
    assert query(db, dict(op="sites", b=b, focus=report, target=sample, profile="serial"))["total"] == 1
    assert query(db, dict(op="diff", a=b, b=b))["total"] == 0


def test_paths_and_reverse_impact_do_not_cross_profiles(atlas):
    db, _, b = atlas
    start, mid, end, sample, run = (uid(db, b, n) for n in ("start", "middle", "finish", "sample", "run"))
    def route(u, v):
        return query(db, dict(op="paths", b=b, focus=u, target=v))
    assert route(start, mid)["path_profiles"] == ["serial"]
    assert route(mid, end)["path_profiles"] == ["parallel"]
    assert not route(start, end)["path"]
    reverse = query(db, dict(op="impact", b=b, focus=end))
    assert {n["id"] for n in reverse["nodes"]} == {end, mid}
    report = uid(db, b, "report")
    assert route(run, sample)["path"] == [run, report, sample]
    reverse = query(db, dict(op="impact", b=b, focus=sample))
    assert reverse["tests"] == [dict(name="drive", profile="serial", sha=b)]
    assert next(n["distance"] for n in reverse["nodes"] if n["id"] == run) == 2
    assert not query(db, dict(op="impact", b=b, focus=sample, depth=1))["tests"]
    for view in ("source", "functional"):
        mapped = query(db, dict(op="impact", b=b, focus=sample, view=view, edges="map"))
        caller = next(n for n in mapped["nodes"] if n["id"] == run)
        trail = find(db, b, "lab::run", view=view)[0]["trail"]
        assert caller["impact_paths"] == [
            dict(side="b", distance=2, trail=[p["id"] for p in trail], profile="parallel", toward=report)]
    assert all("impact_paths" not in n for n in reverse["nodes"])
    loop = uid(db, b, "loop")
    assert query(db, dict(op="impact", b=b, focus=loop))["total"] == 1
    assert find(db, b, "lab::indirect")[0]["unknown"] == 2
    assert "virtual" in {e["kind"] for e in query(db, dict(op="neighbors", b=b, focus=uid(db, b, "via")))["edges"]}


def test_impact_map_keeps_the_profile_needed_to_continue_a_witness(tmp_path):
    database = tmp_path / "witness.db"
    sha = "a" * 40
    path = "calls.cpp"
    names = ("seed", "middle", "caller", "bridge", "unreachable")
    configurations = {
        "fast": [("middle", "seed"), ("unreachable", "caller")],
        "slow": [("caller", "middle"), ("middle", "bridge"), ("bridge", "seed")],
    }
    with store.connect(database, "42", create="Witness") as (db, _, _):
        with db:
            source = store.save(db, b"// call evidence\n")
            symbols = [[name, name, "function", name, None, [path, line, 1], None, name, None, None]
                       for line, name in enumerate(names, 1)]
            profiles = {}
            for profile, calls in configurations.items():
                edges = [[origin, target, "direct", [path, names.index(origin) + 1, 2, target, []]]
                         for origin, target in calls]
                part = store.save(db, dict(symbols=symbols, edges=edges, unresolved=[]))
                profiles[profile] = dict(files=[path], parts=[part], settings={}, errors={}, conflicts={}, units={})
        ready = [dict(name=p, state="ready", done=1, total=1, conflicts=0) for p in profiles]
        assert store.publish(db, dict(sha=sha, parents=[], stamp=1, subject="Witness", profiles=ready),
                             dict(sources={path: source}, modules={}, profiles=profiles), {})

    spec = dict(op="impact", b=sha, focus="seed", view="source")
    result = query(database, dict(spec, edges="map"))
    paths = {row["id"]: row["impact_paths"] for row in result["nodes"]}
    assert set(paths) == {"seed", "bridge", "middle", "caller"}
    assert [(step["profile"], step["distance"], step["toward"]) for step in paths["middle"]] == [
        ("fast", 1, "seed"), ("slow", 2, "bridge")]
    profile = "slow"
    key = "caller"
    for expected in ("middle", "bridge", "seed", None):
        step = next(step for step in paths[key] if (step["side"], step["profile"]) == ("b", profile))
        assert step.get("toward") == expected
        key = expected
    assert all("impact_paths" not in row for row in query(database, spec)["nodes"])


def test_navigation_and_sites(atlas):
    db, a, b = atlas
    result = query(db, dict(op="overview", b=b, a=a, changes="1"))
    assert [n["name"] for n in result["nodes"]] == ["Model"]
    child = query(db, dict(op="overview", b=b, focus=result["nodes"][0]["id"]))
    assert child["trail"][0]["name"] == "Model"
    assert any(n["kind"] == "namespace" for n in child["nodes"])
    tree = query(db, dict(op="overview", b=b, view="source"))
    link = next(e for e in tree["edges"] if e["kind"] == "include")
    sites = query(db, dict(op="sites", view="source", b=b, focus=link["source"],
                           target=link["target"], kind=link["kind"]))
    assert sites["total"] == 2
    assert all(s["path"] == "model.cpp" and s["line"] == 2 for s in sites["items"])


@pytest.mark.parametrize("op,view", [("overview", "source"), ("diff", "functional")])
def test_tree_returns_the_same_hierarchy_without_connections(atlas, op, view, monkeypatch):
    from codeweave.atlas_graph import Hierarchy
    db, a, b = atlas
    args = dict(op=op, view=view, a=a, b=b)
    graph = query(db, args)
    monkeypatch.setattr(Hierarchy, "relations", lambda *_: pytest.fail("Tree requested graph connections"))
    tree = query(db, dict(args, edges="0"))
    assert tree == dict(graph, edges=[])
    group = next(row for row in tree["nodes"] if row["expandable"])
    children = query(db, dict(args, focus=group["id"], edges="0", limit=1))
    assert children["trail"][-1]["id"] == group["id"] and not children["edges"]
    with pytest.raises(IndexError, match="Invalid"):
        query(db, dict(op="neighbors", focus=uid(db, b, "report"), b=b, edges="0"))


def unpack_map(page):
    for row in page["nodes"] + page["edges"]:
        if row["profiles"] is None:
            row["profiles"] = page["common_profiles"]


def test_map_keeps_links_between_chunks_and_resumes_edge_only_chunks(atlas, monkeypatch):
    from codeweave import atlas as api
    db, a, b = atlas
    args = dict(op="overview", view="source", a=a, b=b)
    expected = query(db, args)
    assert any(e["source"] != e["target"] for e in expected["edges"])
    monkeypatch.setattr(api, "_PAGE_BYTES", 1500)
    nodes, edges, offset = [], [], 0
    while True:
        page = query(db, dict(args, edges="map", limit=1, offset=offset))
        assert len(page["nodes"]) <= 1 and "edges_truncated" not in page["warnings"]
        if not offset:
            assert page["nodes"][0]["profiles"] is None
        unpack_map(page)
        nodes.extend(page["nodes"])
        edges.extend(page["edges"])
        if not page["more"]:
            break
        assert page["next_offset"] > offset
        offset = page["next_offset"]
    assert nodes == expected["nodes"] and edges == expected["edges"]
    assert len(nodes) == page["total"] and not page["nodes"]
    with pytest.raises(IndexError):
        api.query_tool(db, dict(args, edges="map"))


def test_small_focus_does_not_evict_an_in_progress_map(atlas):
    from unittest.mock import patch
    from codeweave import atlas as api
    db, a, b = atlas
    focus = uid(db, b, "sample")
    args = dict(op="overview", view="files", a=a, b=b, edges="map", limit=1)
    with patch.object(api, "_graph", wraps=api._graph) as build_graph:
        first = query(db, args)
        nearby = dict(op="neighbors", a=a, b=b, focus=focus, edges="map")
        assert not query(db, nearby)["more"]
        query(db, dict(args, offset=first["next_offset"]))
        query(db, nearby)
        assert build_graph.call_count == 2


def test_map_pages_match_a_single_read_for_graph_operations(atlas):
    db, a, b = atlas
    sample = uid(db, b, "sample")
    for req in [dict(op="diff", a=a), dict(op="neighbors", focus=sample),
                dict(op="paths", focus=uid(db, b, "run"), target=sample),
                dict(op="impact", focus=sample)]:
        expected = query(db, dict(req, b=b))
        nodes, edges = [], []
        while True:
            page = query(db, dict(req, edges="map", b=b, limit=1, offset=len(nodes)+len(edges)))
            unpack_map(page)
            nodes.extend(page["nodes"])
            edges.extend(page["edges"])
            if not page["more"]:
                break
        assert nodes == expected["nodes"] and edges == expected["edges"]


def test_same_read_model_http_and_cli(atlas):
    db, a, b = atlas
    req = dict(op="locate", q="lab::report", b=b, a=a)
    answer = query(db, req)
    assert answer["exact_total"] == 1 and "trail" not in answer["nodes"][0]
    matches = query(db, dict(req, q="lab::scale", view="source", limit=1))
    assert matches["exact_total"] == 2 and matches["nodes"][0]["trail"][-1]["name"] == "model.cpp"
    assert query(db, dict(req, q="report"))["exact_total"] == 0
    client = TestClient(create_app(atlas=db), base_url="http://127.0.0.1")
    assert client.get("/api/atlas", params=req).json() == answer
    assert client.get("/api/atlas?op=versions&op=source").status_code == 400
    assert client.get("/api/atlas?op=versions&b="+"0"*40).status_code == 404
    assert client.get("/api/atlas?op=versions&database=secret").status_code == 400
    assert client.get("/api/atlas?op=versions", headers={"Origin": "https://example.invalid"}).status_code == 403
    out = subprocess.check_output([sys.executable, "-m", "codeweave", "atlas", "query", "--database",
                                   str(db), "--request", json.dumps(req)])
    assert json.loads(out) == answer


def test_incomplete_build_and_cache_invalidation(tmp_path):
    project, db, config, a, b = setup_project(tmp_path)
    settings = json.loads(config.read_bytes())
    settings.pop("coverage")
    settings["profiles"].pop("parallel")
    config.write_text(json.dumps(settings))
    first, hot = (build(db, config, ["main"])[0] for _ in range(2))
    assert first["profiles"][0]["reused"] == 0
    assert hot["profiles"][0]["reused"] == 2
    previous = query(db, {"op": "overview", "b": b})
    (project/"model.hpp").write_text(HEADER.replace("gain = 3", "gain = 4"))
    changed = commit(project, "header")
    result = build(db, config, ["HEAD"])[0]
    assert result["profiles"][0]["reused"] == 1
    (project/"new.hpp").write_text("// a new possible include\n")
    added = commit(project, "new header")
    assert build(db, config, ["HEAD"])[0]["profiles"][0]["reused"] == 0
    (project/"model.hpp").write_text("#error not available\n")
    broken = commit(project, "incomplete")
    status = build(db, config, ["HEAD"])[0]
    assert status["profiles"][0]["state"] == "partial" and status["profiles"][0]["done"] == 1
    partial = query(db, dict(op="locate", a=added, b=broken, q="lab::sample"))
    assert partial["partial"] and partial["nodes"][0]["change"] == "unknown"
    assert find(db, broken, "stable")[0]["change"] == "unchanged"
    assert query(db, {"op": "overview", "b": b}) == previous
    commands = Path(settings["profiles"]["serial"])
    raw = json.loads(commands.read_bytes())
    raw[0]["arguments"].insert(1, "-DNEW_SETTING")
    commands.write_text(json.dumps(raw))
    different = build(db, config, [changed])[0]["profiles"][0]
    assert different["reused"] == 1
    assert "serial:configuration_changed" in query(db, dict(op="diff", a=b, b=changed))["warnings"]
    commands.write_text("[]")
    assert not build(db, config, [b])[0]["published"]
    assert query(db, {"op": "overview", "b": b}) == previous


def test_conflict_and_project_boundary(tmp_path):
    project, db, config, _, _ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"] = {"serial": cfg["profiles"]["serial"]}
    config.write_text(json.dumps(cfg))
    (project/"common.hpp").write_text("inline int shared() { return VALUE; }\n")
    for f, value in [("model.cpp", 1), ("other.cpp", 2)]:
        (project/f).write_text(f'#define VALUE {value}\n#include "common.hpp"\n')
    head = commit(project, "Two TU definitions")
    report = build(db, config, ["HEAD"])[0]
    assert report["profiles"][0]["conflicts"] == 1
    assert report["profiles"][0]["context_variants"] == 1
    symbol = find(db, head, "shared")[0]
    assert symbol["conflict"] and symbol["context_variant"]
    assert query(db, dict(op="overview", b=head))["warnings"] == ["serial:context_variants"]
    evidence = query(db, dict(op="neighbors", b=head, focus=symbol["id"]))["definitions"]["b"]
    assert len({r["variant"] for r in evidence}) == 2 and len({r["line"] for r in evidence}) == 1
    with store.connect(db) as (c, _, _):
        layer = store.read(c, store.revision(c, head)[1])["profiles"]["serial"]
        variants = store.read(c, layer["conflicts"][symbol["id"]])
        assert {tuple(v["units"]) for v in variants} == {("model.cpp",), ("other.cpp",)}
    assert query(db, dict(op="diff", a=head, b=head))["total"] == 0
    with pytest.raises(IndexError, match="outside"):
        build(project/"internal.db", config, ["main"])
    assert not (project/"internal.db").exists()


def test_stale_test_evidence_cannot_publish(tmp_path):
    _, db, config, a, b = setup_project(tmp_path)
    (tmp_path/(b+".json")).write_text((tmp_path/(a+".json")).read_text())
    with pytest.raises(IndexError, match="another revision"):
        build(db, config, [b])
    assert not query(db, dict(op="versions"))["versions"]


def test_real_mcp_round_trip(atlas):
    import anyio
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    db, a, b = atlas

    async def check():
        params = StdioServerParameters(command=sys.executable, args=[
            "-m", "codeweave", "atlas", "mcp", "--database", str(db)],
            env={"PYTHONPATH": str(Path(__file__).resolve().parents[1])})
        async with stdio_client(params) as (reader, writer):
            async with ClientSession(reader, writer) as client:
                await client.initialize()
                tool, = (await client.list_tools()).tools
                assert tool.name == "code_map" and tool.annotations.readOnlyHint
                invalid = await client.call_tool(tool.name, {"op": "overview", "b": "missing"})
                assert invalid.isError
                request = dict(op="locate", a=a, b=b, q="lab::report", limit=8)
                answer = await client.call_tool(tool.name, request)
                assert json.loads(answer.content[0].text) == query(db, request)

    anyio.run(check)


def test_ambiguous_definitions_do_not_prove_a_call_path(tmp_path):
    project, db, config, _, _ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    config.write_text(json.dumps(cfg))
    (project/"common.hpp").write_text("""inline int terminal() { return 4; }
#ifdef LEFT_CONTEXT
inline int bridge() { return 0; }
inline int start() { return bridge(); }
#else
inline int bridge() { return terminal(); }
inline int start() { return 0; }
#endif
""")
    for file, flags in [("model.cpp", "#define LEFT_CONTEXT\n"), ("other.cpp", "")]:
        (project/file).write_text(flags+'#include "common.hpp"\n')
    head = commit(project, "Incompatible definitions")
    build(db, config, [head])
    start, bridge, end = [find(db, head, n)[0]["id"] for n in ("start", "bridge", "terminal")]
    result = query(db, dict(op="paths", b=head, focus=start, target=end))
    assert "serial:conflicting_definitions" in result["warnings"]
    assert not find(db, head, "bridge")[0]["context_variant"]
    assert result["path"] == []
    impact = query(db, dict(op="impact", b=head, focus=end))
    assert start not in {n["id"] for n in impact["nodes"]}
    neighbors = query(db, dict(op="neighbors", b=head, focus=bridge))
    assert {edge["target"] for edge in neighbors["edges"]} == {bridge, end}


def test_catalog_coverage_changes_are_not_source_deletions(tmp_path):
    project, db, config, _, a = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg["profiles"].pop("parallel")
    config.write_text(json.dumps(cfg))
    build(db, config, [a])
    (project/"notes").write_text("Only the set of analyzed units changed.\n")
    b = commit(project, "Same source, one fewer translation unit")
    commands = Path(cfg["profiles"]["serial"])
    rows = json.loads(commands.read_bytes())
    commands.write_text(json.dumps(rows[:1]))
    result = build(db, config, [b])[0]
    assert result["published"] and result["coverage"] == "missing"
    assert find(db, b, "stable", a=a)[0]["change"] == "unknown"
    assert find(db, a, "stable", a=b)[0]["change"] == "unknown"
    assert "serial:selection_changed" in query(db, dict(op="diff", a=a, b=b))["warnings"]
    assert "coverage_missing" in query(db, dict(op="impact", a=a, b=b))["warnings"]
    (project/"other.cpp").unlink()
    removed = commit(project, "Really delete a translation unit")
    build(db, config, [removed])
    assert find(db, removed, "stable", a=a)[0]["change"] == "removed"
    assert find(db, a, "stable", a=removed)[0]["change"] == "added"


def test_invalid_command_retains_denominator_and_last_good_version(tmp_path):
    _, db, config, _, head = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg["profiles"].pop("parallel")
    cfg.pop("coverage")
    config.write_text(json.dumps(cfg))
    build(db, config, [head])
    commands = Path(cfg["profiles"]["serial"])
    rows = json.loads(commands.read_bytes())
    rows[1]["arguments"].insert(1, "-funsupported")
    commands.write_text(json.dumps(rows))
    result = build(db, config, [head])[0]
    profile = result["profiles"][0]
    assert not result["published"]
    assert (profile["total"], profile["done"], profile["state"]) == (2, 1, "partial")
    assert profile["errors"]["command:2"][0] == "unsafe_compilation_argument"
    assert query(db, dict(op="versions", b=head))["versions"][0]["profiles"][0]["done"] == 2



def test_push_range_replay_and_shallow_parent(tmp_path):
    project, db, config, a, b = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    config.write_text(json.dumps(cfg))
    (project/"other.cpp").write_text("int stable() { return 9; }\n")
    c = commit(project, "last in push")
    result = build(db, config, ["main", c], after="initial")
    assert [item["sha"] for item in result] == [b, c]
    assert result[-1]["profiles"][0]["reused"] == 1
    git(project, "tag", "latest", c)
    assert build(db, config, ["main"], after=c) == []
    assert query(db, dict(op="versions", q="tags/latest"))["versions"][0]["sha"] == c
    assert query(db, dict(op="versions"))["total"] == 2
    (project/".git"/"shallow").write_text(b+"\n")
    result = build(db, config, [c], history=True)
    assert [item["sha"] for item in result] == [b, c]
    assert query(db, dict(op="versions", b=b))["versions"][0]["parents"] == [a]
    with pytest.raises(IndexError, match="root commit"):
        query(db, dict(op="diff", a="empty", b=b))


def test_concurrent_publish_is_bound_to_one_project(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    db = tmp_path/"map.db"
    ready = Barrier(2)

    def create(owner):
        ready.wait()
        try:
            with store.connect(db, owner, create="Fixture"):
                return owner
        except IndexError as exc:
            return exc.code

    with ThreadPoolExecutor(2) as workers:
        attempts = list(workers.map(create, ("44", "45")))
    owner = query(db, dict(op="versions"))["project"]
    assert set(attempts) == {"project_mismatch", owner}
    with store.connect(db) as (conn, _, _):
        assert conn.execute("SELECT COUNT(*) FROM atlas").fetchone() == (1,)



def test_header_instances_share_a_display_group_but_not_calls(tmp_path):
    project, db, config, _, _ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    config.write_text(json.dumps(cfg))
    (project/"helpers.hpp").write_text("""static int adjust(int x) { return x; }
static double adjust(double x) { return x; }
""")
    for name in ("model", "other"):
        (project/(name+".cpp")).write_text('#include "helpers.hpp"\n'
            'int '+name+'() { return adjust(0) + adjust(0.5); }\n')
    head = commit(project, "Two TUs with two internal overloads")
    build(db, config, [head])
    functions = find(db, head, "adjust")
    assert len(functions) == 4 and len({node["id"] for node in functions}) == 4
    assert len({node["signature"] for node in functions[:2]}) == 2
    assert {node["unit"] for node in functions} == {"model.cpp", "other.cpp"}
    root = query(db, dict(op="overview", b=head))
    other = next(n for n in root["nodes"] if n["name"] == "Other")
    group = query(db, dict(op="overview", b=head, focus=other["id"]))
    instances = [n for n in group["nodes"] if n["kind"] == "instances"]
    assert len(instances) == 1 and instances[0]["count"] == 4
    target = query(db, dict(op="locate", b=head, q="adjust other.cpp"))["nodes"][0]
    assert target["unit"] == "other.cpp"
    assert not query(db, dict(op="paths", b=head, focus=find(db, head, "model")[0]["id"],
                              target=target["id"]))["path"]



def test_each_profile_can_select_its_sdk_and_coverage_flags(tmp_path):
    project, db, config, *_ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    (project/"model.cpp").write_text('#include <feature.hpp>\nint use() { return impl(); }\n')
    sha = commit(project, "Two trusted SDKs")
    for profile, filename in list(cfg["profiles"].items()):
        sdk = tmp_path/profile
        sdk.mkdir()
        (sdk/"feature.hpp").write_text("inline int impl() { return 3; }\n")
        rows = json.loads(Path(filename).read_bytes())
        flags = ["-ftest-coverage", "-fprofile-arcs"] if profile == "parallel" else ["--coverage"]
        rows[0]["arguments"][1:1] = ["-I", str(sdk), *flags]
        Path(filename).write_text(json.dumps(rows))
        cfg["profiles"][profile] = {"compilation_database": filename, "dependency_roots": [str(sdk)]}
    cfg["profiles"]["unavailable"] = {"expected_units": 2}
    config.write_text(json.dumps(cfg))
    result = build(db, config, [sha])[0]
    assert [(p["done"], p["total"]) for p in result["profiles"]] == [(2, 2), (2, 2), (0, 2)]
    assert find(db, sha, "use")[0]["profiles"] == ["parallel", "serial"]
    assert not list(project.rglob("*.gcno"))
    assert not list(project.rglob("*.gcda"))


def test_source_pages_put_directories_first_then_sort_all_files_by_name(tmp_path):
    project, db, config, *_ = setup_project(tmp_path)
    (project/"zlib").mkdir()
    (project/"zlib/value.hpp").write_text("int value() { return 3; }\n")
    (project/"a.hpp").write_text("// No nested declarations\n")
    (project/"other.cpp").write_text('#include "a.hpp"\n#include "zlib/value.hpp"\n')
    b = commit(project, "Mix folders, expandable files and leaves")
    build(db, config, [b])
    options = dict(op="overview", b=b, view="source", limit=2)
    rows = [n["name"] for i in (0, 2, 4) for n in query(db, dict(options, offset=i))["nodes"]]
    assert rows == ["zlib", "a.hpp", "model.cpp", "model.hpp", "other.cpp"]


def test_source_file_relations_point_to_changed_calls(tmp_path):
    project, db, config, *_ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    config.write_text(json.dumps(cfg))
    (project/"model.hpp").write_text("inline int old() { return 13; }\ninline int new_value() { return 3; }\n")
    code = '#include "model.hpp"\nint stable_call() { return old(); }\nint edit() { return 0; }\n'
    (project/"model.cpp").write_text(code)
    a = commit(project, "No second call")
    (project/"model.cpp").write_text(code.replace("return 0;", "return new_value();"))
    b = commit(project, "Second call")
    build(db, config, [a, b])
    req = dict(view="source", a=a, b=b)
    root = query(db, dict(op="overview", **req))
    edge = root["edges"][0]
    assert (edge["kind"], edge["change"], edge["after"]["line"]) == ("direct", "modified", 3)
    result = query(db, dict(op="sites", focus=edge["source"], target=edge["target"], kind="direct", **req))
    assert result["total"] == 3
    assert result["items"][0]["line"] == 3 and result["items"][0]["side"] == "b"


def test_project_file_layer_reuses_source_file_ids_and_relations(tmp_path):
    db_path = tmp_path / "files.db"
    a, b = "a" * 40, "b" * 40
    caller, sibling, header, isolated = paths = [
        "src/left/common.cpp", "src/right/common.cpp", "include/api.hpp", "include/isolated.hpp",
    ]
    functions = [("caller", caller), ("sibling", sibling), ("first", header), ("second", header), ("local", caller)]
    symbols = [
        [name, name, "function", f"int {name}()", None, [path, i, 1], [path, i, 1], name, None, None]
        for i, (name, path) in enumerate(functions, 1)
    ]
    calls = [
        ["caller", "first", "direct", [caller, 2, 1, "first()", []]],
        ["caller", "sibling", "direct", [caller, 3, 1, "sibling()", []]],
        ["caller", "local", "direct", [caller, 5, 1, "local()", []]],
    ]
    status = dict(name="serial", state="ready", done=2, total=2, conflicts=0)
    with store.connect(db_path, "42", create="Files") as (db, _, _):
        for stamp, sha, parents in ((1, a, []), (2, b, [a])):
            current = calls + ([["caller", "second", "direct", [caller, 4, 1, "second()", []]]] if parents else [])
            with db:
                sources = {path: store.save(db, str(stamp if path in (caller, header) else 0).encode())
                           for path in paths}
                fact = store.save(db, dict(symbols=symbols, edges=current, unresolved=[]))
            layer = dict(files=paths, parts=[fact], settings={}, errors={}, conflicts={}, units={})
            assert store.publish(db, dict(sha=sha, subject="Files", parents=parents, stamp=stamp, profiles=[status]),
                                 dict(sources=sources, modules={}, profiles={"serial": layer}), {})

    options = dict(a=a, b=b, view="files")
    full = query(db_path, dict(op="overview", edges="map", **options))
    ids = {path: file_id(path) for path in paths}
    assert full["trail"] == [] and full["total"] == len(paths)
    assert {row["id"]: row["name"] for row in full["nodes"]} == {ids[path]: path for path in paths}
    assert {row["kind"] for row in full["nodes"]} == {"file"}
    assert {(edge["source"], edge["target"], edge["kind"], edge["before_count"], edge["after_count"])
            for edge in full["edges"]} == {
                (ids[caller], ids[header], "direct", 1, 2),
                (ids[caller], ids[sibling], "direct", 1, 1),
            }

    source = dict(options, view="source")
    directory = query(db_path, dict(op="overview", **source))
    assert {row["name"] for row in directory["nodes"]} == {"src", "include"}
    src = next(row["id"] for row in directory["nodes"] if row["name"] == "src")
    file_level = dict(op="overview", focus=ids[caller])
    assert query(db_path, dict(file_level, **options)) == query(db_path, dict(file_level, **source))
    sites = dict(op="sites", focus=ids[caller], target=ids[header], kind="direct")
    assert query(db_path, dict(sites, **options)) == query(db_path, dict(sites, **source))
    assert query(db_path, dict(sites, **source))["total"] == 3
    for view in ("source", "files"):
        for focus in (ids[caller], src):
            local = query(db_path, dict(op="sites", view=view, a=a, b=b, kind="direct",
                                        focus=focus, target=ids[caller]))
            assert [(row["side"], row["path"], row["line"]) for row in local["items"]] == [
                ("a", caller, 5), ("b", caller, 5),
            ]
    delta = query(db_path, dict(op="diff", **options))
    assert {row["id"] for row in delta["nodes"]} == {ids[caller], ids[header]}
    assert len(delta["edges"]) == 1 and delta["edges"][0]["change"] == "modified"
    assert all(ids[isolated] not in (edge["source"], edge["target"]) for edge in full["edges"])


def test_source_relationships_and_file_contents_use_each_snapshot_and_profile_location(tmp_path):
    database = tmp_path / "placements.db"
    a, b, mixed = "a" * 40, "b" * 40, "c" * 40
    former = ("before/main.cpp", "include/old/api.hpp")
    latter = ("after/main.cpp", "include/new/api.hpp")
    entities = "caller", "callee"
    revisions = (
        (a, [], {"serial": former}),
        (b, [a], {"serial": latter}),
        (mixed, [b], {"serial": former, "mpi": latter}),
    )
    with store.connect(database, "42", create="Locations") as (db, _, _):
        for stamp, (sha, parents, configurations) in enumerate(revisions, 1):
            profiles, sources = {}, {}
            with db:
                for profile, paths in configurations.items():
                    for path in paths:
                        sources[path] = store.save(db, f"// {path}\n".encode())
                    symbols = [
                        [name, name, "function", f"int {name}()", None, [path, stamp, 1],
                         [path, stamp, 1], name, None, None]
                        for name, path in zip(entities, paths)
                    ]
                    edges = [["caller", "callee", "direct", [paths[0], stamp, 9, "callee()", []]]]
                    unresolved = [["caller", False, 2]] if profile == "serial" else []
                    fact = store.save(db, dict(symbols=symbols, edges=edges, unresolved=unresolved))
                    profiles[profile] = dict(files=paths, parts=[fact], settings={}, errors={}, conflicts={}, units={})
            ready = [dict(name=p, state="ready", done=2, total=2, conflicts=0) for p in profiles]
            assert store.publish(db, dict(sha=sha, parents=parents, stamp=stamp, subject="Locations", profiles=ready),
                                 dict(sources=sources, modules={}, profiles=profiles), {})

    for profile, files in (("serial", former), ("mpi", latter)):
        impact = query(database, dict(op="impact", focus="callee", b=mixed, view="source", edges="map", profile=profile))
        assert {n["id"]: [p["trail"][-1] for p in n["impact_paths"]] for n in impact["nodes"]} == {
            "caller": [file_id(files[0])], "callee": [file_id(files[1])]}
    impact = query(database, dict(op="impact", focus="callee", b=mixed, view="source", edges="map"))
    caller = next(n for n in impact["nodes"] if n["id"] == "caller")
    assert {p["trail"][-1] for p in caller["impact_paths"]} == {file_id(former[0]), file_id(latter[0])}

    def sites(view, paths, **revisions):
        return query(database, dict(op="sites", view=view, focus=file_id(paths[0]), target=file_id(paths[1]),
                                    kind="direct", **revisions))["items"]

    for before, after, old_paths, new_paths in ((a, b, former, latter), (b, a, latter, former)):
        graph = query(database, dict(op="overview", view="files", edges="map", a=before, b=after))
        links = {(edge["source"], edge["target"]): edge for edge in graph["edges"]}
        assert set(links) == {tuple(map(file_id, paths)) for paths in (old_paths, new_paths)}
        for side, paths, change in (("a", old_paths, "removed"), ("b", new_paths, "added")):
            edge = links[tuple(map(file_id, paths))]
            assert edge["change"] == change
            assert (edge["before_count"], edge["after_count"]) == ((1, 0) if side == "a" else (0, 1))
            here, there = ("before", "after") if side == "a" else ("after", "before")
            assert edge[here]["path"] == paths[0] and edge[there] is None
            for view in ("source", "files"):
                site, = sites(view, paths, a=before, b=after)
                assert (site["side"], site["path"], site["profile"]) == (side, paths[0], "serial")
                node, = query(database, dict(op="overview", view=view, focus=file_id(paths[0]),
                                             a=before, b=after))["nodes"]
                assert node["id"] == "caller" and node[here]["path"] == paths[0] and node[there] is None
                assert node["change"] == change

    graph = query(database, dict(op="overview", view="files", edges="map", b=mixed))
    links = {(edge["source"], edge["target"]): edge for edge in graph["edges"]}
    assert len(links) == 2
    for profile, paths, unknown in (("serial", former, 2), ("mpi", latter, 0)):
        edge = links[tuple(map(file_id, paths))]
        assert (edge["profiles"] if edge["profiles"] is not None else graph["common_profiles"]) == [profile]
        for view in ("source", "files"):
            site, = sites(view, paths, b=mixed)
            assert (site["profile"], site["path"]) == (profile, paths[0])
            node, = query(database, dict(op="overview", view=view, focus=file_id(paths[0]), b=mixed))["nodes"]
            assert (node["id"], node["profiles"], node["unknown"]) == ("caller", [profile], unknown)
    assert not sites("source", (former[0], latter[1]), b=mixed)
    unknown, = query(database, dict(op="overview", view="files", a=a, b=mixed, profile="mpi"))["edges"]
    assert (unknown["source"], unknown["target"], unknown["change"]) == (
        file_id(latter[0]), file_id(latter[1]), "unknown",
    )


def test_agent_pages_preserve_change_evidence_under_many_profiles(tmp_path, atlas):
    from codeweave.atlas import query_tool
    import shutil
    source, a, b = atlas
    db = tmp_path/"matrix.sqlite3"
    shutil.copyfile(source, db)
    # Repeat a real profile to stress the tool payload independently of Clang.
    with store.connect(db, "42", create="Workshop") as (c, _, _):
        for sha in (a, b):
            info, oid = store.revision(c, sha)
            manifest = store.read(c, oid)
            profile = manifest["profiles"]["serial"]
            profile["errors"] = {"extra.cpp": "analysis_failed"}
            manifest["profiles"] = {f"sdk-feature-{n:03d}": profile for n in range(80)}
            info["profiles"] = [dict(info["profiles"][0], name=n) for n in manifest["profiles"]]
            store.publish(c, info, manifest, {}, replace=True)
    focus = uid(db, b, "sample")
    req = dict(op="neighbors", focus=focus, a=a, b=b)
    page = query_tool(db, req)
    assert page["partial"] and page["brief"] and page["profile_count"] == 80
    assert page["warning_counts"]["incomplete"] == 80
    assert len(json.dumps(page, ensure_ascii=False).encode()) <= 12 * 1024
    assert page["edges"][0]["change"] in {"modified", "added"}
    assert query_tool(db, dict(req, profile="sdk-feature-002"))["profiles"] == ["sdk-feature-002"]
    page = query_tool(db, dict(req, limit=2))
    assert page["more"] and page["next_offset"] == 2
    page2 = query_tool(db, dict(req, limit=2, offset=page["next_offset"]))
    assert page2["nodes"][0]["id"] == focus and not page2["more"]
    assert {n["id"] for n in page2["nodes"]} & {n["id"] for n in page["nodes"]} == {focus}
    exact = query_tool(db, dict(op="locate", a=a, b=b, q="lab::sample"))
    assert exact["nodes"][0]["change_counts"] == {"modified": 80}
    assert len(json.dumps(exact).encode()) < 2048
    delta = query_tool(db, dict(op="diff", a=a, b=b))
    assert all(e["change"] != "unchanged" for e in delta["edges"])
    assert delta["changes"] == query(db, dict(op="diff", a=a, b=b))["changes"]


def test_refresh_cannot_swap_out_a_successful_unit(tmp_path):
    project, db, config, _, head = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    config.write_text(json.dumps(cfg))
    path = Path(cfg["profiles"]["serial"])
    rows = json.loads(path.read_bytes())
    path.write_text(json.dumps(rows[:1]))
    assert build(db, config, [head])[0]["published"]
    path.write_text(json.dumps(rows[1:]))
    assert not build(db, config, [head])[0]["published"]
    assert find(db, head, "lab::report")
    path.write_text(json.dumps(rows))
    assert build(db, config, [head])[0]["published"]
    assert find(db, head, "lab::report") and find(db, head, "stable")


def test_changed_neighbors_precede_unchanged_siblings(tmp_path):
    project, db, config, _, _ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    config.write_text(json.dumps(cfg))
    source = project/"other.cpp"
    body = "int alpha(){return 0;} int omega(){return 1;} int start(){return alpha();}"
    source.write_text(body)
    a = commit(project, "one call")
    source.write_text(body.replace("return alpha();", "return alpha()+omega();"))
    b = commit(project, "new call")
    build(db, config, [a, b])
    focus = find(db, b, "start")[0]["id"]
    args = dict(op="neighbors", a=a, b=b, focus=focus, limit=2)
    first = query(db, args)
    assert [n["name"] for n in first["nodes"]] == ["start", "omega"]
    assert first["edges"][0]["change"] == "added"
    assert first["more"] and [n["name"] for n in query(db, dict(args, offset=2))["nodes"]] == ["start", "alpha"]


def test_distinguish_compiled_changes_in_unchanged_source(tmp_path):
    project, db, config, _, _ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    config.write_text(json.dumps(cfg))
    header = project/"mode.hpp"
    header.write_text("#define VALUE 2\n#define CALL alpha\n")
    (project/"other.cpp").write_text(
        '#include "mode.hpp"\nint alpha(){return 1;} int beta(){return 2;}\n'
        'int version(){return VALUE;}\nint invoke(){return CALL();}\n')
    a = commit(project, "initial definitions")
    header.write_text("#define VALUE 3\n#define CALL beta\n")
    b = commit(project, "only the included definitions changed")
    build(db, config, [a, b])
    version = find(db, b, "version", a=a)[0]
    assert version["before"]["sha256"] == version["after"]["sha256"]
    assert version["change_evidence"] == ["compiled"]
    assert "relations" in find(db, b, "invoke", a=a)[0]["change_evidence"]
    assert "change_evidence" not in find(db, b, "alpha", a=a)[0]
    assert "change_evidence" not in find(db, b, "mode.hpp", a=a)[0]


def test_only_unused_revision_stamps_can_reuse_facts(tmp_path):
    project, db, config, _, _ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    cfg["revision_defines"] = ["REVISION"]
    config.write_text(json.dumps(cfg))
    # Expansion via token pasting must count, even in an included header.
    (project/"model.hpp").write_text(
        '#define JOIN(a,b) a##b\nint value(){return JOIN(REV,ISION);}\n')
    (project/"model.cpp").write_text('#include "model.hpp"\n')
    (project/"record").write_text("new revision\n")
    a = commit(project, "value in one unit only")
    (project/"record").write_text("another revision\n")
    b = commit(project, "change record")
    path = Path(cfg["profiles"]["serial"])
    jobs = json.loads(path.read_bytes())

    def run(sha, value, *extra):
        path.write_text(json.dumps([j | dict(arguments=[j["arguments"][0],
            f"-DREVISION={value}", *extra, *j["arguments"][1:]]) for j in jobs]))
        return build(db, config, [sha])[0]["profiles"][0]

    first = run(a, 1)
    second = run(b, 2)
    assert first["reused"] == 0 and second["reused"] == 1
    assert first["configuration"] != second["configuration"]
    changed = query(db, dict(op="locate", a=a, b=b, q="value"))
    assert changed["nodes"][0]["change_evidence"] == ["compiled"]
    assert not changed["warnings"]
    previous = query(db, dict(op="overview", b=b))
    fresh = tmp_path/"cold.sqlite"
    build(fresh, config, [b])
    assert query(fresh, dict(op="overview", b=b)) == previous
    assert run(b, 3, "-DOTHER_FLAG")["reused"] == 0
    assert run(b, 4, "-UOTHER_FLAG")["reused"] == 0


def test_clock_macros_use_fixed_analysis_time(tmp_path):
    project, db, config, _, _ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    config.write_text(json.dumps(cfg))
    (project/"other.cpp").write_text(
        'static_assert(!__builtin_strcmp(__TIME__, "00:00:00"), "wall clock");\n'
        'static_assert(!__builtin_strcmp(__DATE__, "Jan  1 1970"), "build date");\n'
        'static_assert(!__builtin_strcmp(__TIMESTAMP__, "Thu Jan  1 00:00:00 1970"), "mtime");\n')
    sha = commit(project, "ignore transient clock readings")
    profile = build(db, config, [sha])[0]["profiles"][0]
    assert profile["done"] == profile["total"] == 2, profile["errors"]


def test_history_keeps_healthy_commits_on_both_sides_of_stale_coverage(tmp_path):
    project, db, config, a, b = setup_project(tmp_path)
    (project/"notes").write_text("C\n")
    c = commit(project, "next revision")
    evidence = json.loads((tmp_path/(b+".json")).read_bytes())
    (tmp_path/(b+".json")).write_text((tmp_path/(a+".json")).read_text())
    (tmp_path/(c+".json")).write_text(json.dumps(evidence | dict(sha=c)))
    reports = build(db, config, [c], history=True)
    assert [(r["sha"], r["published"]) for r in reports] == [(a, True), (b, False), (c, True)]
    assert reports[1]["reason"] == "coverage_mismatch"
    assert {row["sha"] for row in query(db, dict(op="versions"))["versions"]} == {a, c}
    (tmp_path/(b+".json")).write_text(json.dumps(evidence))
    assert build(db, config, [b])[0]["published"]


def test_generated_callees_keep_the_expansion_anchor(tmp_path):
    project, db, config, _, _ = setup_project(tmp_path)
    cfg = json.loads(config.read_bytes())
    cfg.pop("coverage")
    cfg["profiles"].pop("parallel")
    cfg["revision_defines"] = ["REV"]
    config.write_text(json.dumps(cfg))
    (project/"model.cpp").write_text(
        'int target0() { return 0; } int target1() { return 1; }\n'
        '#define CONCAT(x,y) x##y\n#define NAME(x,y) CONCAT(x,y)\n'
        'int pasted() { return NAME(target,REV)(); }\n'
        'int from_args() { return TARGET(); }\n'
        '#define CREATE(tag) int method##tag() { return target0(); }\n'
        'CREATE(One)\nCREATE(Two)\n'
        'int DECL() { return target0(); }\n'
        'int invoke() { return methodOne()+methodTwo()+deployed(); }\n')
    ccdb = Path(cfg["profiles"]["serial"])
    jobs = json.loads(ccdb.read_bytes())
    for version in (0, 1):
        (project/"rev").write_text(str(version))
        sha = commit(project, f"revision {version}")
        ccdb.write_text(json.dumps([j | dict(arguments=[*j["arguments"],
            f"-DREV={version}", "-DTARGET=target0", "-DDECL=deployed"]) for j in jobs]))
        report = build(db, config, [sha])[0]["profiles"][0]
        assert report["done"] == 2, report["errors"]
        for name, target, line in (("pasted", version, 4), ("from_args", 0, 5)):
            origin = find(db, sha, name)[0]["id"]
            dest = find(db, sha, f"target{target}")[0]["id"]
            assert query(db, dict(op="paths", b=sha, focus=origin, target=dest))["path"] == [origin, dest]
            rows = query(db, dict(op="sites", b=sha, focus=origin, target=dest))["items"]
            assert [(row["path"], row["line"]) for row in rows] == [("model.cpp", line)]
        origin = find(db, sha, "invoke")[0]["id"]
        dest = find(db, sha, "target0")[0]["id"]
        for line, name in enumerate(("methodOne", "methodTwo", "deployed"), 7):
            node, = find(db, sha, name)
            assert node["after"]["line"] == line
            for start, end in ((origin, node["id"]), (node["id"], dest)):
                assert query(db, dict(op="paths", b=sha, focus=start, target=end))["path"] == [start, end]


def test_callable_and_its_lambdas_share_one_tree_branch(tmp_path):
    project, db, cfg, *_ = setup_project(tmp_path)
    (project/"other.cpp").write_text(
        "struct Reader { int parse() { return [] { return 1; }() + [] { return 2; }(); } };\n"
        "int invoke() { return Reader{}.parse(); }\n")
    rev = commit(project, "nested calls")
    settings = json.loads(cfg.read_text())
    settings["modules"]["Parser"] = ["Reader::parse"]
    cfg.write_text(json.dumps(settings))
    build(db, cfg, [rev], jobs=2)

    def children(**fields):
        return query(db, dict(op="overview", b=rev, **fields))["nodes"]

    group = next(r for r in children() if r["name"] == "Parser")
    assert group["count"] == 3
    owner = next(r for r in children(focus=group["id"]) if r["name"] == "Reader")
    branch, = (r for r in children(focus=owner["id"]) if r["name"] == "Reader::parse")
    method, *lambdas = children(focus=branch["id"])
    assert method["id"] == find(db, rev, "Reader::parse")[0]["id"]
    assert not method["expandable"] and len({n["id"] for n in lambdas}) == 2
    caller = find(db, rev, "invoke")[0]["id"]
    assert query(db, dict(op="paths", b=rev, focus=caller, target=method["id"]))["path"] == [caller, method["id"]]
    req = dict(op="neighbors", b=rev, focus=caller, direction="out")
    assert "trail" not in query(db, req)["nodes"][0]
    members = query(db, dict(req, view="functional"))["nodes"]
    endpoint = next(n for n in members if n["id"] == method["id"])
    assert [part["id"] for part in endpoint["trail"]] == [group["id"], owner["id"], branch["id"]]
    assert members[0]["trail"][0]["name"] == "Other"
    files = query(db, dict(req, view="source"))["nodes"]
    assert all([part["name"] for part in n["trail"]] == ["other.cpp"] for n in files)
