# Global model tab

Run `/reload` to enable this personal extension. `/model` and Ctrl+L open on the
`global.` tab, which shows available model IDs beginning with the exact `global.`
prefix. Tab cycles through `global.`, `all`, and `scoped` when scoped models exist.
Search text is preserved between tabs. With no global models, Tab still reaches
all available models.

Model selection, Ctrl+S to save a default, catalog refresh, and cancellation use
Pi's existing selector. This does not change your default model or model-cycling
configuration.

The extension wraps private scope methods on Pi's exported model selector and
restores them on shutdown/reload. Tested against Pi 1.1.0; future selector changes
may require updating this bridge. No installed Pi files are modified.

## Verification

```sh
node --test ~/.pi/agent/extensions/global-models/test.mjs
python3 ~/.pi/agent/extensions/global-models/smoke.py
```

The component tests cover prefix filtering, tab cycling, search, selection,
saving defaults, empty catalogs, refresh, focus, narrow rendering, and lifecycle.
The PTY smoke test runs the installed CLI with temporary configuration and checks
`/model`, Tab, Ctrl+L, `/reload`, and exit. Neither test submits model requests.

To reproduce the default-tab regression against the unmodified selector:

```sh
PI_GLOBAL_MODELS_BASELINE=1 node --test \
  --test-name-pattern='global prefix tab is the default' \
  ~/.pi/agent/extensions/global-models/test.mjs
```

That check is expected to fail because the unmodified selector opens on `all`.
