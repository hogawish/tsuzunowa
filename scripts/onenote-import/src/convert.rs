use anyhow::{Context, Result, ensure};
use onenote_parser::{
    Parser,
    contents::{
        Content, EmbeddedFile, FileDataStatus, Image, OutlineElement, OutlineItem, RichText,
    },
    page::{Page, PageContent},
    section::SectionEntry,
};
use percent_encoding::percent_decode_str;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{self, BufRead, BufReader, Read},
    path::PathBuf,
};
use typed_path::TypedPathBuf;
use uuid::Uuid;
use zip::{ZipWriter, write::SimpleFileOptions};

// Transfer v1's mapper rewrites references to this synthetic source workspace.
const SOURCE: &str = "https://onenote-import.invalid";
const WORKSPACE: &str = "onenote";
const NODE_LIMIT: usize = 5_000;
const FILE_LIMIT: usize = 5_000;
const FILE_SIZE: u64 = 512 * 1024 * 1024;
const BODY_SIZE: usize = 6 * 1024 * 1024;

fn check_attachment(count: usize, used: u64, size: u64) -> Result<()> {
    ensure!(count < FILE_LIMIT, "OneNote exceeds 5,000 items");
    ensure!(
        size <= FILE_SIZE.saturating_sub(used),
        "Attachments exceed 512 MB in total"
    );
    Ok(())
}

struct Node<'a> {
    parent: Option<usize>,
    name: String,
    page: Option<&'a Page>,
    guid: Option<Uuid>,
}

fn add_node<'a>(
    nodes: &mut Vec<Node<'a>>,
    parent: Option<usize>,
    name: &str,
    page: Option<&'a Page>,
) -> Result<usize> {
    ensure!(nodes.len() < NODE_LIMIT, "OneNote exceeds 5,000 items");
    let id = nodes.len();
    nodes.push(Node {
        parent,
        name: name.chars().take(10_000).collect(),
        page,
        guid: page.and_then(|page| parse_guid(page.link_target_id())),
    });
    Ok(id)
}

fn collect_entries<'a>(
    entries: &'a [SectionEntry],
    parent: usize,
    nodes: &mut Vec<Node<'a>>,
    depth: usize,
) -> Result<()> {
    ensure!(depth < 55, "OneNote section groups are nested too deeply");
    for entry in entries {
        match entry {
            SectionEntry::SectionGroup(group) => {
                let group_id = add_node(nodes, Some(parent), group.display_name(), None)?;
                collect_entries(group.entries(), group_id, nodes, depth + 1)?;
            }
            SectionEntry::Section(section) => {
                let section_id = add_node(nodes, Some(parent), section.display_name(), None)?;
                nodes[section_id].guid = parse_guid(&section.file_identity().to_string());
                let mut ancestors = vec![section_id];
                for page in section
                    .page_series()
                    .iter()
                    .flat_map(|series| series.pages())
                {
                    let parent = page_parent(&mut ancestors, page.level());
                    ensure!(
                        depth + ancestors.len() < 61,
                        "OneNote pages are nested too deeply"
                    );
                    let label = page
                        .title_text()
                        .filter(|title| !title.trim().is_empty())
                        .unwrap_or("Untitled");
                    let page_id = add_node(nodes, Some(parent), label, Some(page))?;
                    ancestors.push(page_id);
                }
            }
        }
    }
    Ok(())
}

fn page_parent(ancestors: &mut Vec<usize>, level: i32) -> usize {
    ancestors.truncate((level.max(1) as usize).min(ancestors.len()));
    ancestors[ancestors.len() - 1]
}

fn parse_guid(value: &str) -> Option<Uuid> {
    Uuid::parse_str(value.trim_matches(['{', '}']))
        .ok()
        .filter(|id| !id.is_nil())
}

fn link_target_id(target: &str) -> Option<Uuid> {
    let decoded = percent_decode_str(target).decode_utf8_lossy();
    let lower = decoded.to_ascii_lowercase();
    let mut parameters = lower.split(['&', '#', '?']);
    let page = parameters
        .clone()
        .find_map(|part| part.strip_prefix("page-id="));
    if let Some(page) = page {
        // A broken page reference must not silently lead to its section.
        return parse_guid(page);
    }
    parse_guid(parameters.find_map(|part| part.strip_prefix("section-id="))?)
}

fn node_id(index: usize) -> String {
    format!("n{index}")
}

