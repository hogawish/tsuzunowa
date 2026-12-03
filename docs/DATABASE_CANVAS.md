# Database canvas (local trial)

Add a **Canvas** database view to arrange records freely. Each card opens the
original record; moving a card never edits or duplicates the record.

- Drag a card's handle, or focus the handle and use arrow keys (Shift for larger steps).
- Choose two records and a label to add a connection. Select an existing line or
  use **Saved connection** to edit its label or remove the line.
- Scroll and zoom to explore. Positions are world coordinates, independent of zoom.
- Positions and connections belong to the view and use normal node CRDT sync.
  The saved-on-device message acknowledges local persistence, not a remote-server receipt.
- Filters hide unmatched cards and their connections without deleting layout data.
- Viewers can open records and explore, but cannot save placements or connections.

The first version targets one database. Connections are annotations, not database
relation fields, task dependencies, or access grants. Up to 100 records load at a
time; use **Load more records** to fetch subsequent pages. Multi-database cards,
freehand drawing, auto-layout, and shared cursor presence are outside this version.

The server and clients must understand the new `canvas` layout before it is used
in an existing installation. This development branch has not been merged or released.
