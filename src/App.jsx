import { useReducer, useCallback, useEffect, useRef } from 'react'
import { v4 as uuid } from 'uuid'
import MapCanvas from './components/MapCanvas'
import Toolbar from './components/Toolbar'
import LineLegend from './components/LineLegend'
import StationNameModal from './components/StationNameModal'
import LineNameModal from './components/LineNameModal'
import './App.css'
import { TUBE_COLORS } from './constants'
import { serializeMapToXml, parseMapFromXml } from './mapXml'

// Convert an ordered list of station ids into explicit edges so the seed map
// matches the edge-based data model used everywhere else.
function idsToEdges(ids) {
  const edges = []
  for (let i = 0; i < ids.length - 1; i++) edges.push([ids[i], ids[i + 1]])
  return edges
}

function createSeedData() {
  const s1 = { id: uuid(), name: 'Paddington',    x: 140, y: 200 }
  const s2 = { id: uuid(), name: 'Oxford Circus', x: 340, y: 200 }
  const s3 = { id: uuid(), name: 'Liverpool St',  x: 580, y: 200 }
  const s4 = { id: uuid(), name: 'Waterloo',      x: 340, y: 380 }
  const s5 = { id: uuid(), name: 'Brixton',       x: 340, y: 520 }
  const s6 = { id: uuid(), name: "King's Cross",  x: 480, y: 120 }
  const s7 = { id: uuid(), name: 'Heathrow',      x: 80,  y: 120 }
  const s8 = { id: uuid(), name: 'Hammersmith',   x: 80,  y: 380 }

  return {
    stations: [s1, s2, s3, s4, s5, s6, s7, s8],
    lines: [
      { id: uuid(), name: 'Bakerloo',  color: '#B36305', edges: idsToEdges([s7.id, s1.id, s2.id, s4.id, s5.id]) },
      { id: uuid(), name: 'Victoria',  color: '#0098D4', edges: idsToEdges([s6.id, s2.id, s4.id, s5.id]) },
      { id: uuid(), name: 'Piccadilly',color: '#003688', edges: idsToEdges([s7.id, s1.id, s6.id, s3.id]) },
    ],
  }
}

const MAX_HISTORY = 20

function snapshot({ lines, stations, selectedLineId }) {
  return { lines, stations, selectedLineId }
}

function pushHistory(state) {
  return {
    ...state,
    past:   [...state.past, snapshot(state)].slice(-MAX_HISTORY),
    future: [],
  }
}

// Removes a station's edges from one line. If the station was a plain middle
// stop on that line (exactly two neighbours), its two edges are replaced by a
// single edge joining those neighbours, so the line stays continuous. Endpoints
// and branch points (1 or 3+ neighbours) just lose their edges.
function bridgeOrRemoveStation(line, stationId) {
  const touching = line.edges.filter(([a, b]) => a === stationId || b === stationId)
  if (!touching.length) return line

  const kept = line.edges.filter(([a, b]) => a !== stationId && b !== stationId)
  const neighbours = [...new Set(touching.map(([a, b]) => (a === stationId ? b : a)))]
  if (neighbours.length !== 2) return { ...line, edges: kept }

  const [n1, n2] = neighbours
  const alreadyLinked = kept.some(([a, b]) => (a === n1 && b === n2) || (a === n2 && b === n1))
  if (alreadyLinked) return { ...line, edges: kept }

  // Put the bridge where the first removed edge was, keeping edge order stable.
  const firstIdx = line.edges.indexOf(touching[0])
  const edges = []
  line.edges.forEach((edge, i) => {
    if (i === firstIdx) edges.push([n1, n2])
    else if (!touching.includes(edge)) edges.push(edge)
  })
  return { ...line, edges }
}