pub fn write_notebooks(
    paths: &[PathBuf],
    output: &mut ZipWriter<&mut File>,
    staging: &std::path::Path,
    input: &std::path::Path,
) -> Result<Value> {
    let audit = crate::audit::Audit::default();
    let parser = Parser::new_with_fs(crate::audit::Observed(&audit));
    let books = paths
        .iter()
        .map(|path| {
            parser
                .parse_notebook(TypedPathBuf::from(path.to_string_lossy().as_ref()).to_path())
                .with_context(|| {
                    format!(
                        "Could not read index {} (damaged, encrypted or unsupported)",
                        path.strip_prefix(staging).unwrap_or(path).display()
                    )
                })
        })
        .collect::<Result<Vec<_>>>()?;

    let notes = audit.check(staging, &books, paths)?;
    let mut nodes = Vec::new();
    if books.len() > 1 {
        add_node(&mut nodes, None, "OneNote import", None)?;
    }
    for (book, path) in books.iter().zip(paths) {
        let label = if path.parent() == Some(staging) {
            input.file_stem()
        } else {
            path.parent().and_then(|p| p.file_name())
        }
        .and_then(|name| name.to_str())
        .unwrap_or("OneNote");
        let root = add_node(&mut nodes, (books.len() > 1).then_some(0), label, None)?;
        collect_entries(book.entries(), root, &mut nodes, 0)?;
    }

    let mut targets = HashMap::new();
    let mut ambiguous = HashSet::new();
    for (index, node) in nodes.iter().enumerate() {
        if let Some(guid) = node.guid
            && targets.insert(guid, index).is_some()
        {
            ambiguous.insert(guid);
        }
    }
    targets.retain(|guid, _| !ambiguous.contains(guid));

    let mut conversion = Conversion {
        output,
        targets,
        files: Vec::new(),
        file_bytes: 0,
        notes: Vec::new(),
        note_keys: HashSet::new(),
    };
    ensure!(
        nodes.iter().any(|node| node.page.is_some()),
        "No readable pages. Check for damaged, encrypted or unsupported sections."
    );
    for note in notes {
        conversion.note("n0", "source-content-omitted", &note);
    }
    let imported = nodes.iter().enumerate().map(|(index, node)| {
        let id = node_id(index);
        let body = match node.page {
            Some(page) => conversion.page(page, &id)?,
            None => Vec::new(),
        };
        ensure!(serde_json::to_vec(&body)?.len() <= BODY_SIZE, "Page {} exceeds Tsuzunowa's document size limit", node.name);
        Ok(json!({ "id": id, "parentId": node.parent.map(node_id), "kind": "page", "name": node.name, "body": body }))
    }).collect::<Result<Vec<_>>>()?;
    ensure!(
        nodes.len() + conversion.files.len() <= NODE_LIMIT,
        "OneNote exceeds 5,000 items"
    );
    let exported_at =
        time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339)?;
    Ok(
        json!({ "format": "tsuzunowa-transfer", "version": 1, "exportedAt": exported_at,
        "source": { "origin": SOURCE, "workspaceId": WORKSPACE }, "nodes": imported, "files": conversion.files,
        "notes": conversion.notes, "icons": [], "people": [], "outside": [] }),
    )
}

struct Conversion<'a, 'file> {
    output: &'a mut ZipWriter<&'file mut File>,
    targets: HashMap<Uuid, usize>,
    files: Vec<Value>,
    file_bytes: u64,
    notes: Vec<Value>,
    note_keys: HashSet<(String, &'static str, String)>,
}

impl Conversion<'_, '_> {
    fn note(&mut self, page: &str, code: &'static str, detail: &str) {
        let detail: String = detail.chars().take(10_000).collect();
        if self
            .note_keys
            .insert((page.to_owned(), code, detail.clone()))
        {
            self.notes
                .push(json!({ "nodeId": page, "code": code, "detail": detail }));
        }
    }

    fn outline_layout(&mut self, page: &str, list: bool, indented: bool, tagged: bool) {
        for (present, detail) in [
            (list, "Bullet or number markers"),
            (indented, "Outline indentation"),
            (tagged, "Note tags or task state"),
        ] {
            if present {
                self.note(page, "source-layout-flattened", detail);
            }
        }
    }

