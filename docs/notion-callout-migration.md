# Import Notion Callouts

New browser ZIP imports, bulk ZIP plans, and connected page-tree migrations
convert supported Notion Callouts to Tsuzunowa Containers. HTML exports use
`aside.callout`, or `figure.callout` in older ones; saved Notion Markdown can use a `<callout>` wrapper with
tab-indented or unindented children. The API reader uses the Callout block's
rich text and owned children. These parsers do not fetch external icons.

Containers keep the supported child blocks in order, including nested
Containers, paragraphs, headings, lists and links. Owned child pages and
databases retain their native destination IDs. A linked database still follows
the existing migration rules; a Callout does not establish ownership of a
linked source. The browser's **Supplement from Notion** action supplements
database properties and views; it continues to preserve existing record bodies.

Emoji icons and the named text/background palette are supported. URL, file,
custom and native Notion icons are omitted with `callout-icon`; unknown colors
use `callout-color`. HTML exports call green `teal`, and `default_background`
means no background. Unsupported wrapper attributes and structures use
`callout-attributes` or `callout-structure`. The common migration report carries
these differences without copying an icon URL or credential into the message.
Ordinary quotes remain ordinary quotes. A list item that starts with a Callout
gets an empty first line, because the editor needs one there.

Explicit empty child paragraphs retain their positions. Brown Container
backgrounds are supported; brown text and inline highlights use
`callout-color` because the current inline palette cannot display them.
Code blocks preserve their plain source without inline marks, and inline code
does not inherit a text color. Incompatible explicit inline-code decoration is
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
and `blockBackground` attributes. Older clients can retain the quote's children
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
