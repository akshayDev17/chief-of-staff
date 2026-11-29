"""The proof run's agent: one real model call through the shell (M3).

It matches one made-up form question to the fact that answers it, on the
model the user chose for the "Matching questions" task. T22 adds its wait.
"""

from google.adk.agents import LlmAgent
from google.adk.models import BaseLlm

from ..models import task_model
from ..prompts import read_prompt

TASK = "match"


def make_proof_agent(model: BaseLlm | None = None) -> LlmAgent:
    return LlmAgent(
        name="proof",
        model=model or task_model(TASK),
        instruction=read_prompt("proof", "instruction"),
        description=read_prompt("proof", "description"),
    )
