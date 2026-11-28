"""The chief-of-staff agent image (design-v3 2.4, 2.5).

One container per run, started by the shell's `Run` object on an image tag.
It serves the versioned seam (`server.py`) on port 8080, keeps no key and
nothing on disk, and reaches only the five names the shell answers
(`names.py`).
"""
