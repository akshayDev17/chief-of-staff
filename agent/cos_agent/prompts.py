"""Prompts and agent instructions, shipped in the image with a version label
(design-v3 2.5, ADR-017).

Each agent's instruction and description are files beside each other under
`prompts/<agent>/`. They are generic: nothing about any user. The whole set
carries one label, `prompts-v<N>`, recorded on every run, so a change in
behaviour can be traced to a prompt change. They have no release of their
own: they ship in, and roll back with, the image.

`prompts/versions.json` maps each label number to the SHA-256 of the set it
names (`prompts_digest`). It is append-only: changing any prompt file means
adding the next number with the new digest; a test fails until that is done,
and the image refuses to start on a set no label names.

  prompts_digest(root) -> str        the set's SHA-256
  prompts_version(root) -> str       its label, e.g. "prompts-v1"
  read_prompt(agent, kind) -> str    one agent's instruction or description
"""

import hashlib
import json
from pathlib import Path

PROMPTS_DIR = Path(__file__).parent / "prompts"
VERSIONS_FILE = "versions.json"


def prompts_digest(root: Path = PROMPTS_DIR) -> str:
    """The SHA-256 of every prompt file under `root`, by relative path and content."""
    digest = hashlib.sha256()
    for path in sorted(p for p in root.rglob("*") if p.is_file() and p.name != VERSIONS_FILE):
        digest.update(path.relative_to(root).as_posix().encode() + b"\0")
        digest.update(path.read_bytes() + b"\0")
    return digest.hexdigest()


def read_versions(root: Path = PROMPTS_DIR) -> dict[int, str]:
    """Each label number and the digest of the set it names."""
    raw = json.loads((root / VERSIONS_FILE).read_text())
    return {int(number): digest for number, digest in raw.items()}


def prompts_version(root: Path = PROMPTS_DIR) -> str:
    """The label of the prompt set in `root`; refuses a set no label names."""
    digest = prompts_digest(root)
    named = [number for number, d in read_versions(root).items() if d == digest]
    if not named:
        raise RuntimeError(
            f"the prompt files changed without a new label: add the next number with digest {digest} to {VERSIONS_FILE}"
        )
    return f"prompts-v{max(named)}"


def read_prompt(agent: str, kind: str, root: Path = PROMPTS_DIR) -> str:
    """One agent's `instruction` or `description`, as written."""
    if kind not in ("instruction", "description"):
        raise ValueError(f"no prompt kind {kind}")
    return (root / agent / f"{kind}.md").read_text().strip()
