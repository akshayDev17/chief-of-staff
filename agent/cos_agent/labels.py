"""What this image is: its tag, its prompt set's label, its ADK version and
its Chrome version (browser.py).

The tag is baked in when the image is built (`COS_IMAGE_TAG`, from the
Dockerfile's build argument), so the image can say which tag it is and the
shell can check it started the tag it meant to. An image built without one
(a local build) says `unreleased`.
"""

import os
from importlib.metadata import version

from .browser import chrome_version
from .prompts import prompts_version
from .seam import Info

UNRELEASED = "unreleased"


def image_info() -> Info:
    return Info(
        image=os.environ.get("COS_IMAGE_TAG") or UNRELEASED,
        prompts=prompts_version(),
        adk=version("google-adk"),
        chrome=chrome_version(),
    )
