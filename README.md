# MindTree archive

`app.json` is the update catalog MindTree reads when the user clicks
**Check for updates** (Settings → Models). The app fetches it from:

```
https://raw.githubusercontent.com/qarisoft/mindtree_archive/refs/heads/main/app.json
```

Commit and push a change here and every MindTree install sees it on its
next check. Nothing else needs to be deployed.

`last_update` is the UTC time of the last release. `publish.mjs` and the
app release workflow set it; set it yourself when you edit the file by hand.

## Adding a model

Append an entry to `models`:

```json
{
  "id": "model_v6.0_30000",
  "name": "Hadith NER v6.0 (30000 steps)",
  "version": "6.0.30",
  "date": "2026-10-01",
  "url": "https://drive.google.com/file/d/<FILE_ID>/view?usp=drive_link",
  "sizeBytes": 45000000,
  "sha256": "<sha256 of the zip>",
  "minAppVersion": "0.1.18",
  "notes": "What changed."
}
```

- `id`: unique and never reused. It is the folder name on the user's disk.
  To ship a fixed version of a model, give it a new `id`.
- `url`: a direct download URL, or a Google Drive share link (the app
  converts `drive.google.com/file/d/<id>/...` links itself). The file must
  be shared as "Anyone with the link".
- The zip must contain `model.onnx` and `tokenizer.json`, either at the top
  level or inside a single folder.
- `sizeBytes` / `sha256`: of the zip file. The app refuses a download whose
  sha256 doesn't match. Get them with:
  ```
  certutil -hashfile model.zip SHA256        (Windows)
  sha256sum model.zip                        (Git Bash / Linux)
  ```
- `minAppVersion`: optional. Older app versions list the model but can't
  download it and ask the user to update the app.

## Releasing an app version

Add an entry to `app.releases` (any order; the highest `version` wins):

```json
{ "version": "0.2.0", "date": "2026-10-01", "notes": "...", "downloadUrl": "https://..." }
```

Users on an older version see "MindTree 0.2.0 is available" with the
notes and a **Download** button that opens `downloadUrl` in their browser.

## Publishing packs

Put the packer's output in `packs/<dataset>/`, then:

```
node publish.mjs                          # dry run
node publish.mjs --yes --notes "..."      # release, update app.json, commit, push
```

It also finishes releases left as drafts or missing files, and pushes only
after every download URL answers. Add `--app` to publish the installers in
`packs/app/` too. A published file is never replaced.
