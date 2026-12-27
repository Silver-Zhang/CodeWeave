"""Exercise protocol 4 with real Clang on a privately created fixture."""

from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import subprocess

import pytest

from codeweave.snapshot import runtime_files, sandbox


HEADER = """#pragma once
#include <foreign.hpp>
namespace demo {
class Driver;
struct Base { virtual int run(int x) const { return x; } };
class Driver : public Base, private Foreign {
public:
  int value = 2;
  static int count;
  int run(int x) const override;
  int run(double x) const;
  struct Nested { int scale; };
};
}
namespace { struct Hidden { int field; }; }
"""

PROGRAM = """#define PROJECT_HEADER "api.hpp"
#include PROJECT_HEADER
#include "api.hpp"
#if 0
#include "unused.hpp"
#endif
namespace demo {
int Driver::count = 3;
int Driver::run(int x) const { return x + value; }
int Driver::run(double x) const { return static_cast<int>(x); }
}
int invoke(const demo::Base &driver, int (*transform)(int)) {
  return transform(driver.run(1)) + driver.run(2);
}
int direct(demo::Driver &driver) {
  return driver.Driver::run(1) + driver.Driver::run(2.0);
}
template<class T> struct Pending : T { int tag; };
template<class T> int deferred(T object) { return object.run(1); }
int main() { demo::Driver driver; return direct(driver) + Hidden{3}.field; }
"""


@pytest.fixture(scope="module")
def analyzer():
    configured = os.environ.get("CODEWEAVE_ANALYZER")
    root = Path(__file__).resolve().parents[2]
    path = Path(configured) if configured else root / ".build/analyzer/codeweave-analyzer"
    if configured is None and not path.is_file():
        pytest.skip("build the native Clang analyzer or set CODEWEAVE_ANALYZER")
    path = path.resolve(strict=True)
    return path, [(file, file) for file in runtime_files(path)]


@pytest.fixture
def fixture(tmp_path):
    project = tmp_path / "project"
    dependency = tmp_path / "dependency"
    commands = tmp_path / "commands"
    for directory in (project, dependency, commands):
        directory.mkdir()
    (dependency / "foreign.hpp").write_text("#pragma once\nstruct Foreign { int external; };\n")
    (project / "api.hpp").write_text(HEADER)
    (project / "a.cpp").write_text(PROGRAM)
    (project / "b.cpp").write_text('#include "api.hpp"\nint other() { return Hidden{2}.field; }\n')
    rows = []
    for path in sorted(project.glob("*.cpp")):
        rows.append({"directory": str(project), "file": str(path),
                     "arguments": ["/usr/bin/c++", "-std=c++17", "-nostdinc", "-nostdinc++",
                                   "-I", str(dependency), "-c", str(path)]})
    (commands / "compile_commands.json").write_text(json.dumps(rows))
    return project, dependency, commands


def facts(analyzer, fixture, output, protocol):
    executable, runtime = analyzer
    root, dep, commands = fixture
    output.mkdir()
    argv = sandbox(executable, [(root, root), (dep, dep)], runtime, commands, output, root, {root})
    argv[argv.index("--fact-protocol") + 1] = str(protocol)
    completed = subprocess.run(argv, capture_output=True, text=True, timeout=30)
    assert completed.returncode == 0, completed.stderr
    records = [json.loads(line) for line in (output / "facts.jsonl").read_text().splitlines()]
    assert {row["schema"] for row in records} == {protocol}
    assert {row["tu"]: row["status"] for row in records if row["type"] == "unit"} == {
        str(root / "a.cpp"): "complete", str(root / "b.cpp"): "complete"}
    return records


def check_anchor(anchor, files):
    capture = files[anchor["file"]]
    assert anchor["sha256"] == capture["sha256"]
    data = bytes.fromhex(capture["content_hex"])
    prefix = data[:anchor["offset"]]
    assert anchor["line"] == prefix.count(b"\n") + 1
    assert anchor["column"] == len(prefix.rsplit(b"\n", 1)[-1]) + 1


