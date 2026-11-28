# The seam's contract, by version

Examples of every request the shell's `Run` object sends an agent image, and
every reply an image sends back, one directory per seam version
(design-v3 2.4, ADR-017). Both sides' tests read them:

- `agent/tests/test_seam_contract.py`: the image's own models accept each
  request, and what the image sends has each reply's shape;
- `shell/test/agent-seam.test.ts`: the Worker reads each reply and info,
  and sends requests of each request's shape, for every version in
  `ACCEPTED_SEAMS` (`shell/src/agent/seam.ts`).

A version's directory is never edited once an image speaking it has been
released: a Worker release must keep reading the previous image, so a change
is a new version, added beside the old one. Every value is made up.
