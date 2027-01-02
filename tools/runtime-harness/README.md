# Runtime Harness — full-catalog play-to-game-over gate

Born from the 2027-01-01 red-team review: 87 games had been "verified" for
months with `node --check` (syntax only) and had **never once been run to
their game-over screen**. The first real runtime pass immediately found
games that crash on the first frame and one game whose core loop could
never score or end. This harness is the standing gate that prevents that
class of miss from coming back.

## What it does

For every entry in `games.json` (86 HTML games + the Wreck the Tower WASM
flagship) it launches the game in a **real headless Chrome** (Puppeteer,
Chrome for Testing) served from a local static server, and plays it:

1. **Load** — page loads; uncaught exceptions (`pageerror`) and console
   errors are recorded from the first frame.
2. **Start** — clicks the game's real start affordance (known button ids,
   start/restart-labelled buttons), else canvas tap + Space.
3. **Play** — mixed input: random clicks, arrow/WASD/Space keys, mouse
   moves, taps, and an edge-to-edge pointer sweep (catcher games whose
   only death is catching a hazard need the catcher to keep moving).
4. **Worst-play spam** — hammer one spot in short bursts (stackers breach,
   dodgers stand still and get hit), checking for game-over after every
   burst because Space doubles as action *and* restart in many games.
5. **Idle** — hands off for a few seconds (timers expire on their own).
6. **Force** — calls the game's own end function on `window`
   (`gameOver`/`endGame`/`die`/`hit`/`pop`/…, up to 3 rounds — some death
   functions first consume a shield).
7. **Flood** — batches of rapid clicks at one fixed spot, then a settle
   window. Stacker/merge games breach only under a maximal drop rate at
   one point (measured on neon-merge: ~20 clicks/s at a fixed spot ends
   it in ~9 s; ~6 checked clicks/s never does).
8. **Turbo retry** (fresh page) — `performance.now`/`Date.now` run at 6×
   plus CDP virtual time; the poll keeps sweeping and clicking at drop
   rate (drop cooldowns run on game time, which virtual time burns
   through instantly, so click rate is what floods the box).
9. **Warp retry** (fresh page) — `requestAnimationFrame` is replaced by an
   unthrottled `setTimeout` scheduler on a fabricated clock (+50 ms/tick,
   `performance.now`/`Date.now` pinned to the same virtual clock). This is
   what ends rAF-dt timer/survival rounds. The pointer keeps sweeping
   during the warp poll. Errors that appear **only** under warp are
   flagged in the notes and must be confirmed in real time
   (`--no-warp`) before being counted as game bugs.

Game-over detection, in priority order:

- the game's own state: top-level `state` string (`'over'`, `'end'`, …),
  `S.over`, or `over === true` in the global lexical scope;
- DOM overlays by id (`#over`, `#overOverlay`, `#againBtn`, …) that were
  **not** visible in the load-time baseline (baseline comparison prevents
  false positives from always-in-DOM overlays);
- newly appeared restart / copy-result buttons;
- canvas-drawn text (the harness hooks `fillText`/`strokeText` and scans
  for this catalog's game-over phrases: `GAME OVER`, `RUN OVER`,
  `… WINS!`, `TAP TO … AGAIN`, `COPY RESULT`/`COPY BRAG`, …).

After game over it verifies:

- **Persistence** — a game-owned localStorage key (anything that is not a
  kit/playcount key) was written, **or** the game's source contains a
  best/score `localStorage.setItem`. Games whose best-write is
  conditional (`score > best`) and finish the run at score 0 get
  `PASS_NOTE`, not a free pass.
- **Restart** — clicks the restart affordance (with a real pointer click
  at its coordinates if the synthetic click doesn't take), then proves
  the game left its game-over state: canvas keeps drawing / pixels
  change / overlay hides / state probe leaves `over`. Fragile games that
  legitimately die again inside the probe window still count as
  restart-ok if they provably left the over state at the midpoint.

## Verdicts

| Status | Meaning |
|---|---|
| `PASS` | Reached game over, no uncaught exceptions, persistence written or score readable, restart works. |
| `PASS_NOTE` | Passed with a recorded caveat (conditional best-write not triggered at score 0, game-over only reachable under turbo/warp, or the WASM load-check exception below). |
| `FAIL` | Uncaught exception, game over unreachable through play + force + turbo + warp, or restart broken. |

**Wreck the Tower (WASM flagship)** is the one sanctioned exception: it is
load-checked only (canvas mounted + loading veil gone = booted and
rendering). Its vendor bundle (`mq_js_bundle.js`) throws a non-fatal
`ReferenceError: register_plugin is not defined` at load; the game still
boots and renders (verified by screenshot). That error is reported in the
notes, belongs to the Rust/macroquad build lane, and is **not** counted
as a harness failure.

## Known harness limits (read before trusting a FAIL)

- Console `error` messages about failed subresource loads and the
  headless `AudioContext encountered an error…` device message are
  filtered as environment noise (external requests are blocked by
  design; the VM has no audio hardware). `pageerror` exceptions are
  never filtered.
- Warp fabricates time. A FAIL that only manifests under warp is a
  suspicion, not a verdict — re-run that game with `--no-warp`.
- The VM has ~1.5 shared CPUs. At `--concurrency 3`, long timer games
  can occasionally time out from contention alone (observed:
  `neon-merge`, `the-button-runs-away`). Procedure: re-run stragglers
  solo with `--concurrency 1 --budget-ms 120000` before calling them
  bugs. A game is only a confirmed FAIL when it fails solo too.
- Detection leans on this catalog's conventions (state vars, overlay
  ids, canvas phrases). A brand-new game that invents a new game-over
  presentation may need a new detector — check its `phases`/`notes` in
  the results JSON before assuming the game is broken.

## Running it

```bash
cd tools/runtime-harness
npm install            # once; downloads Puppeteer + Chrome for Testing
node run.mjs                                   # full catalog, results/full.json
node run.mjs --only popcorn-panic,claw-back    # subset by slug
node run.mjs --concurrency 1 --budget-ms 120000 --only <slug>   # solo straggler check
node run.mjs --no-warp --only <slug>           # real-time confirmation of a warp-only failure
node run.mjs --out results/<name>.json         # choose the results file
```

Exit code is 0 only when every game is `PASS`/`PASS_NOTE`.

**Gate (red team, 2027-01-01):** any commit that touches `games/` must be
followed by a full harness run at 87/87 (`PASS`/`PASS_NOTE` with reasons)
before the catalog change is called done. First full run (2027-01-01,
before fixes, 87-game catalog): 34 PASS / 11 PASS_NOTE / 42 FAIL. Final
verification the same day on the rebased 88-game tree (incl. Day 88 Neon
Sun Odyssey), after the 3 game fixes: **88/88 PASS/PASS_NOTE** —
`results/full-final.json` ran the whole tree (68 PASS / 15 PASS_NOTE /
5 FAIL under a heavily loaded VM); each of the 5 FAILs was then re-run
solo per the procedure above and passed (`results/final-fails-solo2.json`:
the-button-runs-away, absolutely-no-reason-button, steal-an-egg,
neon-sun-odyssey; `results/neon-craft.json`: neon-merge, whose craft
build is designed for ~97 s runs). Bugs found and fixed by this pass are
listed in the Session H section of
`hidden_files/runs/2027-01-01-uiux-upgrade-all.md` in the goal workspace.
