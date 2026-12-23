import { useMemo, useEffect, useLayoutEffect, useState, useRef, useCallback } from 'react'
import { Stage, Layer, Line, Circle, Text, Group, Rect } from 'react-konva'

const GRID          = 20
const LINE_W        = 8
const ST_R          = 8
const ST_R_TERM     = 11
const ST_R_INTER    = 13
const ST_R_INTER_IN = 8
const BG            = '#F5F2E8'

// The drawing surface never shrinks below this, but grows past it — in
// either dimension — once stations are placed near its current edge, so
// there's always room to keep building.
const MIN_HEIGHT     = 580
const CANVAS_PADDING = 160

// Fingers are far less precise than a mouse, so touch-first devices get bigger
// hit areas and need a longer movement before a tap turns into a drag.
const IS_TOUCH       = window.matchMedia('(pointer: coarse)').matches
const TOUCH_HIT_R    = 22
const EDGE_HIT_W     = IS_TOUCH ? 36 : 24
const DRAG_DISTANCE  = IS_TOUCH ? 10 : 3
const TAP_SLOP       = 12

const snap = v => Math.round(v / GRID) * GRID

// View-only zoom (not part of the map model or undo history). The Stage is
// scaled by `zoom`; station coordinates stay in unscaled world units.
const MIN_ZOOM  = 0.25
const MAX_ZOOM  = 3
const ZOOM_STEP = 1.25
const clampZoom = z => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z))

// Each line is now a list of explicit edges: { edges: [[idA, idB], ...] }
// This function converts one edge to the 4-number array Konva Line expects.
function edgeToPoints([aId, bId], stationMap) {
  const a = stationMap.get(aId)
  const b = stationMap.get(bId)
  return a && b ? [a.x, a.y, b.x, b.y] : null
}

// A station is an interchange if it appears in edges of 2+ distinct lines.
function buildInterchangeSet(lines) {
  const lineSet = {} // stationId → Set of lineIds
  for (const line of lines) {
    for (const [a, b] of line.edges) {
      if (!lineSet[a]) lineSet[a] = new Set()
      if (!lineSet[b]) lineSet[b] = new Set()
      lineSet[a].add(line.id)
      lineSet[b].add(line.id)
    }
  }
  const set = new Set()
  for (const [id, ls] of Object.entries(lineSet))
    if (ls.size >= 2) set.add(id)
  return set
}

// A station is a terminal if it has degree 1 — connected to exactly one
// other station across all lines (i.e. a dead-end endpoint).
function buildTerminalSet(lines) {
  const degree = {}
  for (const line of lines)
    for (const [a, b] of line.edges) {
      degree[a] = (degree[a] || 0) + 1
      degree[b] = (degree[b] || 0) + 1
    }
  const set = new Set()
  for (const [id, deg] of Object.entries(degree))
    if (deg === 1) set.add(id)
  return set
}

// Pick the display colour for a station dot (first line whose edges include it)
function primaryColor(stationId, lines) {
  return lines.find(l => l.edges.some(([a, b]) => a === stationId || b === stationId))?.color ?? '#333'
}

function pillTextColor(hex) {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55 ? '#000' : '#fff'
}

const LABEL_DIST      = 18
const LABEL_FONT_SIZE = 12
const LABEL_FONT      = "'Helvetica Neue', Helvetica, Arial, system-ui, sans-serif"
// Candidate distances from the station centre; farther ones are only used
// when every nearer spot collides with something.
const LABEL_DISTS     = [LABEL_DIST, LABEL_DIST + 10, LABEL_DIST + 24]
// 8 compass directions, starting at "upper right" (the default).
const LABEL_ANGLES    = Array.from({ length: 8 }, (_, i) => -Math.PI / 4 + i * Math.PI / 4)

// Real rendered text width, so collision boxes match what's drawn.
let measureCtx = null
const widthCache = new Map()
function textWidth(text) {
  if (widthCache.has(text)) return widthCache.get(text)
  if (!measureCtx) {
    measureCtx = document.createElement('canvas').getContext('2d')
    measureCtx.font = `${LABEL_FONT_SIZE}px ${LABEL_FONT}`
  }
  const w = measureCtx.measureText(text).width
  widthCache.set(text, w)
  return w
}

