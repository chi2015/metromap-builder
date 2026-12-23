/* global __APP_VERSION__ */
export default function Toolbar({ mode, canUndo, canRedo, dispatch, onAddLine, onSaveMap, onLoadMap }) {
  const btn = (m, label) => (
    <button
      className={`tool-btn ${mode === m ? 'active' : ''}`}
      onClick={() => dispatch({ type: 'SET_MODE', mode: m })}
    >
      {label}
    </button>
  )

  return (
    <div className="toolbar">
      <div className="toolbar-group">
        {btn('select',        'Select')}
        {btn('addStation',    'Add Station')}
        {btn('insertStation', 'Insert on Line')}
        {btn('connect',       'Connect')}
      </div>

      <div className="toolbar-group">
        <button className="tool-btn" onClick={onAddLine}>
          + New Line
        </button>
      </div>

      <div className="toolbar-group">
        <button className="tool-btn" onClick={onSaveMap} title="Save map to an XML file">
          Save
        </button>
        <button className="tool-btn" onClick={onLoadMap} title="Load map from an XML file">
          Load
        </button>
      </div>

      <div className="toolbar-group toolbar-history">
        <button className="tool-btn icon-btn" onClick={() => dispatch({ type: 'UNDO' })} disabled={!canUndo} title="Undo (Ctrl+Z)">
          ↩
        </button>
        <button className="tool-btn icon-btn" onClick={() => dispatch({ type: 'REDO' })} disabled={!canRedo} title="Redo (Ctrl+Y)">
          ↪
        </button>
      </div>

      <div className="toolbar-help">
        <span>Select: click to rename, drag to move</span>
        <span>Insert on Line: click a segment to add a station on it</span>
        <span>Connect: pick a line → click stations to extend it</span>
        <span className="app-version">v{__APP_VERSION__}</span>
      </div>
    </div>
  )
}
