"""The five names the container reaches (design-v3 2.4).

Each is a virtual host the shell's `Run` object answers through Cloudflare's
outbound intercept, for this run's own user only. The container starts with
the public internet switched off, so nothing else resolves. Plain HTTP:
the request never leaves Cloudflare.

  sessions.cos  the run's memory: its ADK session, kept in its `Run` object
  hub.cos       the user's knowledge hub
  vault.cos     a credential, at the moment it is typed
  models.cos    every model call, through the shell's model proxy
  files.cos     resume, letters, screenshots, saved browser state
"""

NAMES = ("sessions.cos", "hub.cos", "vault.cos", "models.cos", "files.cos")


def name_url(name: str, path: str) -> str:
    """The URL of `path` on one of the five names."""
    if name not in NAMES:
        raise ValueError(f"{name} is not one of the five names the container reaches")
    return f"http://{name}{path}"