// Picks the angle (radians) pointing into the largest empty angular sector
// around a station — used as a tie-breaker preference, since it's usually the
// most natural spot. Isolated stations default to "upper right".
function pickLabelAngle(angles) {
  if (!angles || !angles.length) return -Math.PI / 4
  const sorted = [...angles].sort((a, b) => a - b)
  let bestGap = -Infinity
  let bestMid = sorted[0]
  for (let i = 0; i < sorted.length; i++) {
    const a1 = sorted[i]
    const a2 = i + 1 < sorted.length ? sorted[i + 1] : sorted[0] + Math.PI * 2
    const gap = a2 - a1
    if (gap > bestGap) {
      bestGap = gap
      bestMid = a1 + gap / 2
    }
  }
  return bestMid
}

// Converts a label angle into a Konva <Text> x/y offset (relative to the
// station's Group), aligning the text so it grows away from the station
// instead of across it — e.g. a label pointing up bottom-aligns over the
// anchor point, one pointing left right-aligns, and so on.
function labelOffset(angle, w, dist) {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const h = LABEL_FONT_SIZE

  const ax = cos * dist
  const ay = sin * dist

  const x = cos > 0.35 ? ax : cos < -0.35 ? ax - w : ax - w / 2
  const y = sin > 0.35 ? ay : sin < -0.35 ? ay - h : ay - h / 2
  return { x, y }
}

// Does segment (x0,y0)-(x1,y1) touch the axis-aligned rect? (Liang–Barsky)
function segmentHitsRect(x0, y0, x1, y1, r) {
  const dx = x1 - x0, dy = y1 - y0
  let t0 = 0, t1 = 1
  const clip = (p, q) => {
    if (p === 0) return q >= 0
    const t = q / p
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t }
    else       { if (t < t0) return false; if (t < t1) t1 = t }
    return true
  }
  return clip(-dx, x0 - r.x1) && clip(dx, r.x2 - x0) &&
         clip(-dy, y0 - r.y1) && clip(dy, r.y2 - y0)
}

function circleHitsRect(cx, cy, rad, r) {
  const nx = Math.max(r.x1, Math.min(cx, r.x2))
  const ny = Math.max(r.y1, Math.min(cy, r.y2))
  return (cx - nx) ** 2 + (cy - ny) ** 2 < rad * rad
}

const rectsOverlap = (a, b) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2

// Greedy label placement: for each station, try every direction × distance
// and keep the spot with the fewest collisions against line segments, station
// dots and labels already placed. Most-connected stations go first, since
// they have the fewest free directions. Returns Map<stationId, {x, y}> of
// offsets relative to the station.
function layoutLabels(stations, segments, neighborAnglesMap) {
  const LINE_PAD = 8 / 2 + 2          // half line width + breathing room
  const DOT_R    = 13 + 3             // largest station marker + margin
  const placed   = []
  const result   = new Map()

  const order = [...stations].sort((a, b) =>
    (neighborAnglesMap.get(b.id)?.length ?? 0) - (neighborAnglesMap.get(a.id)?.length ?? 0))

  for (const st of order) {
    if (!st.name) continue
    const w = textWidth(st.name)
    const preferred = pickLabelAngle(neighborAnglesMap.get(st.id))
    const angles = [preferred, ...LABEL_ANGLES]
    let best = null

    for (let di = 0; di < LABEL_DISTS.length; di++) {
      for (const angle of angles) {
        const off = labelOffset(angle, w, LABEL_DISTS[di])
        const box = {
          x1: st.x + off.x, y1: st.y + off.y,
          x2: st.x + off.x + w, y2: st.y + off.y + LABEL_FONT_SIZE,
        }
        const lineBox = { x1: box.x1 - LINE_PAD, y1: box.y1 - LINE_PAD, x2: box.x2 + LINE_PAD, y2: box.y2 + LINE_PAD }

        let cost = 0
        for (const [x0, y0, x1, y1] of segments)
          if (segmentHitsRect(x0, y0, x1, y1, lineBox)) cost += 1000
        for (const o of stations)
          if (circleHitsRect(o.x, o.y, DOT_R, box)) cost += 800
        for (const p of placed)
          if (rectsOverlap(box, p)) cost += 600

        // Soft preferences: stay close, and near the natural free direction.
        cost += di * 20 + (1 - Math.cos(angle - preferred)) * 5

        if (!best || cost < best.cost) best = { cost, off, box }
      }
      if (best.cost < 1000 * 0.5) break   // collision-free at this distance
    }

    placed.push(best.box)
    result.set(st.id, best.off)
  }
  return result
}