function reducer(state, action) {
  switch (action.type) {

    case 'SET_MODE':
      return { ...state, mode: action.mode, connectingFromId: null }

    case 'SELECT_LINE':
      return { ...state, selectedLineId: action.lineId }

    case 'ADD_STATION': {
      const station = { id: uuid(), name: action.name || 'New Station', x: action.x, y: action.y }
      return pushHistory({ ...state, stations: [...state.stations, station] })
    }

    case 'MOVE_STATION': {
      const stations = state.stations.map(s =>
        s.id === action.id ? { ...s, x: action.x, y: action.y } : s
      )
      return { ...state, stations }
    }

    case 'MOVE_STATION_COMMIT': {
      const stations = state.stations.map(s =>
        s.id === action.id ? { ...s, x: action.x, y: action.y } : s
      )
      return pushHistory({ ...state, stations })
    }

    case 'RENAME_STATION': {
      const stations = state.stations.map(s =>
        s.id === action.id ? { ...s, name: action.name } : s
      )
      return pushHistory({ ...state, stations })
    }

    // Inserts a brand-new station in the middle of an existing edge, splitting
    // that one edge into two ([from, new] and [new, to]) on the given line.
    // Other lines that happen to run over the same two stations are untouched.
    case 'INSERT_STATION_ON_EDGE': {
      const { lineId, fromId, toId, x, y, name } = action
      const station = { id: uuid(), name: name || 'New Station', x, y }
      const lines = state.lines.map(l => {
        if (l.id !== lineId) return l
        const edges = l.edges.flatMap(([a, b]) => {
          const isTargetEdge = (a === fromId && b === toId) || (a === toId && b === fromId)
          return isTargetEdge ? [[a, station.id], [station.id, b]] : [[a, b]]
        })
        return { ...l, edges }
      })
      return pushHistory({ ...state, stations: [...state.stations, station], lines })
    }

    case 'DELETE_STATION': {
      return pushHistory({
        ...state,
        connectingFromId: state.connectingFromId === action.id ? null : state.connectingFromId,
        stationModal:     state.stationModal === action.id ? null : state.stationModal,
        stations: state.stations.filter(s => s.id !== action.id),
        lines: state.lines.map(l => bridgeOrRemoveStation(l, action.id)),
      })
    }

    case 'ADD_LINE': {
      const usedColors = state.lines.map(l => l.color.toLowerCase())
      const fallback   = TUBE_COLORS.find(c => !usedColors.includes(c.hex.toLowerCase()))?.hex ?? TUBE_COLORS[0].hex
      // Never let a new line silently reuse a colour another line already has.
      const requested  = action.color && !usedColors.includes(action.color.toLowerCase()) ? action.color : null
      const color      = requested || fallback
      const line       = { id: uuid(), name: action.name || 'New Line', color, edges: [] }
      return pushHistory({ ...state, lines: [...state.lines, line], selectedLineId: line.id })
    }

    case 'RENAME_LINE': {
      const lines = state.lines.map(l => l.id === action.id ? { ...l, name: action.name } : l)
      return pushHistory({ ...state, lines })
    }

    case 'DELETE_LINE': {
      return pushHistory({
        ...state,
        lines:          state.lines.filter(l => l.id !== action.id),
        selectedLineId: state.selectedLineId === action.id ? null : state.selectedLineId,
      })
    }

    case 'SET_CONNECTING_FROM':
      return { ...state, connectingFromId: action.stationId }

    // Edge-based connect: add exactly one segment [fromId, toId] to the line.
    // No other stations are implied — this is the only segment created.
    case 'CONNECT_STATIONS': {
      const { lineId, fromId, toId } = action
      if (fromId === toId) return { ...state, connectingFromId: null }

      const lines = state.lines.map(l => {
        if (l.id !== lineId) return l
        // Prevent duplicate edges (either direction)
        const exists = l.edges.some(([a, b]) =>
          (a === fromId && b === toId) || (a === toId && b === fromId)
        )
        if (exists) return l
        return { ...l, edges: [...l.edges, [fromId, toId]] }
      })
      return pushHistory({ ...state, lines, connectingFromId: null })
    }

    case 'UNDO': {
      if (!state.past.length) return state
      const past   = [...state.past]
      const snap   = past.pop()
      const future = [snapshot(state), ...state.future].slice(0, MAX_HISTORY)
      return { ...state, ...snap, past, future }
    }

    case 'REDO': {
      if (!state.future.length) return state
      const future = [...state.future]
      const snap   = future.shift()
      const past   = [...state.past, snapshot(state)].slice(-MAX_HISTORY)
      return { ...state, ...snap, past, future }
    }

    // Replaces the whole map (used after loading an XML file). Pushed onto
    // history so the previously-open map can be undone back into.
    case 'LOAD_MAP': {
      return pushHistory({
        ...state,
        lines:            action.lines,
        stations:         action.stations,
        selectedLineId:   null,
        connectingFromId: null,
      })
    }

    case 'SHOW_STATION_MODAL': return { ...state, stationModal: action.stationId }
    case 'HIDE_STATION_MODAL':  return { ...state, stationModal: null }
    case 'SHOW_LINE_MODAL':    return { ...state, lineModal: action.lineId }
    case 'HIDE_LINE_MODAL':    return { ...state, lineModal: null }

    default:
      return state
  }
}

const seed = createSeedData()
const initialState = {
  ...seed,
  mode:             'select',
  selectedLineId:   null,
  connectingFromId: null,
  stationModal:     null,
  lineModal:        null,
  past:             [],
  future:           [],
}