def test_atlas_emits_structures_calls_and_physical_relationships(analyzer, fixture, tmp_path):
    records = facts(analyzer, fixture, tmp_path / "v4", 4)
    root, dependency, _ = fixture
    entities = [row for row in records if row["type"] == "entity"]
    relations = [row for row in records if row["type"] == "relation"]
    assert len(entities) == len({(row["tu"], row["usr"]) for row in entities})
    assert len(relations) == len({(r["tu"], r["kind"], r["source"], r["target"],
                                  r["location"]["file"], r["location"]["offset"]) for r in relations})
    assert not any(row["name"] in ("Foreign", "Foreign::external") for row in entities)
    assert all(row["signature"] for row in entities)
    for tu in ("a.cpp", "b.cpp"):
        path = str(root / tu)
        by_usr = {r["usr"]: r for r in entities if r["tu"] == path}
        files = {r["path"]: r for r in records if r["type"] == "file" and r["tu"] == path}
        assert files[str(dependency / "foreign.hpp")]["content_hex"] is None
        for row in by_usr.values():
            check_anchor(row["declaration"], files)
            if row["definition"] is not None:
                check_anchor(row["definition"], files)
            if row["parent_usr"] is not None:
                assert row["parent_usr"] in by_usr
            if extent := row["definition_range"]:
                data = bytes.fromhex(files[extent["file"]]["content_hex"])
                assert hashlib.sha256(data[extent["begin"]:extent["end"]]).hexdigest() == extent["sha256"]
        for row in (r for r in relations if r["tu"] == path):
            check_anchor(row["location"], files)
            if row["kind"] == "include":
                assert files[row["source"]]["content_hex"] is not None
                assert files[row["target"]]["content_hex"] is not None
            else:
                assert row["source"] in by_usr and row["target"] in by_usr

    source = str(root / "a.cpp")
    primary = {r["usr"]: r for r in entities if r["tu"] == source}
    partition = [r for r in relations if r["tu"] == source]
    namespace, = [r for r in primary.values() if r["name"] == "demo"]
    assert namespace["kind"] == "namespace" and namespace["definition"] is None
    base, driver, field, nested = [next(r for r in primary.values() if r["name"] == name)
                                   for name in ("demo::Base", "demo::Driver", "demo::Driver::value",
                                                "demo::Driver::Nested")]
    assert (base["kind"], driver["kind"], field["kind"], nested["kind"]) == ("struct", "class", "field", "struct")
    assert (driver["parent_usr"], field["parent_usr"]) == (namespace["usr"], driver["usr"])
    assert base["definition_odr"] is not None and field["definition_odr"] is not None
    inherit, = [r for r in partition if r["kind"] == "inherits"]
    assert (inherit["source"], inherit["target"]) == (driver["usr"], base["usr"])
    member_pairs = {(r["source"], r["target"]) for r in partition if r["kind"] == "member"}
    assert (field["usr"], driver["usr"]) in member_pairs
    assert (nested["usr"], driver["usr"]) in member_pairs
    count = next(r for r in primary.values() if r["name"] == "demo::Driver::count")
    assert count["kind"] == "field" and (count["usr"], driver["usr"]) in member_pairs
    assert count["declaration"]["file"] == str(root / "api.hpp")
    assert count["definition"]["file"] == source
    assert any(r["usr"] == count["usr"] and r["definition"] is None for r in entities if r["tu"] != source)
    overloads = [r for r in primary.values() if r["name"] == "demo::Driver::run"]
    assert {r["signature"] for r in overloads} == {"int (int) const", "int (double) const"}
    assert all((r["usr"], driver["usr"]) in member_pairs for r in overloads)
    includes = [r for r in partition if r["kind"] == "include"]
    assert {(r["source"], r["target"], r["location"]["line"]) for r in includes} == {
        (source, str(root / "api.hpp"), 2), (source, str(root / "api.hpp"), 3)}
    hidden = [r for r in entities if r["name"].endswith("::Hidden")]
    assert len(hidden) == 2 and hidden[0]["usr"] != hidden[1]["usr"]
    calls = [r for r in records if r["type"] == "call"]
    invoke = next(r["usr"] for r in primary.values() if r["name"] == "invoke")
    invokes = [r for r in calls if r["caller_usr"] == invoke]
    assert Counter(r["dispatch"] for r in invokes) == {"virtual": 2, "unknown-function-pointer": 1}
    assert all((r["target_usr"] is None) == r["dispatch"].startswith("unknown-") for r in invokes)
    assert any(r["dispatch"] == "unknown-dependent" and r["target_usr"] is None for r in calls)


def test_same_physical_definition_preserves_tu_semantic_conflict(analyzer, fixture, tmp_path):
    project, _, _ = fixture
    (project / "api.hpp").write_text("struct Conditional { FIELD_TYPE value; };\n")
    for tu, type_name in (("a.cpp", "int"), ("b.cpp", "double")):
        (project / tu).write_text('#define FIELD_TYPE ' + type_name + '\n#include "api.hpp"\n')
    records = facts(analyzer, fixture, tmp_path / "conflict", 4)
    for name in ("Conditional", "Conditional::value"):
        left, right = [row for row in records if row.get("name") == name]
        assert left["usr"] == right["usr"] and left["tu"] != right["tu"]
        assert left["definition"] == right["definition"]
        assert left["definition_odr"] != right["definition_odr"]


@pytest.mark.parametrize("protocol", [2, 3])
def test_legacy_protocol_facts_are_unchanged(analyzer, fixture, tmp_path, protocol):
    legacy = facts(analyzer, fixture, tmp_path / "legacy", protocol)
    assert {row["type"] for row in legacy} == {"file", "unit", "entity", "call"}
    assert {row["kind"] for row in legacy if row["type"] == "entity"} == {"function", "method"}
    assert not any("parent_usr" in row or "signature" in row for row in legacy)
    assert all(("syntax" in row) == (protocol == 3) for row in legacy if row["type"] == "call")
    if configured := os.environ.get("CODEWEAVE_BASELINE_ANALYZER"):
        old = Path(configured).resolve(strict=True)
        baseline = facts((old, [(p, p) for p in runtime_files(old)]), fixture, tmp_path / "baseline", protocol)
        assert Counter(json.dumps(row, sort_keys=True) for row in legacy) == Counter(
            json.dumps(row, sort_keys=True) for row in baseline)


def test_unused_macro_proof_is_local_to_one_unit(analyzer, fixture, tmp_path):
    root, _, commands = fixture
    ccdb = commands / "compile_commands.json"
    rows = json.loads(ccdb.read_bytes())
    for row in rows:
        row["arguments"][1:1] = ["-DBUILD_ID=7", "-DOTHER=2", "-DABI=3", "-DREMOVED", "-UREMOVED"]
    ccdb.write_text(json.dumps(rows))
    (root / "api.hpp").write_text(HEADER + "\n#if defined(ABI)\n#endif\n")
    (root / "a.cpp").write_text(PROGRAM + "\nint id() { return BUILD_ID; }\n")
    (root / "b.cpp").write_text('#pragma push_macro("OTHER")\n' + (root / "b.cpp").read_text())
    units = {Path(row["tu"]).name: row["unused_defines"]
             for row in facts(analyzer, fixture, tmp_path / "out", 4) if row["type"] == "unit"}
    assert units == {"a.cpp": ["OTHER"], "b.cpp": ["BUILD_ID"]}
