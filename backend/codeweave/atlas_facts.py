"""Validate one Clang translation unit, then factor out repeated header evidence."""
from __future__ import annotations

from collections import defaultdict
from functools import lru_cache
from pathlib import Path

from codeweave import atlas_store as store
from codeweave.index import IndexError, _collect, _json, _sha256
from codeweave.workspace import validate_evidence

ROOT = Path("/codeweave/source")


@lru_cache(maxsize=65536)
def identity(usr: str) -> str:
    return _sha256(usr.encode())[:32]


def file_id(path: str) -> str:
    return identity("file:" + path)


def compact(rows: list, command: dict):
    collected = _collect(rows, [command], ROOT, fact_schema=4, allow_empty=True)
    validate_evidence(collected)
    files, units, symbols, calls, *_ = collected
    project = {k: str(Path(k).relative_to(ROOT)) for k, v in files.items() if v[2] == "project"}
    inputs = {v: files[k][1] for k, v in project.items()}
    parts = defaultdict(lambda: {"symbols": [], "edges": []})

    def anchor(location):
        if location and location["file"] in project:
            return [project[location["file"]], location["line"], location["column"]]
        return None

    for usr, row in symbols.items():
        decl = anchor(row["declaration"])
        definition = anchor(row["definition"])
        at = definition or decl
        if not at:
            continue
        evidence = row.get("definition_range") or {}
        parent = row.get("parent_usr")
        span = None
        if evidence and evidence["file"] in project:
            span = [project[evidence["file"]], evidence["begin"], evidence["end"]]
        parts[at[0]]["symbols"].append([
            identity(usr), row["name"], row["kind"], row.get("signature") or "",
            identity(parent) if parent else None, decl, definition,
            evidence.get("token_sha256"), row.get("definition_odr"), span,
        ])

    for row in [*calls.values(), *(r for r in rows if r["type"] == "relation")]:
        at = anchor(row["location"])
        if not at:
            continue
        token = None
        spelling = None
        if row["type"] == "call":
            kind = row["dispatch"]
            source = identity(row["caller_usr"])
            target = identity(row["target_usr"]) if row["target_usr"] else None
            token = (row.get("syntax") or {}).get("token_sha256")
            if row["expansion_chain"]:
                spelling = anchor(row["spelling"])
        elif row["kind"] == "include":
            if not all(row[k] in project for k in ("source", "target")):
                raise IndexError("invalid_facts", "Unregistered include endpoint")
            source, target = (file_id(project[row[k]]) for k in ("source", "target"))
            kind = "include"
        else:
            source, target = identity(row["source"]), identity(row["target"])
            kind = row["kind"]
        parts[at[0]]["edges"].append([source, target, kind, at, token, spelling])

    chunks = {}
    for part in parts.values():
        part["symbols"].sort(key=lambda s: s[0])
        part["edges"].sort(key=lambda e: (e[0], e[1] or "", e[2], e[3]))
        key, data = store.pack(part)
        chunks[key] = data
    return inputs, chunks, units[command["file"]].get("unused_defines", ())


def assemble(db, units: dict[str, dict]) -> dict:
    """Merge one configuration, not the union of possibly incompatible profiles."""
    owners = defaultdict(list)
    for tu, unit in units.items():
        for part in unit["parts"]:
            owners[part].append(tu)
    symbols = {}
    definitions = defaultdict(dict)
    instances = defaultdict(dict)
    edges = defaultdict(set)
    for part in sorted(owners):
        facts = store.read(db, part)
        for row in facts["symbols"]:
            key = row[0]
            if row[6] and row[2] != "namespace":
                observation = (*row[6], row[7], row[8])
                definitions[key].setdefault(observation, []).append(part)
                if row[2] in ("function", "method"):
                    group = instances[row[1], row[3], tuple(row[6])]
                    group.setdefault(key, set()).update(owners[part])
            old = symbols.get(key)
            if not old or (not old[6] and row[6]):
                symbols[key] = row
        for source, target, kind, at, token, spelling in facts["edges"]:
            edges[(source, target, kind)].add((*at, token, tuple(spelling) if spelling else ()))
    conflicts = {}
    contexts = []
    locations = {}
    for key, observations in definitions.items():
        # Expand TU ownership only for symbols with multiple observations
        # worth publishing. A common header may be shared by hundreds of TUs.
        if len(observations) == 1:
            continue
        variants = defaultdict(dict)
        for observation, parts in observations.items():
            location, (token, odr) = observation[:3], observation[3:]
            # Only complete semantic evidence can identify a definition
            # shared by different physical anchors. Zero is a valid ODR hash.
            variant = (token, odr, None if token and odr is not None else location)
            variants[variant][location] = parts
        # Different TU contexts (including macro expansion and name lookup)
        # can give the same spelling and location distinct Clang hashes.
        if (len(variants) > 1 and len({o[:4] for o in observations}) == 1
                and all(o[3] and o[4] is not None for o in observations)):
            contexts.append(key)
        by_location = defaultdict(set)
        for (token, odr, _), sites in variants.items():
            evidence = []
            for location, parts in sorted(sites.items()):
                tus = {tu for part in parts for tu in owners[part]}
                by_location[location].update(tus)
                evidence.append({"location": list(location), "units": sorted(tus)})
            if len(variants) > 1:
                definition = {"location": tuple(evidence[0]["location"]), "token": token,
                              "odr": odr, "units": sorted({tu for site in evidence for tu in site["units"]})}
                if len(evidence) > 1:
                    definition["locations"] = evidence
                conflicts.setdefault(key, []).append(definition)
        if len(by_location) > 1:
            locations[key] = [{"location": list(location), "units": sorted(tus)}
                              for location, tus in sorted(by_location.items())]
    # Group the hot read model by file as well, so unchanged files in adjacent
    # commits (and in other configurations) share the same compressed rows.
    files = defaultdict(lambda: {"symbols": [], "edges": [], "unresolved": []})
    # A header-local function may have hundreds of independent TU identities.
    # Only annotate repeats. Never merge their actual edges or symbol IDs.
    for group in instances.values():
        if len(group) > 1:
            for key, tus in group.items():
                if len(tus) == 1:
                    symbols[key].append(next(iter(tus)))
    for key, symbol in sorted(symbols.items()):
        files[(symbol[6] or symbol[5])[0]]["symbols"].append(symbol)
    # The TU objects keep every original site. An overview only needs
    # counts for unresolved/external endpoints, not the entire C++ library.
    unresolved = defaultdict(set)
    resolved = 0
    for (source, target, kind), sites in edges.items():
        if kind != "include" and (source not in symbols or target not in symbols):
            unresolved[source, bool(target)].update((kind, *at[:3]) for at in sites)
            continue
        resolved += 1
        for at in sorted(sites, key=lambda x: (x[:3], x[3] or "", x[4])):
            files[at[0]]["edges"].append((source, target, kind, at))
    for (source, external), sites in sorted(unresolved.items()):
        if source in symbols:
            symbol = symbols[source]
            files[(symbol[6] or symbol[5])[0]]["unresolved"].append((source, external, len(sites)))
    for data in files.values():
        data["edges"].sort(key=lambda e: (e[0], e[1] or "", e[2], e[3][:3]))
    profile = {"parts": sorted(store.save(db, item) for item in files.values()),
               "conflicts": conflicts, "symbols": len(symbols), "edges": resolved}
    if contexts:
        profile["context_variants"] = sorted(contexts)
    if locations:
        profile["locations"] = locations
    return profile
