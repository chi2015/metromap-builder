# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev       # start dev server at http://localhost:5173
npm run build     # production build (use this to verify no compile errors before finishing)
npm run lint      # ESLint with zero warnings allowed
npm run preview   # serve the dist/ build locally
```

There are no tests. Use `npm run build` as the correctness check after every change.

**Node version constraint:** The project is pinned to Vite 4 because the runtime is Node 16. Do not upgrade Vite or create-vite without checking Node compatibility first. `react-konva@18` is used (not the latest) because React is 18, not 19.

## Architecture

All application state lives in a single `useReducer` in [src/App.jsx](src/App.jsx). Components are pure renderers that receive state as props and call `dispatch`. There is no context, no external state library.

### State shape

```js
{
  lines:           [{ id, name, color, edges: [[idA, idB], ...] }],
  stations:        [{ id, name, x, y }],
  mode:            'select' | 'addStation' | 'connect',
  selectedLineId:  string | null,
  connectingFromId: string | null,   // first station clicked in connect mode
  stationModal:    string | null,    // stationId or '__new__'
  lineModal:       string | null,    // lineId or '__new__'
  past:            [snapshot, ...],  // undo stack (max 20)
  future:          [snapshot, ...],  // redo stack
}
```

Lines use an **edge-based model**: each line stores an array of `[stationIdA, stationIdB]` pairs. Each pair is one drawn segment. This means `CONNECT_STATIONS` adds exactly one edge — no implicit connections to neighbouring stations are possible. Undo/redo snapshots only include `{ lines, stations, selectedLineId }`. Drag frames use `MOVE_STATION` (no history push); drag-end uses `MOVE_STATION_COMMIT` (pushes one entry).

### Auto-redraw mechanism

`MapCanvas` computes a `lineEdgesMap` via `useMemo` that maps each line's id to an array of `[x0,y0,x1,y1]` arrays (one per edge), derived from `stations`. When any station moves, React re-renders → `useMemo` recomputes affected edge coordinates → Konva redraws. No imperative canvas calls anywhere.

### Canvas rendering

`MapCanvas` uses `react-konva` with a single `Stage > Layer`. Each edge is a separate Konva `<Line>` with exactly 4 points. Konva `Group` components are positioned at `station.x / station.y` (not at 0,0), so all child `Circle` and `Text` elements use relative coordinates. Stations snap to a 20 px grid (`snap` helper). The `Rect name="bg"` covers the whole stage and is the only element that fires `handleStageClick` for addStation mode.

The Stage sits inside two nested divs: an outer `.canvas-viewport` (fixed to the available layout space, `overflow: auto`) and an inner `.canvas-container` (sized in JS to `stageSize`, matching the Stage exactly). `stageSize` is `max(visible viewport, content bounding box + CANVAS_PADDING)` in each dimension, recomputed via `useMemo` off `stations` — so the drawing surface grows automatically as stations are placed or dragged near its current edge, and the outer viewport scrolls to reveal the new area. Mode-hint banners are rendered as children of `.canvas-viewport` (not `.canvas-container`) so they stay pinned to the visible viewport rather than scrolling away with the content.

**Zoom** is view-only local state in `MapCanvas` (`zoom`, 0.25–3, not in the reducer or undo history). The Stage gets `scaleX/scaleY = zoom` and a pixel size of `stageSize * zoom`; `stageSize` itself stays in world units (viewport minimums divided by zoom). `toWorld` divides pointer positions by `zoom` before adding `origin`. `zoomTo(next, anchor)` keeps the point under the anchor fixed by fixing up the viewport scroll in a layout effect. Inputs: the `.zoom-controls` buttons (rendered outside `.canvas-viewport` so they stay pinned), Ctrl/Cmd + wheel / trackpad pinch, two-finger touch pinch (`.canvas-container` uses `touch-action: pan-x pan-y` so the browser doesn't zoom the page), and the `+` / `-` / `0` keys.

Station visual types (mutually exclusive, checked in this order):
1. **Interchange** — appears in edges of ≥ 2 distinct lines (`interchangeSet`): large white circle, black border
2. **Terminal** — total edge degree of 1 AND not interchange (`terminalSet`): larger solid dot
3. **Regular** — everything else: small solid dot in the line's colour

### Connect mode flow

1. First station click → `SET_CONNECTING_FROM` (stored in `connectingFromId`)
2. Second station click:
   - If `selectedLineId` set → `CONNECT_STATIONS` immediately
   - If only one line exists → auto-picks it
   - If multiple lines and none selected → `linePicker` local state shows a floating HTML panel
3. `CONNECT_STATIONS` pushes exactly one edge `[fromId, toId]` onto the line's `edges` array. Duplicate edges (either direction) are silently skipped. Clicking the same station twice resets `connectingFromId`.

### Modal sentinel value

Both `stationModal` and `lineModal` use `'__new__'` as a sentinel to distinguish "create" from "rename". When `stationModal === '__new__'`, the pending canvas coordinates are held in a `useRef` (`pendingCoords`) in `App`, not in reducer state.

### Constants

`src/constants.js` exports `TUBE_COLORS` as `{ hex, name }[]` — imported by both `App.jsx` (for `ADD_LINE` fallback colour selection) and `LineNameModal` (for colour swatch display).

### CSS

All styles are in `src/index.css`. `src/App.css` only overrides `#root` layout. CSS custom properties: `--bg-page`, `--bg-map` (`#F5F2E8` authentic Tube cream), `--bg-chrome`, `--accent`, `--font`, `--radius`.

## Versioning

Every change that reaches users bumps the app version (`MAJOR.MINOR.PATCH`). Pick the level by the size of the change:

- **Patch** — third number, e.g. `1.4.2` → `1.4.3`. Small changes: bug fixes, text or style tweaks, small UI adjustments, refactors, dependency updates.
- **Minor** — second number, patch resets: `1.4.2` → `1.5.0`. Bigger changes: a new feature, screen, mode or option, or a noticeable change in behaviour.
- **Major** — first number, the others reset: `1.4.2` → `2.0.0`. Only for huge changes: a rewrite, a complete redesign, or a change that breaks saved data or file formats. Ask the user before a major bump.

Rules:

- Bump with `npm version patch|minor|major --no-git-tag-version`. It updates `package.json` and `package-lock.json` (both the top-level `version` and `packages[""].version`) together. Don't edit the numbers by hand, and don't let the two files disagree.
- Bump once per task, at the end, at the highest level the task reached. If this task already bumped the version, don't bump again for follow-up fixes in the same task.
- No bump for changes that don't touch the built app: `CLAUDE.md`, `README.md`, comments, tooling-only config.
- The version is shown in the right end of the toolbar help row (`vX.Y.Z`, in `src/components/Toolbar.jsx`). It comes from `__APP_VERSION__`, which `vite.config.js` defines from `package.json`. Never hard-code the number anywhere else.
- Mention the new version in the commit message and in the summary to the user.
