# Import Notion Callouts

New browser ZIP imports, bulk ZIP plans, and connected page-tree migrations
convert supported Notion Callouts to Tsuzunowa Containers. HTML exports use
`aside.callout`, or `figure.callout` in older ones; saved Notion Markdown can use a `<callout>` wrapper with
tab-indented or unindented children. The API reader uses the Callout block's
rich text and owned children. These parsers never fetch an icon from the web.

Containers keep the supported child blocks in order, including nested
Containers, paragraphs, headings, lists and links. Owned child pages and
databases retain their native destination IDs. A linked database still follows
the existing migration rules; a Callout does not establish ownership of a
linked source. The browser's **Supplement from Notion** action supplements
database properties and views; it continues to preserve existing record bodies.

Emoji icons and the named text/background palette are supported. An icon that is
an image in the export ZIP is uploaded and becomes the icon of the Container, as
long as it is a JPEG, PNG or WebP image of at most 10 MB, the same as for the
icon of a page. An image with the same bytes is uploaded once, however many
Callouts show it. The server scales it down and keeps it as a JPEG, so its
transparent parts turn black.

Every other icon is omitted with `callout-icon` and the content is kept: an
image that the ZIP does not hold, one of another type or size, an address on
the web, and the icons built into Notion. The connected API and plugin routes
omit every image icon. An image that the server refuses is omitted too. The
browser import then names the page when it ends, and the bulk import adds a
`callout-icon` difference to the report of `apply`. Unknown colors use
`callout-color`. HTML exports call green `teal`, and `default_background`
means no background. Unsupported wrapper attributes and structures use
`callout-attributes` or `callout-structure`. The common migration report carries
these differences without copying an icon URL or credential into the message.
Ordinary quotes remain ordinary quotes. A list item that starts with a Callout
gets an empty first line, because the editor needs one there.

Explicit empty child paragraphs retain their positions.
Code blocks preserve their plain source without inline marks, and inline code
does not inherit a text color. From a ZIP it keeps the color and highlight put
on it. Incompatible explicit inline-code decoration is
reported as `callout-format` (ZIP) or `inline-format` (connected routes).
When inline code is linked, the safe external link or resolved native reference
takes precedence; only the incompatible code decoration is omitted and reported.
Unsafe or temporary signed links are omitted instead.

ZIP body attachments use the existing file importer and preserve their original
bytes. Connected API and plugin migrations do not gain attachment downloads in
this change: supported captions and safe reference links are retained, with
`callout-attachment-unavailable` and the existing block/Markdown difference.
Temporary signed media URLs are omitted. Review the differences before applying
a connected plan with `--allow-differences`.

Container storage uses the existing `blockquote` block with `container`, `icon`
and `blockBackground` attributes. `icon` is one emoji or the ID of an uploaded
image. A client from before image icons shows such a Container without an icon
and keeps the value when it saves. Clients from before Containers can retain the quote's children
and block IDs, but may drop the new decoration attributes when saving. Use an
updated client to preserve Container presentation.

Completed plans and applied checkpoints keep the exact content they originally
planned; upgrading does not rewrite migrated pages. An unfinished connected
collection with older, flattened Callout content is reread from its same
configured source or saved capture. Use a new output directory to preview new
conversion for a previously completed plan, and review the destination before
starting a separate import.

The conversion follows the public [Notion block schema](https://developers.notion.com/reference/block)
and [Notion Markdown format](https://developers.notion.com/guides/data-apis/notion-flavored-markdown).
It adds no external assets or dependencies.
