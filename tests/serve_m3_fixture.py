"""Serve two versions of the bundled example through the real read-only API."""
import argparse
import json
import os
from pathlib import Path
import tempfile

from codeweave.app import create_app
from codeweave.atlas_build import build
from codeweave.demo import create_demo
import uvicorn


ROOT = Path(__file__).resolve().parents[1]


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--port", type=int, default=18329)
    args = cli.parse_args()
    with tempfile.TemporaryDirectory(prefix="codeweave-map-demo-") as tmp:
        state = Path(tmp)
        repo = create_demo(state/"example", ROOT/"examples/workspace", compare=True)
        config = state/"config.json"
        config.write_text(json.dumps(dict(
            project="example", name="Workshop", repository=str(repo),
            profiles={"default": str(repo/"compile_commands.json")},
            analyzer=os.environ["CODEWEAVE_ANALYZER"], resource_dir=os.environ["CODEWEAVE_RESOURCE_DIR"],
            modules={"Entry": ["main.cpp"], "Worker": ["worker.cpp"], "Headers": ["*.hpp"]})))
        db = state/"map.sqlite3"
        a, b = build(db, config, ["main"], history=True)
        if any(p["state"] != "ready" for r in (a, b) for p in r["profiles"]):
            raise RuntimeError("Demo indexing failed. Check the Clang toolchain and Bubblewrap.")
        print(f"Open http://127.0.0.1:{args.port}/?atlas=1&a={a['sha']}&b={b['sha']}", flush=True)
        uvicorn.run(create_app(frontend=ROOT/"frontend/dist", atlas=db), host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
