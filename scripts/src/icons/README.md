# Colanode icon generator script

This directory contains a script that automatically downloads, processes, and stores various icon sets for **Colanode**. These icons are used across the Colanode platform where users assign them as icons for their entries: channels, pages, databases, records, folders, etc.

The icons come from [Remix Icon](https://github.com/Remix-Design/RemixIcon). Icons that show a brand, a product or a certified standard are left out: the "Logos" category, and the icons in `UNBUNDLED_ICONS`. Pages that still refer to a removed icon show the default icon of their type (`packages/ui/src/lib/removed-icons.ts`).

## How It Works

1. **Download the Required Repository**

   - **Remix Icon** (from GitHub tag `v4.6.0`): Provides an extensive set of general-purpose icons, each organized into categories (e.g., "System," "User Interface," etc.).

2. **Extract & Organize Files**  
   The script:

   - Unzips the downloaded archive into a temporary working directory (`src/icons/temp`).
   - Reads a `tags.json` file (inside the unzipped folder) to identify additional icon tags and categories.

3. **Process & Generate**

   The script creates two database files and an SVG sprite:

   **Full Database (`icons.db`)**:

   - Initializes or updates an `icons.db` SQLite database in `../assets/icons/`.
   - Creates (or reuses) the following tables:
     - **categories** (stores category info like name, display order, etc.)
     - **icons** (stores each icon's core data, such as code, name, tags, etc.)
     - **icon_svgs** (stores each icon's SVG image as a BLOB)
     - **icon_search** (FTS table for search queries across icon names, tags, etc.)
   - Stores each icon's SVG data as a BLOB in the `icon_svgs` table.

   **Minimal Database (`icons.min.db`)**:

   - Creates a lightweight version of the database without storing SVG data as BLOBs.
   - Contains the same tables as the full database, except:
     - No `icon_svgs` table (SVG data is available via the sprite instead)
   - Used in web app for icon listing and search, because of some browser limitations on using the full database.

   **SVG Sprite (`icons.svg`)**:

   - Generates a comprehensive SVG sprite containing all icons as symbols.
   - Each icon is accessible via its unique icon ID as a symbol reference.
   - Used in web app for icon rendering, because of some browser limitations on using the full database.

   **Additional Processing**:

   - Organizes icons into the categories of Remix Icon (e.g., "System").
   - Merges any existing data so as not to overwrite or lose previously assigned IDs. This ensures icons already in use retain consistent IDs in the Colanode app.
   - Maintains a full-text search (`icon_search`) table for easy querying by name or tags.

4. **Clean Up**
   - Removes temporary files and directories once all icons have been inserted into the database.
   - Leaves you with updated `icons.db`, `icons.min.db`, and `icons.svg` files containing all icon data and assets.

## Usage

1. **Install Dependencies** (from the root of the monorepo):

   ```bash
   npm install
   ```

2. **Generate Icons** (from the `scripts` directory):

   ```bash
   npm run generate:icons
   ```

Once the script completes, you'll have:

- A full `icons.db` file with all icon metadata and SVG data as BLOBs
- A minimal `icons.min.db` file with metadata only (no SVG BLOBs)
- An `icons.svg` sprite file containing all icon graphics as symbols

## Notes on Licensing

While **Colanode** is open source under its own [license terms](../../../LICENSE) in the root of the monorepo, the icons downloaded from **Remix Icon** are subject to its license. Remix Icon changed its license after 4.6.0, so read it before you change the version:

- [Remix Icon](https://github.com/Remix-Design/RemixIcon)
