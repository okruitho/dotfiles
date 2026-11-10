# Collapsed turns

After Pi settles, combine a completed turn's tool calls, thinking, and intermediate
assistant messages into one expandable **Work** row. The question and final answer
stay visible. Active turns keep their normal live progress display.

- **Ctrl+O** cycles through the Work summary, one line per tool call, full details,
  and back to the summary. Thinking stays collapsed in the per-call view.
- Click a Work row to open/close that group in fullscreen mode.
- Click an individual call to expand just its output; click it again to collapse.
- The full-detail view shows the original thinking, commentary, and tool output.
- Warnings and extension notices stay visible. Tool errors and interruptions are
  indicated in the summary.
- Saved history is collapsed on startup and `/reload`.

This only changes terminal rendering, not model context or saved/exported messages.
It works alongside `one-line-thinking.ts` and `one-line-tools.ts`.

Pi has no public transcript-grouping API. The small bridge in `index.ts` uses
`InteractiveMode`'s rendering methods and component fields, verified with Pi 1.1.0.
Re-run the tests after upgrading Pi. Fullscreen mode gives the cleanest result;
regular terminal mode cannot retract content already in terminal scrollback.

## Tests

```sh
node --test ~/.pi/agent/extensions/collapsed-turns/test.mjs
python3 ~/.pi/agent/extensions/collapsed-turns/smoke.py
```

The smoke test opens the installed Pi in a pseudo-terminal with a temporary saved
session. It checks history rendering, Ctrl+O, `/reload`, and shutdown without
sending any model requests. It disables other extensions for the test.
