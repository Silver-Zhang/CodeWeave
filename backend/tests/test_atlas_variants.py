"""Exercise Atlas assembly with synthetic cached TU fragments."""

import pytest

from codeweave import atlas_store as store
from codeweave.atlas_facts import assemble


TOKEN = "a" * 64
LEFT = ["left.hpp", 1, 12]
RIGHT = ["right.hpp", 3, 12]


def fragment(db, location, *, token=TOKEN, odr=0):
    symbol = ["inline", "identical", "function", "int ()", None,
              location, location, token, odr, None]
    return store.save(db, {"symbols": [symbol], "edges": []})


def test_equivalent_inline_definitions_keep_each_anchor_and_tu(tmp_path):
    with store.connect(tmp_path / "atlas.db", "42", create="Synthetic") as (db, *_):
        left = fragment(db, LEFT)
        right = fragment(db, RIGHT)
        units = {"c.cpp": {"parts": [right]}, "b.cpp": {"parts": [left]},
                 "a.cpp": {"parts": [left]}}
        profile = assemble(db, units)

        assert profile["conflicts"] == {}
        assert profile["symbols"] == 1
        assert profile["locations"] == {"inline": [
            {"location": LEFT, "units": ["a.cpp", "b.cpp"]},
            {"location": RIGHT, "units": ["c.cpp"]},
        ]}
        assert assemble(db, dict(reversed(list(units.items())))) == profile
        assert store.read(db, profile["parts"][0])["symbols"][0][6] in (LEFT, RIGHT)


@pytest.mark.parametrize(("token", "odr"), [
    ("b" * 64, 0), (TOKEN, 123), (TOKEN, None), (None, 0), ("", 0),
])
def test_only_complete_matching_token_and_odr_can_merge_anchors(tmp_path, token, odr):
    with store.connect(tmp_path / "atlas.db", "42", create="Synthetic") as (db, *_):
        units = {"a.cpp": {"parts": [fragment(db, LEFT)]},
                 "b.cpp": {"parts": [fragment(db, RIGHT, token=token, odr=odr)]}}
        profile = assemble(db, units)

    assert sorted(profile["conflicts"]["inline"], key=lambda item: item["location"]) == [
        {"location": tuple(LEFT), "token": TOKEN, "odr": 0, "units": ["a.cpp"]},
        {"location": tuple(RIGHT), "token": token, "odr": odr, "units": ["b.cpp"]},
    ]


@pytest.mark.parametrize(("token", "odr"), [(TOKEN, None), (None, 0), ("", 0)])
def test_matching_incomplete_evidence_does_not_merge_anchors(tmp_path, token, odr):
    with store.connect(tmp_path / "atlas.db", "42", create="Synthetic") as (db, *_):
        units = {"a.cpp": {"parts": [fragment(db, LEFT, token=token, odr=odr)]},
                 "b.cpp": {"parts": [fragment(db, RIGHT, token=token, odr=odr)]}}
        profile = assemble(db, units)

    assert {item["location"] for item in profile["conflicts"]["inline"]} == {tuple(LEFT), tuple(RIGHT)}


def test_conflict_preserves_each_variant_locations_and_owners(tmp_path):
    with store.connect(tmp_path / "atlas.db", "42", create="Synthetic") as (db, *_):
        units = {"a.cpp": {"parts": [fragment(db, LEFT)]},
                 "b.cpp": {"parts": [fragment(db, RIGHT)]},
                 "c.cpp": {"parts": [fragment(db, RIGHT, odr=123)]}}
        profile = assemble(db, units)

    variants = sorted(profile["conflicts"]["inline"], key=lambda item: item["odr"])
    assert variants == [
        {"location": tuple(LEFT), "token": TOKEN, "odr": 0, "units": ["a.cpp", "b.cpp"],
         "locations": [{"location": LEFT, "units": ["a.cpp"]},
                       {"location": RIGHT, "units": ["b.cpp"]}]},
        {"location": tuple(RIGHT), "token": TOKEN, "odr": 123, "units": ["c.cpp"]},
    ]
    assert profile["locations"]["inline"] == [
        {"location": LEFT, "units": ["a.cpp"]},
        {"location": RIGHT, "units": ["b.cpp", "c.cpp"]},
    ]


def test_conflict_can_share_one_physical_anchor(tmp_path):
    with store.connect(tmp_path / "atlas.db", "42", create="Synthetic") as (db, *_):
        units = {"a.cpp": {"parts": [fragment(db, LEFT)]},
                 "b.cpp": {"parts": [fragment(db, LEFT, odr=123)]}}
        profile = assemble(db, units)

    assert {item["odr"] for item in profile["conflicts"]["inline"]} == {0, 123}
    assert "inline" not in profile.get("locations", {})