    fn page(&mut self, page: &Page, id: &str) -> Result<Vec<Value>> {
        let mut blocks = Vec::new();
        for content in page.contents() {
            match content {
                PageContent::Outline(outline) => {
                    // The root outline sets the baseline for its first paragraphs.
                    self.outline(outline.items(), false, id, &mut blocks)?;
                }
                PageContent::Image(image) => self.image(image, id, &mut blocks)?,
                PageContent::EmbeddedFile(file) => self.file(file, id, &mut blocks)?,
                _ => self.note(
                    id,
                    "source-content-omitted",
                    "Handwriting or unsupported page content",
                ),
            }
        }
        Ok(blocks)
    }

    fn outline(
        &mut self,
        items: &[OutlineItem],
        indented: bool,
        page: &str,
        blocks: &mut Vec<Value>,
    ) -> Result<()> {
        for item in items {
            match item {
                OutlineItem::Group(group) => {
                    self.outline(
                        group.outlines(),
                        indented || group.child_level() > 0,
                        page,
                        blocks,
                    )?;
                }
                OutlineItem::Element(element) => self.element(element, indented, page, blocks)?,
            }
        }
        Ok(())
    }

    fn element(
        &mut self,
        element: &OutlineElement,
        indented: bool,
        page: &str,
        blocks: &mut Vec<Value>,
    ) -> Result<()> {
        let tagged = element.contents().iter().any(|content| {
            content
                .rich_text()
                .is_some_and(|text| !text.note_tags().is_empty())
        });
        self.outline_layout(page, !element.list_contents().is_empty(), indented, tagged);
        for content in element.contents() {
            match content {
                Content::RichText(text) => {
                    let leaves = self.text(text, page);
                    if !leaves.is_empty() {
                        paragraph(page, blocks, leaves);
                    }
                    if !text.embedded_objects().is_empty() || !text.math_inline_objects().is_empty()
                    {
                        self.note(
                            page,
                            "source-content-omitted",
                            "Inline equation or embedded ink",
                        );
                    }
                }
                Content::Image(image) => self.image(image, page, blocks)?,
                Content::EmbeddedFile(file) => self.file(file, page, blocks)?,
                Content::Table(table) => {
                    self.note(
                        page,
                        "source-layout-flattened",
                        "Table content imported in reading order",
                    );
                    for cell in table.contents().iter().flat_map(|row| row.contents()) {
                        for inner in cell.contents() {
                            self.element(inner, false, page, blocks)?;
                        }
                    }
                }
                _ => self.note(
                    page,
                    "source-content-omitted",
                    "Handwriting or unsupported outline content",
                ),
            }
        }
        // An element's level applies to its children, not to its own text.
        self.outline(
            element.children(),
            indented || element.child_level() > 0,
            page,
            blocks,
        )
    }

    fn href(&mut self, target: &str, page: &str) -> Option<String> {
        let lower = target.to_ascii_lowercase();
        let microsoft_web = lower
            .strip_prefix("https://")
            .and_then(|url| url.split('/').next())
            .is_some_and(|host| {
                matches!(
                    host,
                    "onedrive.live.com"
                        | "onenote.com"
                        | "www.onenote.com"
                        | "onenote.cloud.microsoft"
                ) || host.ends_with(".sharepoint.com")
                    || host.ends_with(".microsoftpersonalcontent.com")
            });
        let has_target = ["page-id=", "page-id%3d", "section-id=", "section-id%3d"]
            .iter()
            .any(|parameter| lower.contains(parameter));
        if lower.starts_with("onenote:") || (microsoft_web && has_target) {
            if let Some(index) = link_target_id(target).and_then(|id| self.targets.get(&id)) {
                return Some(format!("/{WORKSPACE}/{}", node_id(*index)));
            }
            self.note(
                page,
                "source-link-unresolved",
                "A OneNote link points outside the import or has an ambiguous target",
            );
            return None;
        }
        if ["https://", "http://", "mailto:", "tel:"]
            .iter()
            .any(|scheme| lower.starts_with(scheme))
        {
            return Some(target.to_owned());
        }
        self.note(page, "source-link-unresolved", "Unsupported link address");
        None
    }

