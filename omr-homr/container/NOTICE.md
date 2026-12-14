# Notices

This folder (`omr-homr/`: the Worker in `src/`, the container in `container/` — `app.py`, `Dockerfile`,
`requirements.txt` — the README, the config files and this file) is licensed under the GNU Affero General
Public License, version 3 (`LICENSE`, the AGPL-3.0 text as shipped with homr). It may be published as source on its own.

It uses, unchanged and installed from PyPI by pinned version:

- **homr** 1.0.0 — Optical Music Recognition, © Christian Liebhardt and contributors,
  https://github.com/liebharc/homr. The code in `homr/` is licensed under AGPL-3.0 with an additional
  permission for closed-source apps (`LICENSE_EXCEPTION.md` in homr's package / repository).
  Uses homr (https://github.com/liebharc/homr), licensed under AGPL-3.0.
- **homr model weights** (segmentation, transformer, staff-relation and number-reader ONNX files, downloaded
  by `homr --init` while the image is built) — licensed under CC BY-SA 4.0 (homr's `LICENSE_WEIGHTS.md`).
  For the licences of the training data behind the weights see homr's `LICENSE_FAQ.md`.

homr's own documentation asks research users to cite oemer (https://github.com/BreezeWhite/oemer) and
Polyphonic-TrOMR (https://github.com/NetEase/Polyphonic-TrOMR).

What `app.py` does with homr: it imports homr and calls `homr.main.process_image`. To read a page again after
homr's known crash in its time-signature / bar-number reader, it routes the one name
`homr.staff_parsing.read_numbers` through a switch at run time (no homr file is changed or copied); with the
switch off homr runs exactly as installed.
