// Serialize / parse the map state to and from an XML document.
//
// Schema:
// <metromap version="1">
//   <stations>
//     <station id="..." name="..." x="140" y="200"/>
//     ...
//   </stations>
//   <lines>
//     <line id="..." name="Bakerloo" color="#B36305">
//       <edge from="stationIdA" to="stationIdB"/>
//       ...
//     </line>
//   </lines>
// </metromap>
//
// Uses the browser's built-in DOMParser/XMLSerializer so text escaping is
// handled for us rather than hand-built with string concatenation.

export function serializeMapToXml({ lines, stations }) {
  const doc = document.implementation.createDocument(null, 'metromap', null)
  const root = doc.documentElement
  root.setAttribute('version', '1')

  const stationsEl = doc.createElement('stations')
  for (const s of stations) {
    const el = doc.createElement('station')
    el.setAttribute('id', s.id)
    el.setAttribute('name', s.name)
    el.setAttribute('x', String(s.x))
    el.setAttribute('y', String(s.y))
    stationsEl.appendChild(el)
  }
  root.appendChild(stationsEl)

  const linesEl = doc.createElement('lines')
  for (const l of lines) {
    const el = doc.createElement('line')
    el.setAttribute('id', l.id)
    el.setAttribute('name', l.name)
    el.setAttribute('color', l.color)
    for (const [from, to] of l.edges) {
      const edgeEl = doc.createElement('edge')
      edgeEl.setAttribute('from', from)
      edgeEl.setAttribute('to', to)
      el.appendChild(edgeEl)
    }
    linesEl.appendChild(el)
  }
  root.appendChild(linesEl)

  return '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(doc)
}

// Throws an Error with a human-readable message if the XML is malformed
// or doesn't describe a usable map.
export function parseMapFromXml(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml')

  const parserError = doc.querySelector('parsererror')
  if (parserError) {
    throw new Error('The file is not valid XML.')
  }

  const root = doc.documentElement
  if (!root || root.tagName !== 'metromap') {
    throw new Error('The file does not look like a metro map (missing <metromap> root element).')
  }

  const stations = Array.from(root.querySelectorAll('stations > station')).map(el => ({
    id:   el.getAttribute('id'),
    name: el.getAttribute('name') ?? '',
    x:    Number(el.getAttribute('x')),
    y:    Number(el.getAttribute('y')),
  }))

  for (const s of stations) {
    if (!s.id || Number.isNaN(s.x) || Number.isNaN(s.y)) {
      throw new Error('The file contains a malformed <station> entry.')
    }
  }

  const stationIds = new Set(stations.map(s => s.id))

  const lines = Array.from(root.querySelectorAll('lines > line')).map(lineEl => {
    const id    = lineEl.getAttribute('id')
    const name  = lineEl.getAttribute('name') ?? ''
    const color = lineEl.getAttribute('color') ?? '#000000'
    if (!id) throw new Error('The file contains a <line> entry without an id.')

    const edges = Array.from(lineEl.querySelectorAll('edge')).map(edgeEl => {
      const from = edgeEl.getAttribute('from')
      const to   = edgeEl.getAttribute('to')
      if (!from || !to || !stationIds.has(from) || !stationIds.has(to)) {
        throw new Error(`Line "${name}" has an <edge> referencing an unknown station.`)
      }
      return [from, to]
    })

    return { id, name, color, edges }
  })

  return { stations, lines }
}