    fn text(&mut self, rich: &RichText, page: &str) -> Vec<Value> {
        let utf16: Vec<_> = rich.text().encode_utf16().collect();
        let links = rich.hyperlinks();
        let styles = rich.text_run_formatting();
        let mut boundaries = vec![0, utf16.len()];
        boundaries.extend(
            rich.text_run_indices()
                .iter()
                .map(|offset| *offset as usize),
        );
        boundaries.extend(
            links
                .iter()
                .flat_map(|link| [link.start() as usize, link.end() as usize]),
        );
        boundaries.retain(|offset| *offset <= utf16.len());
        boundaries.sort_unstable();
        boundaries.dedup();
        let mut leaves = Vec::new();
        for segment in boundaries.windows(2) {
            let [start, end] = [segment[0], segment[1]];
            let run = rich
                .text_run_indices()
                .partition_point(|offset| *offset as usize <= start);
            let style = styles.get(run).unwrap_or_else(|| rich.paragraph_style());
            if style.hidden() {
                continue;
            }
            let text = String::from_utf16_lossy(&utf16[start..end]);
            let mut marks = Vec::new();
            for (present, kind) in [
                (style.bold(), "bold"),
                (style.italic(), "italic"),
                (style.underline(), "underline"),
                (style.strikethrough(), "strike"),
            ] {
                if present {
                    marks.push(json!({ "type": kind }));
                }
            }
            if let Some(link) = links
                .iter()
                .find(|link| link.start() as usize <= start && end <= link.end() as usize)
                && let Some(href) = self.href(link.target(), page)
            {
                marks.push(json!({ "type": "link", "attrs": { "href": href } }));
            }
            let clean = text
                .replace('\0', "")
                .replace("\r\n", "\n")
                .replace('\r', "\n");
            for (index, line) in clean.split('\n').enumerate() {
                if index > 0 {
                    leaves.push(json!({ "type": "hardBreak" }));
                }
                if !line.is_empty() {
                    leaves.push(json!({ "type": "text", "text": line, "marks": marks }));
                }
            }
        }
        leaves
    }

    fn image(&mut self, image: &Image, page: &str, blocks: &mut Vec<Value>) -> Result<()> {
        let original = image.read().zip(image.size());
        let Some((reader, size)) = original.or_else(|| {
            image
                .web_picture()
                .filter(|picture| picture.data_status() == FileDataStatus::Available)
                .map(|picture| (picture.read(), picture.size()))
        }) else {
            self.note(page, "file-unavailable", "OneNote image payload");
            paragraph(
                page,
                blocks,
                vec![json!({"type":"text","text":"Image not included"})],
            );
            return Ok(());
        };
        let mut reader = BufReader::new(reader);
        let head = reader.fill_buf()?;
        let extension = if head.starts_with(b"\x89PNG\r\n\x1a\n") {
            "png"
        } else if head.starts_with(b"\xff\xd8\xff") {
            "jpg"
        } else if head.starts_with(b"GIF8") {
            "gif"
        } else if head.get(8..12) == Some(b"WEBP") {
            "webp"
        } else {
            image.extension().unwrap_or("bin").trim_start_matches('.')
        };
        let name = format!("OneNote image {}.{extension}", self.files.len() + 1);
        self.attachment(page, blocks, &name, size, reader)?;
        if let Some(href) = image.hyperlink_url().and_then(|url| self.href(url, page)) {
            paragraph(
                page,
                blocks,
                vec![
                    json!({"type":"text","text":"Image link","marks":[{"type":"link","attrs":{"href":href}}]}),
                ],
            );
        }
        Ok(())
    }

    fn file(&mut self, file: &EmbeddedFile, page: &str, blocks: &mut Vec<Value>) -> Result<()> {
        if file.data_status() != FileDataStatus::Available {
            self.note(page, "file-unavailable", file.filename());
            paragraph(
                page,
                blocks,
                vec![
                    json!({"type":"text","text":format!("Attachment not included: {}", file.filename())}),
                ],
            );
            return Ok(());
        }
        self.attachment(page, blocks, file.filename(), file.size(), file.read())
    }

