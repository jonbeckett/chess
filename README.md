# Chess

A browser chess game in plain JavaScript (no build step, no dependencies).

**[▶ Play it in your browser](https://jonbeckett.github.io/chess/)**
https://jonbeckett.github.io/chess/

Open `index.html` directly in a browser, or serve the folder (`npx serve .`).

## Files

| Path | Purpose |
|---|---|
| `js/core.js` | Rules: 0x88 board, move generation, make/unmake, Zobrist hashing, SAN/UCI/FEN, game-end detection. Shared by page and engine. |
| `js/engine.js` | Search engine, run in a Web Worker (built from source text so it also works from `file://`). Iterative deepening PVS alpha-beta, transposition table, quiescence, null-move pruning, LMR, killer/history ordering, tapered PST evaluation. |
| `js/ui.js` | Board rendering, click/drag input, animation, promotion chooser, move table, levels, side switching. |
| `css/style.css` | Layout and board styling. |
| `pieces/` | Merida piece set (SVG). |
| `test/` | `node test/perft.js` (move-generator correctness), `node test/engine-test.js` (tactics / speed). |

## Engine protocol

The worker posts `info` messages after every completed search depth (`depth`, `score`, `nodes`, `pv` in UCI and SAN), then a `bestmove`. With `opts.lines` set it also streams `line` messages: after each root move is searched, that move plus its expected continuation (read back from the transposition table), deduplicated per search.

## Thinking lines

`js/thinking.js` draws those lines on the board overlay `<svg>` (viewBox `0 0 8 8`). Computer moves are blue, replies red, and the current best line is green. A segment that retraces a route already drawn (the same two squares, in either direction) takes the next free slot and bends further out: 0, +1, −1, +2, −2… This makes repeated routes fan out and build up.

The evaluation bar beside the board follows the same replay. It maps centipawns through a win-probability curve, `1 / (1 + e^(−0.00368·cp))`, so small edges are visible and big ones saturate. Mate fills it completely.

The engine always searches at full speed. The UI queues its messages and replays them at the chosen speed (2–240 lines/sec). The computer's move is held until the replay finishes, and **Skip** (or `S`) flushes it.

## Positions (FEN)

**FEN…** opens a dialog that shows the current position's FEN, with Copy. You can also paste a FEN there, or just press Ctrl+V anywhere on the page. It's validated as you type by `validateFen` in `core.js`, which checks:

- the board layout
- one king per side
- no pawns on the back ranks
- piece counts
- that the side not to move is not in check

Missing trailing fields get defaults. Castling rights and the en passant square are trimmed to what the position allows, with a warning. You choose which side to play: by default, the side to move. Move numbering continues from the FEN's move number. A game that starts with Black to move opens with "N. … move".

Console helpers: `chess.state`, `chess.loadFen('<fen>')`. Tests: `node test/fen-test.js`.

## Credits

Merida pieces by Armando Hernandez Marroquin, SVG versions from the lichess project (GPLv2+).
