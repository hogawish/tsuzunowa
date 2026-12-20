# Gallery database view

Gallery is a native database view. It uses the existing record query, field visibility,
filter, sort, record editor, creation flow, and access controls. Cards use a responsive
grid; narrow screens show fewer columns. Records are paged through the existing query.

The cover source can be none, the first attached image, or an explicitly selected
record cover. Cards near the viewport mount their preview; those outside it retain their card height and text but do not
request file metadata or image bytes. Preview mode `none` skips the metadata query. Image downloads use the existing file endpoint,
and failed or removed images leave the card usable. The card does not fetch record
body content merely to show a preview.

For shared databases, explicitly selected, ready image covers are included in the
shared snapshot. The download endpoint checks that the image remains selected and
the viewer still has access. Unselected attachments are not disclosed; consequently
the first-image mode shows no preview in a shared view.
Shared cards open a read-only record dialog on demand. The dialog uses the
existing record export read path, which rechecks the shared page, database,
record ownership, and body-referenced file access. Opening a card loads that
record's body; scrolling the gallery does not load other record bodies.

Gallery uses `database_view.layout = gallery` in the normal node schema and syncs as
a node attribute. Existing database records and other views keep their schema and
behavior. Older clients that accept only table, board, calendar, and canvas must be
updated before opening a database containing Gallery. The existing Notion-compatible
ZIP export/import preserves database content but does not round-trip saved view
settings; page/PDF export renders the current cards and is not a settings backup.

Notion API view conversion is tracked separately and is not required to create or
use a native Gallery view.