export default function App() {
  const [state, dispatch] = useReducer(reducer, initialState)
  const pendingCoords = useRef(null)
  const fileInputRef = useRef(null)

  useEffect(() => {
    function onKey(e) {
      const tag = document.activeElement?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        e.preventDefault(); dispatch({ type: 'UNDO' })
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.shiftKey && e.key === 'z'))) {
        e.preventDefault(); dispatch({ type: 'REDO' })
      }
      if (e.key === 'Escape') {
        dispatch({ type: 'SET_CONNECTING_FROM', stationId: null })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const handleCanvasAddStation = useCallback((x, y) => {
    pendingCoords.current = { x, y }
    dispatch({ type: 'SHOW_STATION_MODAL', stationId: '__new__' })
  }, [])

  // Clicking a line segment in "insert on line" mode also opens the (shared)
  // new-station modal, but tags the pending coords with the edge to split so
  // confirm can route to INSERT_STATION_ON_EDGE instead of plain ADD_STATION.
  const handleInsertStationOnEdge = useCallback((lineId, fromId, toId, x, y) => {
    pendingCoords.current = { x, y, insertEdge: { lineId, fromId, toId } }
    dispatch({ type: 'SHOW_STATION_MODAL', stationId: '__new__' })
  }, [])

  const handleStationModalConfirm = useCallback((name) => {
    if (state.stationModal === '__new__') {
      const pending = pendingCoords.current || { x: 300, y: 300 }
      pendingCoords.current = null
      if (pending.insertEdge) {
        const { lineId, fromId, toId } = pending.insertEdge
        dispatch({ type: 'INSERT_STATION_ON_EDGE', lineId, fromId, toId, x: pending.x, y: pending.y, name })
      } else {
        dispatch({ type: 'ADD_STATION', name, x: pending.x, y: pending.y })
      }
    } else {
      dispatch({ type: 'RENAME_STATION', id: state.stationModal, name })
    }
    dispatch({ type: 'HIDE_STATION_MODAL' })
  }, [state.stationModal])

  const handleStationModalCancel = useCallback(() => {
    pendingCoords.current = null
    dispatch({ type: 'HIDE_STATION_MODAL' })
  }, [])

  const handleSaveMap = useCallback(() => {
    const input = window.prompt('Save map as:', 'metromap')
    if (input === null) return // cancelled

    const trimmed = input.trim().replace(/[\\/:*?"<>|]/g, '') || 'metromap'
    const filename = trimmed.toLowerCase().endsWith('.xml') ? trimmed : `${trimmed}.xml`

    const xml = serializeMapToXml(state)
    const blob = new Blob([xml], { type: 'application/xml' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
  }, [state])

  const handleLoadMapClick = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  const handleLoadMapFile = useCallback((e) => {
    const file = e.target.files?.[0]
    e.target.value = '' // allow re-selecting the same file later
    if (!file) return

    const reader = new FileReader()
    reader.onload = () => {
      try {
        const { stations, lines } = parseMapFromXml(String(reader.result))
        dispatch({ type: 'LOAD_MAP', stations, lines })
      } catch (err) {
        window.alert(`Could not load map: ${err.message}`)
      }
    }
    reader.onerror = () => {
      window.alert('Could not read the selected file.')
    }
    reader.readAsText(file)
  }, [])

  const handleLineModalConfirm = useCallback((name, color) => {
    if (state.lineModal === '__new__') {
      dispatch({ type: 'ADD_LINE', name, color })
    } else {
      dispatch({ type: 'RENAME_LINE', id: state.lineModal, name })
    }
    dispatch({ type: 'HIDE_LINE_MODAL' })
  }, [state.lineModal])

  const currentStation = state.stationModal && state.stationModal !== '__new__'
    ? state.stations.find(s => s.id === state.stationModal) : null

  const currentLine = state.lineModal && state.lineModal !== '__new__'
    ? state.lines.find(l => l.id === state.lineModal) : null

  return (
    <div className="app">
      <header className="app-header">
        <span className="app-title">Metro Map Builder</span>
        <span className="app-subtitle">London Underground style — interactive diagram editor</span>
      </header>

      <Toolbar
        mode={state.mode}
        canUndo={state.past.length > 0}
        canRedo={state.future.length > 0}
        dispatch={dispatch}
        onAddLine={() => dispatch({ type: 'SHOW_LINE_MODAL', lineId: '__new__' })}
        onSaveMap={handleSaveMap}
        onLoadMap={handleLoadMapClick}
      />
      <input
        ref={fileInputRef}
        type="file"
        accept=".xml,application/xml,text/xml"
        style={{ display: 'none' }}
        onChange={handleLoadMapFile}
      />

      <main className="app-body">
        <MapCanvas
          lines={state.lines}
          stations={state.stations}
          mode={state.mode}
          selectedLineId={state.selectedLineId}
          connectingFromId={state.connectingFromId}
          dispatch={dispatch}
          onCanvasAddStation={handleCanvasAddStation}
          onInsertStationOnEdge={handleInsertStationOnEdge}
        />
      </main>

      <LineLegend
        lines={state.lines}
        selectedLineId={state.selectedLineId}
        dispatch={dispatch}
        onRenameLine={(lineId) => dispatch({ type: 'SHOW_LINE_MODAL', lineId })}
      />

      {state.stationModal && (
        <StationNameModal
          initialName={currentStation?.name ?? ''}
          isNew={state.stationModal === '__new__'}
          onConfirm={handleStationModalConfirm}
          onCancel={handleStationModalCancel}
          onDelete={() => dispatch({ type: 'DELETE_STATION', id: state.stationModal })}
        />
      )}

      {state.lineModal && (
        <LineNameModal
          initialName={currentLine?.name ?? ''}
          isNew={state.lineModal === '__new__'}
          usedColors={state.lines.map(l => l.color)}
          onConfirm={handleLineModalConfirm}
          onCancel={() => dispatch({ type: 'HIDE_LINE_MODAL' })}
        />
      )}
    </div>
  )
}
