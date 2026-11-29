# agent/: the Python release unit, shipped as one container image. Every
# install comes from uv.lock, which pins each dependency to an exact version
# with its hashes.

.PHONY: test check image smoke

# Fails when pyproject.toml and uv.lock disagree, then installs from the lock.
check:
	uv lock --check
	uv sync --locked

# LiteLLM would otherwise fetch its price list from the internet at import.
test: check
	LITELLM_LOCAL_MODEL_COST_MAP=True uv run --locked pytest

# The image, for linux/amd64 (the platform Cloudflare Containers run), with
# its tag baked in. TAG defaults to a local build's name.
TAG ?= agent-local
IMAGE ?= chief-of-staff-agent:$(TAG)
image:
	docker build --platform linux/amd64 --build-arg COS_IMAGE_TAG=$(TAG) -t $(IMAGE) .

# The real image on an internal network with no internet, beside a stand-in
# for the five names (smoke/run.sh). Touches no account.
smoke: image
	smoke/run.sh $(IMAGE) $(TAG)
