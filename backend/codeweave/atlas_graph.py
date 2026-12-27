"""A configuration-aware view. The client never constructs or infers graph facts."""
from __future__ import annotations

from collections import Counter, defaultdict, deque
from fnmatch import fnmatchcase
from functools import cache, cached_property
from pathlib import PurePosixPath
from typing import NamedTuple
from weakref import proxy

from codeweave import atlas_store as store
from codeweave.atlas_facts import file_id, identity
from codeweave.index import IndexError

CALLS = {"direct", "virtual"}


class Symbol(NamedTuple):
    id: str
    name: str
    kind: str
    signature: str
    parent: str | None
    declaration: list
    definition: list | None
    token: str | None
    odr: int | None
    span: list | None
    unit: str | None = None

    @property
    def at(self):
        return self.definition or self.declaration

    def code(self):
        # The raw range includes disabled preprocessor branches. Only the
        # compiled definition can attribute a change to this configuration.
        return self.kind, self.signature, self.parent, self.odr if self.odr is not None else self.token


def pick(values):
    return next(iter(values.values()), None)


def read_part(db, oid, names):
    """Decode one immutable graph fragment for its exact set of configurations."""
    rows = store.read(db, oid)
    locations = defaultdict(list)
    for origin, target, kind, site in rows["edges"]:
        locations[origin, target, kind].append(site)
    symbols = {r[0]: dict.fromkeys(names, Symbol(*r)) for r in rows["symbols"]}
    edges = {key: dict.fromkeys(names, sites) for key, sites in locations.items()}
    return symbols, edges, rows["unresolved"]


class Snapshot:
    def __init__(self, db, oid, profile, load=read_part):
        data = store.read(db, oid) if oid else {}
        self.oid = oid
        self.sources = data.get("sources", {})
        self.paths = set(data.get("paths", self.sources))
        self.coverage = data.get("coverage", "not_supplied")
        self.modules = data.get("modules", {})
        self.tests = data.get("tests", [])
        self.symbols = defaultdict(dict)
        self.edges = defaultdict(dict)
        self.unknown = Counter()
        self.external = Counter()
        self.unresolved_profiles = (defaultdict(Counter), defaultdict(Counter))
        self.profiles = {}
        self.conflicts = defaultdict(dict)
        self.contexts = defaultdict(set)
        parts = defaultdict(list)
        for name, layer in data.get("profiles", {}).items():
            if profile and name != profile:
                continue
            self.profiles[name] = layer
            for key in layer.get("context_variants", ()):
                self.contexts[key].add(name)
            for key, variants in layer["conflicts"].items():
                self.conflicts[key][name] = variants
            for path in layer.pop("files"):
                key = file_id(path)
                self.symbols[key][name] = Symbol(key, path, "file", "", None, [path, 1, 1],
                                                  None, self.sources[path], None, None)
            for part in layer.pop("parts"):
                parts[part].append(name)
            layer["units"] = set(layer["units"])
            layer["features"] = layer.get("features") or layer["settings"]
            del layer["settings"]
        # The builder separates unresolved endpoints per profile. Share
        # unchanged fragments across sides and copy only on a real merge.
        for part, names in parts.items():
            symbols, edges, unresolved = load(db, part, tuple(names))
            for origin, external, count in unresolved:
                counts = self.external if external else self.unknown
                counts[origin] += count * len(names)
                self.unresolved_profiles[bool(external)][origin].update(dict.fromkeys(names, count))
            for key, profiles in symbols.items():
                self.symbols[key] = self.symbols[key] | profiles if key in self.symbols else profiles
            for key, incoming in edges.items():
                existing = self.edges.get(key)
                if existing:
                    merged = existing | incoming
                    for p in existing.keys() & incoming.keys():
                        merged[p] = existing[p] + incoming[p]
                    self.edges[key] = merged
                else:
                    self.edges[key] = incoming

    def anchor(self, at):
        if at:
            return dict(path=at[0], line=at[1], column=at[2], sha256=self.sources[at[0]])

    def position(self, key):
        symbol = pick(self.symbols.get(key, {}))
        return self.anchor(symbol.at) if symbol else None

    def definitions(self, db, key):
        for p, layer in self.profiles.items():
            variants = layer["conflicts"].get(key)
            if isinstance(variants, str):
                variants = store.read(db, variants)
            for variant in variants or layer.get("locations", {}).get(key, []):
                fingerprint = identity(f"{variant.get('token')}:{variant.get('odr')}")[:12] if variants else ""
                for site in variant.get("locations", [variant]):
                    yield dict(self.anchor(site["location"]), profile=p, units=len(site["units"]),
                               example=site["units"][0], variant=fingerprint)

    @cached_property
    def links(self):
        # Reuse the same adjacency index across profiles, filtering only the
        # edges visited by this traversal. Do not infer a cross-profile path.
        forward, reverse = defaultdict(list), defaultdict(list)
        for source, dest, kind in sorted(self.edges):
            profiles = self.edges[source, dest, kind]
            if kind in CALLS:
                forward[source].append((dest, profiles))
            reverse[dest].append((source, profiles))
        return forward, reverse

    def walk(self, starts, profile, *, target=None, depth=None, toward=None):
        """Forward shortest call path or reverse dependency distances, within ONE profile."""
        links = self.links[0 if target else 1]
        previous = {} if toward is None else toward
        reached = {key: 0 for key in sorted(starts)}
        todo = deque(reached)
        while todo:
            here = todo.popleft()
            if target and here == target:
                path = [target]
                while path[-1] in previous:
                    path.append(previous[path[-1]])
                return path[::-1]
            # Never join observations across conflicting definitions.
            if (depth is None or reached[here] < depth) and profile not in self.conflicts.get(here, ()):
                for nxt, profiles in links.get(here, ()):
                    if nxt not in reached and profile in profiles and profile not in self.conflicts.get(nxt, ()):
                        previous[nxt] = here
                        reached[nxt] = reached[here] + 1
                        todo.append(nxt)
        return [] if target else reached

