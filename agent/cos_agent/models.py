"""Every model call goes to models.cos, by task (design-v3 1.4, 1.5).

The image names no model and holds no key. It asks models.cos for a call
for one of the app's tasks (the `model` field is the task's id, such as
`match`); the shell's model proxy routes it to the model the run's user
chose for that task, with that user's own OpenRouter key, budget stop,
fallback and usage ledger (M2's pipeline), and returns OpenRouter's reply.
The request is OpenAI's chat-completions format, which OpenRouter takes, so
ADK's LiteLLM connector speaks it unchanged.
"""

from google.adk.models.lite_llm import LiteLlm

from .names import name_url

# LiteLLM's openai client insists on a key; models.cos ignores it and adds
# the user's own, so this word is all the container ever holds.
NO_KEY = "none"

# Never retried here: every call models.cos sends is a ledger row and may
# cost the user, a refusal (a spent budget, no model for the task) must not
# be asked again, and the proxy already gives a failed call the task's one
# fallback. The openai client would otherwise retry 408, 409, 429 and 5xx
# twice, and LiteLLM has its own retries.
NO_RETRIES = {"max_retries": 0, "num_retries": 0}

# LiteLLM 1.106.2 sends every call that carries tools through its MCP
# handler first, which imports the `mcp` package, an optional dependency of
# LiteLLM's proxy that this image does not install: without this, every call
# with a tool fails with "No module named 'mcp'". ADK runs the agent's tools
# itself, so no call here uses LiteLLM's MCP tools. LiteLLM's own switch
# (main.py, `_skip_mcp_handler`); a LiteLLM upgrade re-checks it (the smoke
# test makes a call with tools through the real image).
NO_MCP = {"_skip_mcp_handler": True}


def task_model(task: str) -> LiteLlm:
    """ADK's model for one task's calls, through models.cos."""
    return LiteLlm(model=f"openai/{task}", api_base=name_url("models.cos", "/v1"), api_key=NO_KEY, **NO_RETRIES, **NO_MCP)
