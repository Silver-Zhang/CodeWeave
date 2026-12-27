"""Optional stdio adapter. The SDK owns negotiation, framing and shutdown."""
import json
from pathlib import Path
from typing import Literal

from codeweave.atlas import PARAMETERS, query_tool
from codeweave.index import IndexError


def serve(database: Path) -> None:
    try:
        from mcp.server.fastmcp import FastMCP
        from mcp.types import ToolAnnotations
    except ImportError as exc:
        raise IndexError("missing_dependency", "Install codeweave-local[mcp] for stdio") from exc

    server = FastMCP("CodeWeave")

    @server.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    def code_map(
        op: Literal["versions", "overview", "locate", "neighbors", "sites", "source",
                    "paths", "diff", "impact"],
        b: str | None = None, a: str | None = None, q: str | None = None,
        profile: str | None = None, view: str | None = None, focus: str | None = None,
        target: str | None = None, path: str | None = None, line: int | None = None,
        direction: str | None = None, kind: str | None = None, depth: int | None = None,
        changes: str | None = None, edges: Literal["0"] | None = None,
        offset: int | None = None, limit: int | None = None,
    ) -> str:
        """Query a pinned C++ code map. Pass the full SHA as b. Use versions if unknown.
        Read known source directly. To find an entry, use locate(q,limit=2), then verify
        source(path,line). For calls use neighbors(focus) or sites(focus,target) with IDs.
        diff(a,b) shows changed relationships. Use impact(a,b) for potential
        effects or overview(a,b) for the full layout. Use edges="0" for a small overview
        or diff tree. Drill down with focus.
        paths(focus,target) is static reachability in one configuration, not an execution trace.
        Partial maps and unresolved calls do not establish absence. Use next_offset for offset.
        Read up to 12 items. For brief pages use versions(b) for profile states, profile for
        per-configuration evidence, and sites for exact relations. warning_counts summarizes
        incomplete or conflicting profiles. Missing coverage cannot rule out relevant tests.
        """
        request = {k: v for k, v in locals().items() if k in PARAMETERS and v is not None}
        result = query_tool(database, request)
        return json.dumps(result, ensure_ascii=False, separators=(",", ":"))

    server.run(transport="stdio")