def _summary(changes):
    states = set(changes)
    if "unknown" in states and states <= {"unchanged", "unknown"}:
        return "unknown"
    if len(states) > 1:
        return "modified"
    return next(iter(states), "unchanged")


def _presence(before, after):
    return "removed" if before else "added" if after else "unchanged"


def _compare(old, new, edge):
    if old == new:
        return "unchanged"
    if not old or not new:
        return _presence(old, new)
    if edge:
        # Site multiplicity matters. Line/byte coordinates are evidence, not identity.
        if Counter(s[3] for s in old) != Counter(s[3] for s in new):
            return "modified"
        return "unchanged"
    if old.code() != new.code():
        return "modified"
    if old.at[0] != new.at[0]:
        return "moved"
    return "unchanged"


class Comparison:
    def __init__(self, a, b, *, compare, root):
        self.a, self.b = a, b
        self.compare = compare
        self.profiles = sorted(a.profiles.keys() | b.profiles.keys())
        if not self.profiles:
            raise IndexError("invalid_profile", "No such configuration in either snapshot")
        self.warnings = []
        self.unverified = set()
        self.selection_changed = set()
        for p in self.profiles:
            before, after = a.profiles.get(p), b.profiles.get(p)
            if compare and not root and (before is None or after is None):
                self.warnings.append(f"{p}:profile_missing")
                self.unverified.add(p)
            if any(side and side["errors"] for side in (before, after)):
                self.warnings.append(f"{p}:incomplete")
                # A common, explicitly limited set of successful TUs remains
                # comparable. A newly missing TU cannot prove a deletion.
                if before and after and before["units"] != after["units"]:
                    self.selection_changed.add(p)
            if before and after:
                x, y = before["features"], after["features"]
                if (x.keys() - y.keys()) & b.paths or (y.keys() - x.keys()) & a.paths:
                    self.warnings.append(f"{p}:selection_changed")
                    self.selection_changed.add(p)
                if any(x[k] != y[k] for k in x.keys() & y.keys()):
                    self.warnings.append(f"{p}:configuration_changed")
                    self.unverified.add(p)
            if any(s and s.get("context_variants") for s in (before, after)):
                self.warnings.append(f"{p}:context_variants")
            if any(s and len(s["conflicts"]) > len(s.get("context_variants", ())) for s in (before, after)):
                self.warnings.append(f"{p}:conflicting_definitions")
        self.symbols = {k: pick(v) for k, v in (a.symbols | b.symbols).items()}
        self.edges = a.edges.keys() | b.edges.keys()
        self.delta = defaultdict(dict)
        self.changed_edges = {}
        self.evidence = defaultdict(set)
        self._views = {}
        self.layer_map = self.single_chunk_map = None
        if compare:
            for k in self.symbols:
                if a.symbols.get(k) == b.symbols.get(k) and a.conflicts.get(k) == b.conflicts.get(k):
                    self.delta[k] = dict.fromkeys(b.symbols[k], "unchanged")
                else:
                    self.delta[k] = self._diff(k, a.symbols, b.symbols, False)
            for key in self.edges:
                if (a.edges.get(key) == b.edges.get(key) and
                        all(a.conflicts.get(k) == b.conflicts.get(k) for k in key[:2])):
                    continue
                changes = self._diff(key, a.edges, b.edges, True)
                if all(c == "unchanged" for c in changes.values()):
                    continue
                self.changed_edges[key] = changes
                for p, state in changes.items():
                    if state == "unknown" and self.delta[key[0]].get(p) == "unchanged":
                        self.delta[key[0]][p] = "unknown"
                    elif state not in ("unchanged", "unknown") and self.delta[key[0]].get(p) in ("unchanged", "unknown"):
                        self.delta[key[0]][p] = "modified"
        self.changes = {k: _summary(self.delta[k].values()) for k in self.symbols}

    def _diff(self, key, left, right, edge, *, record=True):
        x, y = left.get(key, {}), right.get(key, {})
        changes = {}
        for p in sorted(x.keys() | y.keys()):
            change = _compare(x.get(p), y.get(p), edge)
            ambiguous = False
            for k in (key[:2] if edge else [key]):
                old = self.a.conflicts.get(k, {}).get(p)
                new = self.b.conflicts.get(k, {}).get(p)
                if (old or new) and (change != "unchanged" or old != new):
                    ambiguous = True
            if (ambiguous or (p in self.unverified and change != "unchanged")
                    or (p in self.selection_changed and change in ("added", "removed"))):
                change = "unknown"
            elif record and edge and change != "unchanged":
                self.evidence[key[0]].add("relations")
            elif record and not edge and change == "modified" and x[p].odr != y[p].odr:
                self.evidence[key].add("compiled")
            changes[p] = change
        return changes

    def scoped_changes(self, key, before, after):
        if not self.compare:
            return {}
        if before.keys() == self.a.symbols.get(key, {}).keys() and after.keys() == self.b.symbols.get(key, {}).keys():
            return self.delta[key]
        return {p: self.delta[key].get(p, state)
                if p in before and p in after or self.delta[key].get(p) == "unknown" else state
                for p, state in self._diff(key, {key: before}, {key: after}, False, record=False).items()}

    def node(self, key, members=None):
        old, new = self.a, self.b
        before, after = members if members is not None else (old.symbols.get(key, {}), new.symbols.get(key, {}))
        sym = (pick(after) or pick(before)) if members is not None else self.symbols[key]
        changes = self.scoped_changes(key, before, after) if members is not None else self.delta.get(key, {})
        old_conflicts, new_conflicts = (side.conflicts.get(key, {}).keys() for side in (old, new))
        old_contexts, new_contexts = (side.contexts.get(key, set()) for side in (old, new))
        if members is not None:
            old_conflicts, new_conflicts = old_conflicts & before.keys(), new_conflicts & after.keys()
            old_contexts, new_contexts = old_contexts & before.keys(), new_contexts & after.keys()
        unknown, external = (sum(counts.get(key, {}).get(p, 0) for p in after)
                             for counts in new.unresolved_profiles) if members is not None else (
                                 new.unknown[key], new.external[key])
        row = dict(id=key, name=sym.name, kind=sym.kind, change=_summary(changes.values()),
                   profiles=sorted(before.keys() | after.keys()), count=1, expandable=False,
                   before=old.anchor(pick(before).at) if before else None,
                   after=new.anchor(pick(after).at) if after else None,
                   signature=sym.signature, unknown=unknown, external=external,
                   conflict=bool(old_conflicts or new_conflicts))
        if self.compare:
            row["profile_changes"] = changes
            # An included macro or a new call target can change the compiled
            # graph while the selected file's text diff is completely empty.
            if key in self.evidence and row["before"] and row["after"] and all(
                    row["before"][k] == row["after"][k] for k in ("path", "sha256")):
                row["change_evidence"] = sorted(self.evidence[key])
        if row["conflict"]:
            row["context_variant"] = old_conflicts == old_contexts and new_conflicts == new_contexts
        if sym.unit:
            row["unit"] = sym.unit
        return row

    def edge(self, key, profiles=None, *, projected=False):
        source, target, kind = key
        a, b = self.a.edges.get(key, {}), self.b.edges.get(key, {})
        delta = self.changed_edges.get(key, {})
        # A complete projection can reuse the per-configuration comparison.
        if profiles is not None and (a.keys() != profiles[0] or b.keys() != profiles[1]):
            a = {p: v for p, v in a.items() if p in profiles[0]}
            b = {p: v for p, v in b.items() if p in profiles[1]}
            if not a and not b:
                return None
            if projected and self.compare:
                changes = self._diff(key, {key: a}, {key: b}, True, record=False)
                delta = {p: "unknown" if delta.get(p) == "unknown" else state for p, state in changes.items()}
            else:
                delta = {p: v for p, v in delta.items() if p in a or p in b}
        def count(side):
            return len({(*at[:3], *at[4]) for sites in side.values() for at in sites})
        return dict(source=source, target=target, kind=kind, change=_summary(delta.values()),
                    before_count=count(a), after_count=count(b), profiles=sorted(a.keys() | b.keys()),
                    added_profiles=sorted(p for p in delta if delta[p] == "added"),
                    removed_profiles=sorted(p for p in delta if delta[p] == "removed"),
                    before=self.a.anchor(pick(a)[0]) if a else None,
                    after=self.b.anchor(pick(b)[0]) if b else None)

    def shortest(self, start, target):
        if start not in self.b.symbols or target not in self.b.symbols:
            raise IndexError("symbol_not_found", "Select symbols from the requested commit")
        paths = {}
        for p in sorted(self.b.symbols[start].keys() & self.b.symbols[target].keys()):
            path = self.b.walk([start], p, target=target)
            if path:
                paths[p] = path
        path = min(paths.values(), key=lambda v: (len(v), v), default=[])
        return path, sorted(p for p, chain in paths.items() if chain == path)

    def hierarchy(self, view):
        if view not in self._views:
            self._views[view] = Hierarchy(self, view)
        return self._views[view]


