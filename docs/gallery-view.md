# Database Gallery view

Gallery is a native database view with the same record query, field visibility,
filter, sort, record modal, and permission checks as the existing views. The
grid loads records in pages of 100. Cards close to the viewport query their
child file metadata, and only the selected image is downloaded. No record
document is opened to find a preview. A failed, deleted, or unavailable image
leaves the card readable without an image.

The card preview may use the first attached image, a record's explicitly
selected cover file, or no image. Image size, fit, and card property layout are
view settings. The selected cover file ID is stored on the record; the image
bytes stay in the existing file system and retain its access checks.
Shared database snapshots expose only an explicitly selected, ready image
under its record. The download endpoint checks the current record cover and
page-sharing grant again, so removing either revokes access. The first-image
mode renders text-only cards in shared views because unselected attachments
are not part of the shared snapshot.

Notion view enrichment converts Gallery property visibility, supported filters
and sorts, image size and fit, and compact/list layout. `page_content_first`
uses the first attached image when one exists, but the original page-content
order is not available without reading the body. This approximation is in the
difference report. The Notion API's `page_cover` selection
becomes a page-cover setting, but Notion's cover image is not itself copied by
view enrichment. This remains in the migration difference report. Property
covers and other sources without an equivalent record field also remain in the
report. ZIP import cannot infer the original Gallery view configuration and
does not invent one; API or Connector view metadata is required.

Gallery uses the `database_view.layout = gallery` value in the normal node
schema and syncs as a node attribute. The existing Notion-compatible ZIP
export/import keeps database content but does not round-trip saved view
settings; its UI and ZIP preview already state this limit. The page/PDF export
renders the view's current cards and is not a view-settings backup. Older
clients whose schema accepts only table, board, calendar, and canvas cannot
parse the new view, so they must be updated before opening a database that
contains one. Existing views and records retain their schema and behavior.
