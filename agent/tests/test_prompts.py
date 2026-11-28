import shutil

import pytest

from cos_agent.prompts import PROMPTS_DIR, prompts_digest, prompts_version, read_prompt, read_versions


def test_the_shipped_prompts_carry_their_label():
    # Fails when a prompt changed without a new label: add the next number
    # with the digest the error names to cos_agent/prompts/versions.json.
    assert prompts_version() == f"prompts-v{max(read_versions())}"


def test_labels_count_up_from_one_and_never_repeat_a_digest():
    versions = read_versions()
    assert sorted(versions) == list(range(1, len(versions) + 1))
    assert len(set(versions.values())) == len(versions)


def test_a_prompt_changed_without_a_new_label_is_refused(tmp_path):
    root = tmp_path / "prompts"
    shutil.copytree(PROMPTS_DIR, root)
    (root / "proof" / "instruction.md").write_text("Something else entirely.\n")
    with pytest.raises(RuntimeError, match="without a new label"):
        prompts_version(root)


def test_a_new_label_names_the_changed_set(tmp_path):
    root = tmp_path / "prompts"
    shutil.copytree(PROMPTS_DIR, root)
    (root / "proof" / "instruction.md").write_text("Something else entirely.\n")
    versions = read_versions(root)
    (root / "versions.json").write_text(
        "{" + ", ".join(f'"{n}": "{d}"' for n, d in {**versions, max(versions) + 1: prompts_digest(root)}.items()) + "}"
    )
    assert prompts_version(root) == f"prompts-v{max(versions) + 1}"


def test_each_agent_has_an_instruction_and_a_description():
    assert read_prompt("proof", "instruction")
    assert read_prompt("proof", "description")
    with pytest.raises(ValueError):
        read_prompt("proof", "secrets")
