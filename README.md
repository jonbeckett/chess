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
| `js/thinking.js` | Draws the engine's candidate lines on the board. |
| `js/pgn.js` | PGN import and export. Page only (the engine doesn't load it). |
| `js/ui.js` | Board rendering, click/drag input, animation, promotion chooser, move table, levels, side switching, FEN and PGN dialogs. |
| `css/style.css` | Layout and board styling. |
| `pieces/` | Merida piece set (SVG). |
| `social-card.jpg` | The preview image for links to the site (Bluesky, X, Mastodon...), set by the meta tags in `index.html`. |
| `test/` | `node test/perft.js` (move-generator correctness), `node test/engine-test.js` (tactics / speed), `node test/fen-test.js`, `node test/pgn-test.js`. |

## Engine protocol

The worker posts `info` messages after every completed search depth (`depth`, `score`, `nodes`, `pv` in UCI and SAN), then a `bestmove`. With `opts.lines` set it also streams `line` messages: after each root move is searched, that move plus its expected continuation (read back from the transposition table), deduplicated per search.

## Thinking lines

`js/thinking.js` draws those lines on the board overlay `<svg>` (viewBox `0 0 8 8`). Computer moves are blue, replies red, and the current best line is green. A segment that retraces a route already drawn (the same two squares, in either direction) takes the next free slot and bends further out: 0, +1, −1, +2, −2… This makes repeated routes fan out and build up.

The evaluation bar beside the board follows the same replay. It maps centipawns through a win-probability curve, `1 / (1 + e^(−0.00368·cp))`, so small edges are visible and big ones saturate. Mate fills it completely.

The engine always searches at full speed. The UI queues its messages and replays them at the chosen speed (2–240 lines/sec). The computer's move is held until the replay finishes, and **Skip** (or `S`) flushes it.

## Reviewing the game

Click any move in the move list to see the board as it was after that move. Step through the game with **‹ ›** under the list or the ← → keys, and jump to the start or the latest position with **« »** or Home / End. Clicking the latest move also takes you back to the live game. While you're reviewing, the board has a gold frame, and a tag above it shows which move you're viewing; clicking the tag takes you back to the live game. Also, you can't move on the board, and the thinking lines, the Show thinking controls and the engine readout are hidden. The game carries on underneath, so the computer can still reply. **Back** (or Backspace) takes back your last move.

## Evaluation graph

The graph in the side panel shows the evaluation over the whole game. White's share is the light area, on the same win-probability scale as the evaluation bar, and it flips with the board in the same way. A second engine worker scores each position in turn (`ANALYSIS_OPTS` in `ui.js`, about 0.4 s each, with no noise), but only while the main engine is idle, so it never slows the computer down. Finished positions are scored directly: mate fills the graph completely, and a draw sits on the middle line. Turning off **Show thinking** hides the graph and the engine readout, and pauses the background analysis. Turning it back on catches up. Hover over the graph to read a score, and click or drag along it to view those positions, as in review mode.

## Move notes and grades

Each move in the move list shows its evaluation. Click the number to open a note under the move. A green dot means the computer's own thinking is kept for that move: the depth, node count, time, score and the line it chose.

Moves are graded `?!` (inaccuracy), `?` (mistake) or `??` (blunder) by how much they lowered the mover's winning chances. This uses the eval bar's scale, with drops of 5, 10 and 15 points (`GRADES` in `ui.js`, the same thresholds as Lichess). A ✓ marks the move the engine wanted. Your moves are judged live, as soon as the computer starts thinking about its reply. Its previous search predicted your move and scored the position, and its new search scores the position you actually made. The note says what it expected and how it plans to punish you. Levels 1–4 add noise to the computer's scores, so at those levels the background analysis does the grading instead, a moment after the computer replies. It grades the computer's moves too, so the lower levels' deliberate mistakes get marked.

You can click any move in a note's engine line to see it on the board. The frame and the tag above the board turn blue, and the move is highlighted in the note. ← → step through the line, Home goes back to where it branches off, Esc returns to that move of the game, and End to the live game. Clicking a move in the move list or the graph also leaves the line.

All of this is saved with the game (`chess.review` in localStorage), so a reload doesn't analyse the game again. PGN export writes the grades as NAGs and the evaluations as `{[%eval 0.35]}` comments, as Lichess does. Importing a PGN with those comments uses its evaluations instead of analysing again.

## Positions (FEN)

**FEN…** opens a dialog that shows the current position's FEN, with Copy. You can also paste a FEN there, or just press Ctrl+V anywhere on the page. It's validated as you type by `validateFen` in `core.js`, which checks:

- the board layout
- one king per side
- no pawns on the back ranks
- piece counts
- that the side not to move is not in check

Missing trailing fields get defaults. Castling rights and the en passant square are trimmed to what the position allows, with a warning. You choose which side to play: by default, the side to move. Move numbering continues from the FEN's move number. A game that starts with Black to move opens with "N. … move".

Console helpers: `chess.state`, `chess.loadFen('<fen>')`. Tests: `node test/fen-test.js`.

## Games (PGN)

**Pgn** opens a dialog with the whole game as PGN, which you can copy or download as a `.pgn` file. You can also paste a PGN there, or press Ctrl+V anywhere on the page, to load a game and carry on playing from its last move. As with FEN, you choose which side to play; by default it's the side to move.

Reading is forgiving, because PGN from other sites and programs varies. It accepts:

- comments, variations, NAGs (`$1`) and annotations (`!?`), which are skipped, apart from `[%eval ...]` in comments
- castling written `0-0`
- a missing `x` or `=`, or a disambiguation that isn't needed
- a bare move list with no headers
- a `[FEN "..."]` tag for games from a set-up position

Only the first game of a multi-game file is read. Errors give the move number, e.g. `2. Kf3: isn't legal here.`

Console helpers: `chess.pgn()`, `chess.loadPgn('<pgn>')`. Tests: `node test/pgn-test.js`.

## Credits

Merida pieces by Armando Hernandez Marroquin, SVG versions from the lichess project (GPLv2+).
