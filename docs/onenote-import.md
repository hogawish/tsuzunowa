# Import a OneNote notebook into Tsuzunowa

In the Windows desktop app, open a space or page menu and choose **Import from OneNote**. Pick the exported ZIP or folder. Check the list of skipped sections before choosing Import. Conversion is local. Importing into a connected workspace sends the imported content to its server.

Choose an unencrypted notebook with its original index and section files. Limits are 576 MB per ZIP, 5,000 items in total and 512 MB of attachments. No readable sections means no import. A partial import can omit damaged or encrypted sections.

Tsuzunowa is not affiliated with or endorsed by Microsoft.

## Export and command-line conversion

Use the local converter to make a Tsuzunowa transfer ZIP. It reads your files on the computer that runs it. It does not sign into Microsoft or upload anything.

1. For a personal notebook, download the notebook export ZIP from OneNote or download the parent folder containing the notebook from personal OneDrive. For a work or school notebook, open it in OneNote for Windows and choose **File → Save a Copy → This PC**. Keep the entire resulting notebook folder together, including its `.onetoc2` index and its `.one` sections.
2. In a Tsuzunowa checkout with current stable Rust and Cargo installed, run one of the following commands. Use a new output ZIP path.

   ```sh
   cargo run --release --locked --manifest-path scripts/onenote-import/Cargo.toml -- "personal-export.zip" "personal-tsuzunowa.zip"
   cargo run --release --locked --manifest-path scripts/onenote-import/Cargo.toml -- "company-notebook-folder" "company-tsuzunowa.zip"
   ```

3. In the destination page's settings or space menu, choose **Import from Tsuzunowa** and select the generated ZIP. Review the preview before creating the pages.

Sections and section groups become pages in the order stored by OneNote. If an index lists its own name or a folder contains multiple indexes, the converter also reads sections and nested folders directly. It keeps the order it can recover, then adds remaining entries in filename order and reports the fallback. Each section is read once. Subpages are placed under their parent pages. Images and attachments are copied with their original bytes. Links to pages in the same import use the OneNote page ID and point to the new Tsuzunowa page after import. If a link targets a paragraph on that page, it opens the page. When a target cannot be identified, the preview records the omission and retains the visible link text.

The converter imports paragraphs and basic text formatting. Table cells are read in row order. The preview lists list markers, note tags (including task state), indentation, and table layout that could not be carried over. It also lists omitted content such as handwriting, equations, unavailable files, and links it could not convert. Use a Tsuzunowa version with OneNote import support to read these warnings.

Imported pages are created under the importing user. OneNote author names and original timestamps are not retained. Select unprotected notebooks. Missing, damaged or encrypted sections are skipped. With a single ordinary index, unlisted sections are skipped too. In direct reading mode, unlisted sections are included if readable. The preview and the converter name each skipped file, and say when sections deleted in OneNote were skipped. A section group stays as a page even when it is empty. If no section can be read, the converter stops and leaves no transfer ZIP. The Windows **Export** command also offers `.onepkg` files. Use **Save a Copy → This PC** to get the folder supported here.

A transfer can hold up to 5,000 nodes, counting the notebook, section groups, sections, and pages, and 512 MiB of attachments. For larger notebooks, copy distinct sets of sections to separate OneNote notebooks and convert each separately. Page links can be remapped when both endpoints are included in the same transfer.

The converter uses [`onenote_parser`](https://crates.io/crates/onenote_parser), licensed under MPL-2.0. Parser code is pulled from Cargo without modification. Run `cargo test --locked --manifest-path scripts/onenote-import/Cargo.toml` to check the converter.

OneNote and OneDrive are trademarks of the Microsoft group of companies. Tsuzunowa is an independent project.