    fn attachment(
        &mut self,
        page: &str,
        blocks: &mut Vec<Value>,
        name: &str,
        size: u64,
        mut reader: impl Read,
    ) -> Result<()> {
        check_attachment(self.files.len(), self.file_bytes, size)?;
        let name = name
            .rsplit(['/', '\\'])
            .next()
            .filter(|name| !name.is_empty())
            .unwrap_or("Attachment");
        let name: String = name
            .chars()
            .filter(|ch| !ch.is_control())
            .take(255)
            .collect();
        let mime = mime_guess::from_path(&name).first_or_octet_stream();
        let mime_type = mime.essence_str();
        let subtype = match mime.type_().as_str() {
            "image" => "image",
            "audio" => "audio",
            "video" => "video",
            _ if mime_type == "application/pdf" => "pdf",
            _ => "other",
        };
        let path = format!("files/{}", self.files.len());
        self.output
            .start_file(&path, SimpleFileOptions::default())?;
        ensure!(
            io::copy(&mut reader.by_ref().take(size + 1), self.output)? == size,
            "OneNote attachment is incomplete: {name:?}"
        );
        self.file_bytes += size;
        let id = format!("f{}", self.files.len());
        self.files.push(json!({ "id": id, "parentId": page, "name": name, "size": size, "mimeType": mime_type, "subtype": subtype, "path": path }));
        let index = block_index(blocks);
        blocks.push(json!({ "id": id, "parentId": page, "type": "file", "index": index }));
        Ok(())
    }
}

fn block_index(blocks: &[Value]) -> String {
    format!("{:08}", blocks.len())
}

fn paragraph(page: &str, blocks: &mut Vec<Value>, content: Vec<Value>) {
    let index = block_index(blocks);
    blocks.push(json!({ "id": format!("b{index}"), "parentId": page, "type": "paragraph", "index": index, "content": content }));
}

#[cfg(test)]
mod tests {
    #[test]
    fn attachment_limits_are_independent() {
        assert!(super::check_attachment(0, 0, super::FILE_SIZE).is_ok());
        assert!(
            super::check_attachment(1, super::FILE_SIZE, 1)
                .unwrap_err()
                .to_string()
                .contains("512 MB")
        );
        assert!(
            super::check_attachment(super::FILE_LIMIT, 0, 0)
                .unwrap_err()
                .to_string()
                .contains("5,000")
        );
    }
    use super::*;

    #[test]
    fn internal_links_use_the_page_guid_not_the_title_or_section_guid() {
        let page = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
        let href = format!(
            "onenote:Zulu.one#Duplicate&section-id={{aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa}}&page-id%3D%7B{page}%7D&end"
        );
        let mut temporary = tempfile::tempfile().unwrap();
        let mut output = ZipWriter::new(&mut temporary);
        let mut conversion = Conversion {
            output: &mut output,
            targets: HashMap::from([(Uuid::parse_str(page).unwrap(), 42)]),
            files: Vec::new(),
            file_bytes: 0,
            notes: Vec::new(),
            note_keys: HashSet::new(),
        };
        assert_eq!(
            conversion.href(&href, "n3").as_deref(),
            Some("/onenote/n42")
        );
        assert!(
            conversion
                .href("onenote:Zulu.one#Duplicate", "n3")
                .is_none()
        );
        assert!(conversion.href("file:///local.txt", "n3").is_none());
        assert_eq!(conversion.notes.len(), 2);
        assert_eq!(conversion.notes[0]["code"], "source-link-unresolved");
    }

    #[test]
    fn page_levels_use_the_previous_ancestor_and_reset_between_peers() {
        let mut ancestors = vec![0];
        let parents = [1, 2, 3, 2, 1, 3]
            .into_iter()
            .enumerate()
            .map(|(index, level)| {
                let parent = page_parent(&mut ancestors, level);
                ancestors.push(index + 1);
                parent
            })
            .collect::<Vec<_>>();
        assert_eq!(parents, [0, 1, 2, 1, 0, 5]);
    }

    #[test]
    fn flattening_a_tagged_list_item_records_each_lost_feature() {
        let mut temporary = tempfile::tempfile().unwrap();
        let mut output = ZipWriter::new(&mut temporary);
        let mut conversion = Conversion {
            output: &mut output,
            targets: HashMap::new(),
            files: Vec::new(),
            file_bytes: 0,
            notes: Vec::new(),
            note_keys: HashSet::new(),
        };
        conversion.outline_layout("n3", false, false, false);
        conversion.outline_layout("n3", true, true, true);
        conversion.outline_layout("n3", true, true, true);
        let details = conversion
            .notes
            .iter()
            .map(|note| {
                assert_eq!(note["code"], "source-layout-flattened");
                assert_eq!(note["nodeId"], "n3");
                note["detail"].as_str().unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(
            details,
            [
                "Bullet or number markers",
                "Outline indentation",
                "Note tags or task state"
            ]
        );
    }
}