class Hierarchy:
    """Aggregate stable leaves, including per-snapshot, per-profile source placements."""
    def __init__(self, pair, view):
        # The comparison already owns its views. Release large graphs on eviction.
        self.pair = proxy(pair)
        self.children = defaultdict(dict)
        self.parent = {}
        self.labels = {}
        self.leaves = defaultdict(dict)
        self.locations = None
        if view == "source":
            self._source(pair)
            return
        rules = pair.b.modules or pair.a.modules
        rules = sorted(((pat, name) for name, patterns in rules.items() for pat in patterns),
                       key=lambda item: (-len(item[0].replace("*", "")), item))
        # Score each distinct path or qualified name once. A plain name
        # cannot match the many project rules containing a literal slash.
        patterns = [(i, pat) for i, (pat, _) in enumerate(rules)]
        short = [(i, pat) for i, pat in patterns if "/" not in pat or "[" in pat]

        @cache
        def first(text):
            choices = patterns if "/" in text else short
            return next((i for i, pat in choices if fnmatchcase(text, pat)), len(rules))

        owners = {sym.parent for sym in pair.symbols.values()}
        for key, sym in pair.symbols.items():
            groups = self._owners(sym, key in owners)
            best = min(first(sym.at[0]), first(sym.name))
            for kind, name in groups:
                if kind in {"function", "method"}:
                    best = min(best, first(name))
            if best < len(rules):
                groups.insert(0, ("module", rules[best][1]))
            elif not groups or groups[0][0] != "namespace":
                groups.insert(0, ("directory", str(PurePosixPath(sym.at[0]).parent)))
            if sym.unit:
                groups.append(("instances", sym.name))
            self._place(key, groups)

    def _place(self, key, groups):
        parent, trail = None, []
        for kind, name in groups:
            group = file_id(name) if kind == "file" else identity(f"{parent}/{kind}/{name}")
            self.labels[group] = (kind, name)
            self.children[parent][group] = None
            self.parent[group] = parent
            self.leaves[group][key] = None
            trail.append(group)
            parent = group
        self.children[parent][key] = None
        self.parent[key] = parent
        self.leaves[key][key] = None
        return (*trail, key)

    def _source(self, pair):
        self.locations = ({}, {})

        @cache
        def folders(filename, bare_file):
            path = PurePosixPath(filename)
            parts = tuple(("directory", name) for name in path.parts[:-1])
            return parts if bare_file else (*parts, ("file", str(path)))

        for key, representative in pair.symbols.items():
            paths = {}
            canonical = (key,)
            for snap, locations in zip((pair.a, pair.b), self.locations):
                variants = snap.symbols.get(key, {})
                if not variants:
                    continue
                locations[key] = {}
                for profile, sym in variants.items():
                    groups = folders(sym.at[0], sym.kind == "file")
                    if sym.unit:
                        groups = (*groups, ("instances", sym.name))
                    if groups not in paths:
                        paths[groups] = self._place(key, groups)
                    locations[key][profile] = paths[groups]
                    if sym == representative:
                        canonical = paths[groups]
            # Search and neighbor trails still expose the representative path.
            self.parent[key] = canonical[-2] if len(canonical) > 1 else None

    def _symbols_at(self, key, focus):
        sides = []
        for snap, places in zip((self.pair.a, self.pair.b), self.locations):
            variants = snap.symbols.get(key, {})
            sides.append({p: variants[p] for p, path in places.get(key, {}).items() if focus in path})
        return sides

    def _source_projection(self, subset, places, focus):
        leaves = {key for node in subset for key in self.leaves[node]}
        projected = {}
        for key in leaves:
            previous = node = None
            for profile, trail in places.get(key, {}).items():
                if trail is not previous:
                    previous = trail
                    node = (next((ancestor for ancestor in reversed(trail) if ancestor in subset), None)
                            if not focus or focus in trail else None)
                if node:
                    projected.setdefault(key, {})[profile] = node
        return projected

    def source_connections(self, subset, focus=None, *, target=None):
        """Project side/profile evidence using independent endpoint scopes for explicit sites."""
        for side, (snap, places) in enumerate(zip((self.pair.a, self.pair.b), self.locations)):
            sources = self._source_projection(subset, places, focus)
            targets = sources if target is None else self._source_projection({target}, places, focus)
            for key, profiles in snap.edges.items():
                left, right = sources.get(key[0]), targets.get(key[1])
                if left and right:
                    for profile, sites in profiles.items():
                        a, b = left.get(profile), right.get(profile)
                        if a and b and (target is not None or a != b or a == key[0] == key[1]):
                            yield side, (a, b, key[2]), key, profile, sites

    def _owners(self, sym, has_children):
        owners, seen = [], {sym.id}
        parent = self.pair.symbols.get(sym.parent)
        while parent and parent.id not in seen:
            seen.add(parent.id)
            owners.append((parent.kind, parent.name))
            parent = self.pair.symbols.get(parent.parent)
        owners.reverse()
        # Keep a callable and its local declarations on the same branch.
        if has_children or sym.kind in {"class", "struct", "namespace"}:
            owners.append((sym.kind, sym.name))
        return owners

    def trail(self, focus):
        result = []
        while focus:
            result.append({"id": focus, "name": self.labels[focus][1]})
            focus = self.parent.get(focus)
        return result[::-1]

    def impact_paths(self, witnesses, toward):
        """Keep one closest witness per placement and the steps needed to follow it."""
        @cache
        def trail_ids(parent):
            return tuple(p["id"] for p in self.trail(parent))

        def placement(side, key, profile):
            if self.locations is not None:
                return self.locations[side][key][profile][:-1]
            return trail_ids(self.parent[key])

        closest = defaultdict(dict)
        for side, seen in enumerate(witnesses):
            for profile, reached in seen.items():
                for key, distance in reached.items():
                    place = (side, placement(side, key, profile))
                    choice = (distance, profile)
                    choices = closest[key]
                    if place not in choices or choice < choices[place]:
                        choices[place] = choice

        # An intermediate node may use another profile for its own closest
        # placement. Keep this path's profile there as well, including its root.
        paths = defaultdict(dict)
        for key, places in closest.items():
            for (side, _), (_, profile) in places.items():
                state = (side, profile)
                here = key
                while state not in paths[here]:
                    next_key = toward[side][profile].get(here)
                    step = dict(side="ab"[side], trail=list(placement(side, here, profile)),
                                distance=witnesses[side][profile][here], profile=profile)
                    paths[here][state] = step
                    if next_key is None:
                        break
                    step["toward"] = next_key
                    here = next_key
        return {key: sorted(steps.values(), key=lambda step: (
                    step["side"], step["trail"], step["distance"], step["profile"]))
                for key, steps in paths.items()}

    def node(self, key, focus=None):
        if key not in self.labels:
            members = self._symbols_at(key, focus) if self.locations is not None and focus else None
            return self.pair.node(key, members)
        pair = self.pair
        kind, name = self.labels[key]
        members = self.leaves[key]
        profiles = set()
        unknown = 0
        conflict = False
        changes = []
        for k in members:
            if self.locations is not None:
                a, b = self._symbols_at(k, key)
                profiles.update(a.keys() | b.keys())
                counts = pair.b.unresolved_profiles[0].get(k, {})
                unknown += sum(counts.get(p, 0) for p in b)
                conflict |= any(p in pair.a.conflicts.get(k, ()) for p in a) or any(
                    p in pair.b.conflicts.get(k, ()) for p in b)
                changes.extend(pair.scoped_changes(k, a, b).values())
            else:
                profiles.update(pair.a.symbols.get(k, ()))
                profiles.update(pair.b.symbols.get(k, ()))
                unknown += pair.b.unknown[k]
                conflict |= k in pair.a.conflicts or k in pair.b.conflicts
                changes.append(pair.changes[k])
        state = _summary(changes)
        return dict(id=key, name=name, kind=kind, count=len(members), expandable=True,
                    change=state, profiles=sorted(profiles), conflict=conflict, unknown=unknown,
                    before=pair.a.position(key), after=pair.b.position(key))

    def relations(self, subset, focus=None):
        grouped = defaultdict(dict)
        if self.locations is not None:
            for side, aggregate, edge, profile, _ in self.source_connections(subset, focus):
                members = grouped[aggregate]
                if edge not in members:
                    members[edge] = (set(), set())
                members[edge][side].add(profile)
        else:
            lookup = {key: parent for parent in subset for key in self.leaves[parent]}
            for edge in self.pair.edges:
                source, target, kind = edge
                a, b = lookup.get(source), lookup.get(target)
                if a and b and (a != b or a == source == target):
                    grouped[a, b, kind][edge] = None

        def changed_edge(edge, members):
            changes = self.pair.changed_edges.get(edge, {})
            if members is None:
                return bool(changes)
            a, b = members
            return bool(changes.keys() & (a | b) or (self.pair.compare and a != b))

        # Under a page budget preserve changed links first, then reach each
        # visible endpoint before filling in the denser part of the graph.
        changed = {k for k, edges in grouped.items() if any(changed_edge(e, p) for e, p in edges.items())}
        covered = {v for k in changed for v in k[:2]}
        ordered = sorted(grouped, key=lambda k: (-len(grouped[k]), k))
        representatives = set()
        for k in ordered:
            if k[0] != k[1] and (k[0] not in covered or k[1] not in covered):
                representatives.add(k)
                covered.update(k[:2])
        for key in sorted(ordered, key=lambda k: (k not in changed, k not in representatives)):
            # The initial source link of a changed aggregate should lead to
            # evidence of the change, not an unrelated unchanged call.
            edges = grouped[key]
            keys = sorted(edges, key=lambda k: (not changed_edge(k, edges[k]), k))
            rows = [self.pair.edge(k, edges[k], projected=self.locations is not None) for k in keys]
            result = dict(rows[0], source=key[0], target=key[1], relations=len(rows))
            if len(rows) > 1:
                for field in ("before_count", "after_count"):
                    result[field] = sum(row[field] for row in rows)
                for field in ("profiles", "added_profiles", "removed_profiles"):
                    result[field] = sorted({p for row in rows for p in row[field]})
                for field in ("before", "after"):
                    result[field] = next((row[field] for row in rows if row[field]), None)
                result["change"] = _summary(row["change"] for row in rows)
            yield result