export default function MapCanvas({
  lines, stations, mode, selectedLineId, connectingFromId,
  dispatch, onCanvasAddStation, onInsertStationOnEdge,
}) {
  const stageRef       = useRef(null)
  const viewportRef    = useRef(null)
  const containerRef   = useRef(null)
  const linePickerRef  = useRef(null)
  const contextMenuRef = useRef(null)
  const touchStartRef  = useRef(null)
  const [hoveredId,   setHoveredId]   = useState(null)
  const [hoveredEdge, setHoveredEdge] = useState(null)
  const [contextMenu, setContextMenu] = useState(null)
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth - 2)
  const [linePicker,  setLinePicker]  = useState(null)
  const [linePickerStyle,  setLinePickerStyle]  = useState(null)
  const [contextMenuStyle, setContextMenuStyle] = useState(null)
  const [zoom, setZoom] = useState(1)
  // Mirrors `zoom` synchronously, so several wheel/pinch events arriving
  // before the next render still build on each other.
  const zoomRef       = useRef(1)
  // Unscaled stage point that must stay under viewport offset (sx, sy) once
  // the new zoom has been committed — applied in a layout effect below.
  const zoomAnchorRef = useRef(null)
  const pinchRef      = useRef(null)

  const stationMap     = useMemo(() => new Map(stations.map(s => [s.id, s])), [stations])
  const interchangeSet = useMemo(() => buildInterchangeSet(lines), [lines])
  const terminalSet    = useMemo(() => buildTerminalSet(lines), [lines])

  // How much room the stations themselves actually need, plus padding for
  // their labels and connecting lines to breathe — in every direction, not
  // just right/down, so building toward the top-left also has room to grow.
  const contentBounds = useMemo(() => {
    if (!stations.length) return { minX: 0, minY: 0, maxX: 0, maxY: 0 }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const s of stations) {
      if (s.x < minX) minX = s.x
      if (s.y < minY) minY = s.y
      if (s.x > maxX) maxX = s.x
      if (s.y > maxY) maxY = s.y
    }
    return { minX, minY, maxX, maxY }
  }, [stations])

  // World-space coordinate that maps to the stage's own (0,0) pixel — negative
  // once content has grown past the top or left edge. The Layer is shifted by
  // -origin so stations keep using plain world coordinates (station.x/y)
  // while still rendering inside the stage's always-non-negative pixel grid.
  const origin = useMemo(() => ({
    x: Math.min(0, contentBounds.minX - CANVAS_PADDING),
    y: Math.min(0, contentBounds.minY - CANVAS_PADDING),
  }), [contentBounds])

  // The drawing surface grows to whichever is bigger: the visible viewport,
  // or the content's own bounding box (now spanning from `origin` to the
  // padded far edge). It never shrinks the viewport itself.
  // Sizes are in world units; the viewport minimums are divided by zoom so a
  // zoomed-out map still fills the visible area.
  const stageSize = useMemo(() => ({
    width:  Math.max(viewportWidth / zoom, contentBounds.maxX + CANVAS_PADDING - origin.x),
    height: Math.max(MIN_HEIGHT / zoom,    contentBounds.maxY + CANVAS_PADDING - origin.y),
  }), [viewportWidth, contentBounds, origin, zoom])

  // On-screen pixel size of the scaled stage.
  const pixelSize = { width: stageSize.width * zoom, height: stageSize.height * zoom }

  // Stage-pixel pointer position → world (station-model) coordinates.
  const toWorld = useCallback(
    (pos) => ({ x: pos.x / zoom + origin.x, y: pos.y / zoom + origin.y }),
    [origin, zoom],
  )

  // Change zoom while keeping the point under `anchor` (viewport-relative
  // pixels; defaults to the viewport centre) fixed on screen.
  const zoomTo = useCallback((next, anchor) => {
    const vp = viewportRef.current
    const z0 = zoomRef.current
    const z  = clampZoom(next)
    if (!vp || z === z0) return
    const sx = anchor ? anchor.x : vp.clientWidth  / 2
    const sy = anchor ? anchor.y : vp.clientHeight / 2
    // If a previous zoom hasn't been applied yet, use the scroll it will set.
    const pending = zoomAnchorRef.current
    const scrollLeft = pending ? pending.px * z0 - pending.sx : vp.scrollLeft
    const scrollTop  = pending ? pending.py * z0 - pending.sy : vp.scrollTop
    zoomAnchorRef.current = { sx, sy, px: (scrollLeft + sx) / z0, py: (scrollTop + sy) / z0 }
    zoomRef.current = z
    setZoom(z)
  }, [])

  useLayoutEffect(() => {
    const a  = zoomAnchorRef.current
    const vp = viewportRef.current
    if (!a || !vp) return
    zoomAnchorRef.current = null
    vp.scrollLeft = a.px * zoom - a.sx
    vp.scrollTop  = a.py * zoom - a.sy
  }, [zoom])

  // Ctrl/Cmd + wheel (and trackpad pinch, which the browser reports as
  // ctrl + wheel) zooms around the cursor; plain wheel keeps scrolling.
  // Two-finger pinch on touch screens does the same. Native listeners,
  // because React's are passive and can't preventDefault.
  useEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    const localPoint = (clientX, clientY) => {
      const r = vp.getBoundingClientRect()
      return { x: clientX - r.left, y: clientY - r.top }
    }
    const touchInfo = (touches) => {
      const [a, b] = [touches[0], touches[1]]
      return {
        dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
        mid:  localPoint((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2),
      }
    }
    function onWheel(e) {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      zoomTo(zoomRef.current * Math.exp(-e.deltaY * 0.01), localPoint(e.clientX, e.clientY))
    }
    function onTouchStart(e) {
      if (e.touches.length !== 2) return
      // A second finger means pinch, not a station drag that the first began.
      stageRef.current?.find('Group').forEach(n => n.isDragging() && n.stopDrag())
      pinchRef.current = { dist: touchInfo(e.touches).dist, zoom: zoomRef.current }
    }
    function onTouchMove(e) {
      const pinch = pinchRef.current
      if (!pinch || e.touches.length !== 2) return
      e.preventDefault()
      const { dist, mid } = touchInfo(e.touches)
      if (pinch.dist > 0) zoomTo(pinch.zoom * dist / pinch.dist, mid)
    }
    function onTouchEnd(e) {
      if (e.touches.length < 2) pinchRef.current = null
    }
    vp.addEventListener('wheel', onWheel, { passive: false })
    vp.addEventListener('touchstart', onTouchStart, { passive: true })
    vp.addEventListener('touchmove', onTouchMove, { passive: false })
    vp.addEventListener('touchend', onTouchEnd)
    vp.addEventListener('touchcancel', onTouchEnd)
    return () => {
      vp.removeEventListener('wheel', onWheel)
      vp.removeEventListener('touchstart', onTouchStart)
      vp.removeEventListener('touchmove', onTouchMove)
      vp.removeEventListener('touchend', onTouchEnd)
      vp.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [zoomTo])

  // Keyboard: + / - / 0 (with or without Ctrl/Cmd, overriding browser zoom).
  useEffect(() => {
    function onKey(e) {
      const tag = document.activeElement?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (e.altKey) return
      if (e.key === '+' || e.key === '=') zoomTo(zoomRef.current * ZOOM_STEP)
      else if (e.key === '-' || e.key === '_') zoomTo(zoomRef.current / ZOOM_STEP)
      else if (e.key === '0') zoomTo(1)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomTo])

  // Touch hit radius per station: finger-sized, but never reaching past the
  // midpoint to the nearest neighbour, so close stations don't steal taps.
  const touchRadiusMap = useMemo(() => {
    const map = new Map()
    if (!IS_TOUCH) return map
    for (const s of stations) {
      let r = TOUCH_HIT_R
      for (const o of stations) {
        if (o.id !== s.id) r = Math.min(r, Math.hypot(o.x - s.x, o.y - s.y) / 2)
      }
      map.set(s.id, r)
    }
    return map
  }, [stations])

  // Angle (radians) from each station to every station it's directly
  // connected to, across all lines — used to steer the name label into
  // whichever direction has no line running through it.
  const neighborAnglesMap = useMemo(() => {
    const map = new Map()
    const add = (id, angle) => {
      if (!map.has(id)) map.set(id, [])
      map.get(id).push(angle)
    }
    for (const line of lines) {
      for (const [aId, bId] of line.edges) {
        const a = stationMap.get(aId)
        const b = stationMap.get(bId)
        if (!a || !b) continue
        const angle = Math.atan2(b.y - a.y, b.x - a.x)
        add(aId, angle)
        add(bId, angle + Math.PI)
      }
    }
    return map
  }, [lines, stationMap])

  // Core auto-redraw: for every line, map each edge to its pixel coordinates
  // *and* keep the originating [fromId, toId] pair alongside it, so a click
  // on the rendered segment (insertStation mode) can identify which edge to
  // split. When a station moves, React re-renders → useMemo recomputes →
  // Konva redraws. Result: Map<lineId, Array<{ edge, pts: [x0,y0,x1,y1] }>>
  const lineSegmentsMap = useMemo(() => {
    const map = new Map()
    for (const line of lines) {
      const segments = []
      for (const edge of line.edges) {
        const pts = edgeToPoints(edge, stationMap)
        if (pts) segments.push({ edge, pts })
      }
      map.set(line.id, segments)
    }
    return map
  }, [lines, stationMap])

  const labelLayout = useMemo(() => {
    const segs = []
    for (const list of lineSegmentsMap.values()) for (const { pts } of list) segs.push(pts)
    return layoutLabels(stations, segs, neighborAnglesMap)
  }, [stations, lineSegmentsMap, neighborAnglesMap])

  // Track the visible viewport's width (not the — possibly much larger —
  // content surface itself) so the stage never shrinks smaller than what's
  // actually on screen.
  useEffect(() => {
    function onResize() {
      if (viewportRef.current) setViewportWidth(viewportRef.current.offsetWidth)
    }
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // Keep the floating "add to line" picker fully inside the canvas
  // container instead of letting it overflow past the clipped edge.
  useLayoutEffect(() => {
    if (!linePicker || !linePickerRef.current || !containerRef.current) {
      setLinePickerStyle(null)
      return
    }
    const el = linePickerRef.current
    const cw = containerRef.current.offsetWidth
    const ch = containerRef.current.offsetHeight
    const margin = 8
    const left = Math.max(margin, Math.min(linePicker.x - el.offsetWidth / 2,  cw - el.offsetWidth  - margin))
    const top  = Math.max(margin, Math.min(linePicker.y + 12,                  ch - el.offsetHeight - margin))
    setLinePickerStyle({ left, top })
  }, [linePicker])

  // Same clamping for the station right-click menu.
  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current || !containerRef.current) {
      setContextMenuStyle(null)
      return
    }
    const el = contextMenuRef.current
    const cw = containerRef.current.offsetWidth
    const ch = containerRef.current.offsetHeight
    const margin = 8
    const left = Math.max(margin, Math.min(contextMenu.x, cw - el.offsetWidth  - margin))
    const top  = Math.max(margin, Math.min(contextMenu.y, ch - el.offsetHeight - margin))
    setContextMenuStyle({ left, top })
  }, [contextMenu])

  // The canvas surface can be far bigger than the visible viewport, so the
  // click that opens a popup isn't guaranteed to leave it on screen — scroll
  // the viewport (and only the viewport, not the whole page) to reveal it
  // once its final clamped position has actually been committed to the DOM.
  useLayoutEffect(() => {
    if (linePickerStyle) {
      linePickerRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [linePickerStyle])

  useLayoutEffect(() => {
    if (contextMenuStyle) {
      contextMenuRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [contextMenuStyle])

  // Delete / Backspace removes the station currently under the cursor.
  useEffect(() => {
    function onKey(e) {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      const tag = document.activeElement?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (!hoveredId) return
      e.preventDefault()
      dispatch({ type: 'DELETE_STATION', id: hoveredId })
      setHoveredId(null)
      setContextMenu(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hoveredId, dispatch])

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape' && linePicker) {
        setLinePicker(null)
        dispatch({ type: 'SET_CONNECTING_FROM', stationId: null })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [linePicker, dispatch])

  const closePicker = useCallback(() => {
    setLinePicker(null)
    dispatch({ type: 'SET_CONNECTING_FROM', stationId: null })
  }, [dispatch])

  const connectToLine = useCallback((lineId, fromId, toId) => {
    dispatch({ type: 'CONNECT_STATIONS', lineId, fromId, toId })
    dispatch({ type: 'SELECT_LINE', lineId })
    setLinePicker(null)
  }, [dispatch])

  const handleTouchStart = useCallback((e) => {
    const t = e.evt.changedTouches[0]
    touchStartRef.current = { x: t.clientX, y: t.clientY }
  }, [])

  // Wraps a click handler for use as onTap. After a quick tap the browser also
  // emits emulated mouse events, which would run the action a second time (undo
  // a connect selection, or hit the backdrop of the modal that just opened).
  // Cancelling touchend suppresses them. Scroll gestures are not taps.
  const asTap = (handler) => (e) => {
    if (e.evt.cancelable) e.evt.preventDefault()
    const start = touchStartRef.current
    const end   = e.evt.changedTouches[0]
    if (start && Math.hypot(end.clientX - start.x, end.clientY - start.y) > TAP_SLOP) return
    handler(e)
  }

  const handleStageClick = useCallback((e) => {
    if (e.target !== e.target.getStage() && e.target.name() !== 'bg') return
    setContextMenu(null)
    if (linePicker) { closePicker(); return }
    if (mode !== 'addStation') return
    const pos = toWorld(e.target.getStage().getPointerPosition())
    onCanvasAddStation(snap(pos.x), snap(pos.y))
  }, [mode, onCanvasAddStation, linePicker, closePicker, toWorld])

  const handleStationClick = useCallback((e, stationId) => {
    e.cancelBubble = true
    setContextMenu(null)

    if (mode === 'select') {
      dispatch({ type: 'SHOW_STATION_MODAL', stationId })
      return
    }
    if (mode !== 'connect') return

    if (!connectingFromId) {
      dispatch({ type: 'SET_CONNECTING_FROM', stationId })
      return
    }

    if (connectingFromId === stationId) {
      dispatch({ type: 'SET_CONNECTING_FROM', stationId: null })
      return
    }

    const fromId = connectingFromId
    const toId   = stationId

    if (selectedLineId) {
      dispatch({ type: 'CONNECT_STATIONS', lineId: selectedLineId, fromId, toId })
    } else if (lines.length === 1) {
      dispatch({ type: 'CONNECT_STATIONS', lineId: lines[0].id, fromId, toId })
      dispatch({ type: 'SELECT_LINE', lineId: lines[0].id })
    } else if (lines.length === 0) {
      dispatch({ type: 'SET_CONNECTING_FROM', stationId: null })
    } else {
      // Offer only lines that already serve either station; if neither
      // station is on any line yet, fall back to all lines.
      const touching = lines.filter(l =>
        l.edges.some(([a, b]) => a === fromId || b === fromId || a === toId || b === toId)
      )
      const candidates = touching.length > 0 ? touching : lines
      if (candidates.length === 1) {
        dispatch({ type: 'CONNECT_STATIONS', lineId: candidates[0].id, fromId, toId })
        dispatch({ type: 'SELECT_LINE', lineId: candidates[0].id })
      } else {
        const pos = e.target.getStage().getPointerPosition()
        setLinePicker({ fromId, toId, lineIds: candidates.map(l => l.id), x: pos.x, y: pos.y })
      }
    }
  }, [mode, connectingFromId, selectedLineId, lines, dispatch])

  const handleEdgeClick = useCallback((e, lineId, edge) => {
    e.cancelBubble = true
    if (mode !== 'insertStation') return
    setContextMenu(null)
    const pos = toWorld(e.target.getStage().getPointerPosition())
    const [fromId, toId] = edge
    onInsertStationOnEdge(lineId, fromId, toId, snap(pos.x), snap(pos.y))
  }, [mode, onInsertStationOnEdge, toWorld])

  const handleStationDragEnd = useCallback((e, stationId) => {
    dispatch({ type: 'MOVE_STATION_COMMIT', id: stationId, x: snap(e.target.x()), y: snap(e.target.y()) })
  }, [dispatch])

  const handleStationDragMove = useCallback((e, stationId) => {
    dispatch({ type: 'MOVE_STATION', id: stationId, x: e.target.x(), y: e.target.y() })
  }, [dispatch])

  const handleContextMenu = useCallback((e, stationId) => {
    e.evt.preventDefault()
    // Stop the event reaching the Stage's own onContextMenu, which would
    // immediately close the menu we're about to open.
    e.cancelBubble = true
    const pos = e.target.getStage().getPointerPosition()
    setContextMenu({ x: pos.x, y: pos.y, stationId })
  }, [])

  const closeContextMenu = () => setContextMenu(null)

  const cursor =
    mode === 'addStation'    ? 'crosshair' :
    mode === 'insertStation' ? 'crosshair' :
    mode === 'connect'       ? 'cell' :
    'default'

  return (
    <>
    <div ref={viewportRef} className="canvas-viewport" onContextMenu={e => e.preventDefault()}>
      <div
        ref={containerRef}
        className="canvas-container"
        style={{ cursor, width: pixelSize.width, height: pixelSize.height }}
      >
      <Stage
        ref={stageRef}
        width={pixelSize.width}
        height={pixelSize.height}
        scaleX={zoom}
        scaleY={zoom}
        onClick={handleStageClick}
        onTap={asTap(handleStageClick)}
        onTouchStart={handleTouchStart}
        onContextMenu={closeContextMenu}
      >
        <Layer x={-origin.x} y={-origin.y}>
          <Rect name="bg" x={origin.x} y={origin.y} width={stageSize.width} height={stageSize.height} fill={BG} preventDefault={false} />

          {/* Route segments — one <Line> per edge, so connecting A↔B never
              implicitly draws a segment to any third station. */}
          {lines.flatMap(line => {
            const segments = lineSegmentsMap.get(line.id) || []
            const dim = selectedLineId && selectedLineId !== line.id
            return segments.map(({ edge, pts }, i) => {
              const key = `${line.id}-${i}`
              const isHovered = mode === 'insertStation' && hoveredEdge === key
              return (
                <Line
                  key={key}
                  points={pts}
                  stroke={line.color}
                  strokeWidth={isHovered ? LINE_W + 6 : LINE_W}
                  hitStrokeWidth={mode === 'insertStation' ? EDGE_HIT_W : undefined}
                  lineCap="round"
                  lineJoin="round"
                  tension={0}
                  opacity={dim ? 0.35 : 1}
                  shadowColor={isHovered ? '#FFD300' : undefined}
                  shadowBlur={isHovered ? 12 : 0}
                  shadowOpacity={isHovered ? 0.9 : 0}
                  preventDefault={mode === 'insertStation'}
                  onClick={mode === 'insertStation' ? (e) => handleEdgeClick(e, line.id, edge) : undefined}
                  onTap={mode === 'insertStation' ? asTap(e => handleEdgeClick(e, line.id, edge)) : undefined}
                  onMouseEnter={mode === 'insertStation' ? () => setHoveredEdge(key) : undefined}
                  onMouseLeave={mode === 'insertStation' ? () => setHoveredEdge(null) : undefined}
                />
              )
            })
          })}

          {/* Stations */}
          {stations.map(station => {
            const isInterchange = interchangeSet.has(station.id)
            const isTerminal    = terminalSet.has(station.id) && !isInterchange
            const isHovered     = hoveredId === station.id
            const isConnFrom    = connectingFromId === station.id
            const color         = primaryColor(station.id, lines)
            const draggable     = mode === 'select'
            const dotRadius     = isInterchange ? ST_R_INTER : isTerminal ? ST_R_TERM : ST_R
            // Only enlarge where stations are the target; in the other modes it
            // would block taps meant for the map or a line next to a station.
            const hitRadius     = mode === 'select' || mode === 'connect'
              ? Math.max(dotRadius, touchRadiusMap.get(station.id) ?? 0)
              : dotRadius
            const label         = labelLayout.get(station.id) ?? { x: LABEL_DIST, y: -LABEL_DIST }

            return (
              <Group
                key={station.id}
                x={station.x}
                y={station.y}
                draggable={draggable}
                dragDistance={DRAG_DISTANCE}
                onDragMove={e => handleStationDragMove(e, station.id)}
                onDragEnd={e => handleStationDragEnd(e, station.id)}
                onClick={e => handleStationClick(e, station.id)}
                onTap={asTap(e => handleStationClick(e, station.id))}
                onContextMenu={e => handleContextMenu(e, station.id)}
                onMouseEnter={() => setHoveredId(station.id)}
                onMouseLeave={() => setHoveredId(null)}
              >
                {/* Single hit target for the dot, so a tap never starts on one
                    circle and ends on another. The visible circles ignore input. */}
                <Circle preventDefault={draggable} radius={hitRadius + 2} fill="transparent" />

                {isInterchange ? (
                  <>
                    <Circle listening={false} radius={ST_R_INTER}    fill="white" stroke="black" strokeWidth={3} />
                    <Circle listening={false} radius={ST_R_INTER_IN} fill="white" />
                  </>
                ) : isTerminal ? (
                  <Circle listening={false} radius={ST_R_TERM} fill={color} stroke="white" strokeWidth={2.5} />
                ) : (
                  <Circle listening={false} radius={ST_R} fill={color} stroke="white" strokeWidth={2} />
                )}

                {isConnFrom && (
                  <Circle listening={false} radius={ST_R_INTER + 4} stroke="#FFD300" strokeWidth={3} fill="transparent" />
                )}

                {isHovered && !isConnFrom && (
                  <Circle
                    listening={false}
                    radius={dotRadius + 4}
                    stroke="rgba(0,0,0,0.3)" strokeWidth={2} fill="transparent"
                  />
                )}

                <Text
                  preventDefault={draggable}
                  text={station.name}
                  x={label.x} y={label.y}
                  fontSize={LABEL_FONT_SIZE}
                  fontFamily={LABEL_FONT}
                  fill="black"
                  shadowColor="white"
                  shadowBlur={4}
                  shadowOffset={{ x: 0, y: 0 }}
                />
              </Group>
            )
          })}
        </Layer>
      </Stage>

      {/* Floating line picker */}
      {linePicker && (
        <div
          ref={linePickerRef}
          className="line-picker"
          style={linePickerStyle ?? { left: linePicker.x, top: linePicker.y, visibility: 'hidden' }}
        >
          <p className="line-picker-title">Add to line:</p>
          {lines.filter(line => linePicker.lineIds.includes(line.id)).map(line => (
            <button
              key={line.id}
              className="line-picker-btn"
              style={{ background: line.color, color: pillTextColor(line.color) }}
              onClick={() => connectToLine(line.id, linePicker.fromId, linePicker.toId)}
            >
              {line.name}
            </button>
          ))}
          <button className="line-picker-cancel" onClick={closePicker}>Cancel</button>
        </div>
      )}

      {/* Station right-click menu */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="context-menu"
          style={contextMenuStyle ?? { left: contextMenu.x, top: contextMenu.y, visibility: 'hidden' }}
          onMouseLeave={closeContextMenu}
        >
          <button onClick={() => {
            dispatch({ type: 'SHOW_STATION_MODAL', stationId: contextMenu.stationId })
            closeContextMenu()
          }}>Rename</button>
          <button className="danger" onClick={() => {
            dispatch({ type: 'DELETE_STATION', id: contextMenu.stationId })
            closeContextMenu()
          }}>Delete</button>
        </div>
      )}
      </div>

      {/* Mode hints are pinned to the visible viewport, not the (possibly
          much larger) scrollable surface, so they stay on screen. */}
      {mode === 'addStation' && (
        <div className="mode-hint">Click anywhere on the map to place a new station</div>
      )}
      {mode === 'insertStation' && (
        <div className="mode-hint">Click a line segment to insert a station on it</div>
      )}
      {mode === 'connect' && !connectingFromId && (
        <div className="mode-hint">Click the first station</div>
      )}
      {mode === 'connect' && connectingFromId && !linePicker && (
        <div className="mode-hint">Click the second station, or the first again to cancel</div>
      )}
    </div>

    {/* Outside the scrolling viewport so it stays fixed in the corner. */}
    <div className="zoom-controls">
      <button
        className="zoom-btn"
        onClick={() => zoomTo(zoom / ZOOM_STEP)}
        disabled={zoom <= MIN_ZOOM}
        title="Zoom out (-)"
        aria-label="Zoom out"
      >−</button>
      <button
        className="zoom-btn zoom-level"
        onClick={() => zoomTo(1)}
        title="Reset zoom (0)"
        aria-label="Reset zoom"
      >{Math.round(zoom * 100)}%</button>
      <button
        className="zoom-btn"
        onClick={() => zoomTo(zoom * ZOOM_STEP)}
        disabled={zoom >= MAX_ZOOM}
        title="Zoom in (+)"
        aria-label="Zoom in"
      >+</button>
    </div>
    </>
  )
}
