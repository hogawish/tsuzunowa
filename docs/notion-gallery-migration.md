# Notion Gallery migration

Native Gallery is available independently of Notion. Migration uses a user
initiated, read-only source connection owned or managed by that user or their
organization. The existing API, Connector, and CLI enrichment paths all call
the common database view converter. This change adds Gallery view metadata to
that converter; it does not create a background sync or change a live Notion
workspace.

A ZIP import preserves database rows, page bodies, and attachments. Its HTML
and CSV entries do not reliably identify every saved view or its cover settings,
so ZIP import does not guess that a database was a Gallery. Notion's own export
help says a database export can select only the current or default view, not all
views at once. When view metadata is available through the explicit read-only
API enrichment, Gallery layout, supported property visibility, filters, sorts,
cover source, size, aspect, and card layout are converted. Repeating enrichment
updates the same source view rather than creating a duplicate.

The official Views API uses `cover.type = page_content`, `page_cover`, or
`property`; `cover: null` explicitly clears the cover. A missing cover value is
unknown and maps to no preview, with a difference reported. `page_content_first` is accepted for older snapshots.
The first attached image can differ from the original first image in the body,
so that mapping is marked as an approximation in the difference report. API
enrichment does not copy Notion page-cover image bytes or file-property images;
those missing sources are reported. The ZIP parser tracks body image references and attachment bytes, but it has no unambiguous source-page-cover identity or durable mapping from the API cover URL to an imported attachment; matching by filename or order would risk selecting the wrong file. Existing body and attachment content is
not replaced by view enrichment.

References:
- https://developers.notion.com/guides/data-apis/working-with-views
- https://www.notion.com/help/export-your-content
