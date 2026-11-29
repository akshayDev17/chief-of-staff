"""M3's proof runs: one real model call through the shell, then a wait.

  make_proof_agent(client, model?, hold?)   matches one made-up form question
      to the fact that answers it, on the model the user chose for the
      "Matching questions" task; when no fact does, asks the run's user
      (ask_owner) and replies with their answer. With hold, it holds its
      container open for the answer first, as a browser run will.
  make_proof_email_agent(client, model?)   waits for an email with a code
      (await_email) and replies with the code; when none comes in time, it
      takes await_email's defined next step and asks the user for the code
      (ask_owner).

The waiting tools sit on the run's own root agent, never inside an agent
wrapped as a tool, whose throwaway session could not be resumed (design-v3
2.6).
"""

import httpx
from google.adk.agents import LlmAgent
from google.adk.models import BaseLlm

from ..models import task_model
from ..prompts import read_prompt
from ..waits import ask_owner_tool, await_email_tool

TASK = "match"


def make_proof_agent(client: httpx.AsyncClient, model: BaseLlm | None = None, hold: bool = False) -> LlmAgent:
    return LlmAgent(
        name="proof",
        model=model or task_model(TASK),
        instruction=read_prompt("proof", "instruction"),
        description=read_prompt("proof", "description"),
        tools=[ask_owner_tool(client, hold=hold)],
    )


def make_proof_email_agent(client: httpx.AsyncClient, model: BaseLlm | None = None) -> LlmAgent:
    return LlmAgent(
        name="proof_email",
        model=model or task_model(TASK),
        instruction=read_prompt("proof_email", "instruction"),
        description=read_prompt("proof_email", "description"),
        tools=[await_email_tool(client), ask_owner_tool(client)],
    )
