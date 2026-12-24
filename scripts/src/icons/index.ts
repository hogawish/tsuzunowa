import fs from 'fs';
import path from 'path';

import AdmZip from 'adm-zip';
import SQLite from 'better-sqlite3';
import ky from 'ky';
import SvgSprite from 'svg-sprite';
import { optimize } from 'svgo';

import { generateId, IdType } from '@colanode/core';

// Icons that show a brand, a product or a certified standard are not bundled.
// Check for new ones when REMIX_ICON_TAG changes, and list the id of an icon that
// was bundled before in packages/ui/src/lib/removed-icons.ts.
const UNBUNDLED_CATEGORIES = ['Logos'];
const UNBUNDLED_ICONS = [
  'airplay',
  'bit-coin',
  'bluetooth',
  'bluetooth-connect',
  'bnb',
  'btc',
  'cast',
  'china-railway',
  'creative-commons',
  'creative-commons-by',
  'creative-commons-nc',
  'creative-commons-nd',
  'creative-commons-sa',
  'creative-commons-zero',
  'css3',
  'dv',
  'dvd',
  'dvd-ai',
  'eth',
  'file-excel',
  'file-excel-2',
  'file-hwp',
  'file-pdf',
  'file-pdf-2',
  'file-ppt',
  'file-ppt-2',
  'file-word',
  'file-word-2',
  'game',
  'ghost',
  'ghost-2',
  'ghost-smile',
  'html5',
  'javascript',
  'keynote',
  'mac',
  'macbook',
  'markdown',
  'mickey',
  'pantone',
  'php',
  'polaroid',
  'polaroid-2',
  'rss',
  'usb',
  'xrp',
  'xtz',
];

type Icon = {
  id: string;
  code: string;
  name: string;
  tags: string[];
};

type IconRow = {
  id: string;
  code: string;
  name: string;
  tags: string;
};

type IconCategory = {
  id: string;
  name: string;
  count: number;
  display_order: number;
};

const GITHUB_DOMAIN = 'https://github.com';

const WORK_DIR_PATH = path.resolve('src', 'icons', 'temp');

const ASSETS_DIR_PATH = path.resolve('..', 'assets');
const ICONS_DIR_PATH = path.resolve(ASSETS_DIR_PATH, 'icons');

const DATABASE_PATH = path.resolve(ICONS_DIR_PATH, 'icons.db');
const MIN_DATABASE_PATH = path.resolve(ICONS_DIR_PATH, 'icons.min.db');
const SPRITE_PATH = path.resolve(ICONS_DIR_PATH, 'icons.svg');

const REMIX_ICON_REPO = 'Remix-Design/RemixIcon';
const REMIX_ICON_TAG = '4.6.0';
const REMIX_ICON_DIR_PATH = path.join(
  WORK_DIR_PATH,
  `RemixIcon-${REMIX_ICON_TAG}`
);
const REMIX_ICON_TAGS_FILE_PATH = path.join(REMIX_ICON_DIR_PATH, 'tags.json');
const REMIX_ICON_ICONS_DIR_PATH = path.join(REMIX_ICON_DIR_PATH, 'icons');

const CREATE_CATEGORIES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    count INTEGER NOT NULL,
    display_order INTEGER NOT NULL
  );
`;

const CREATE_ICONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS icons (
    id TEXT PRIMARY KEY,
    category_id TEXT,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    tags TEXT,
    FOREIGN KEY(category_id) REFERENCES categories(id)
  );
`;

const CREATE_ICON_SVGS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS icon_svgs (
    id TEXT PRIMARY KEY,
    svg BLOB NOT NULL
  );
`;

const CREATE_ICON_SEARCH_TABLE_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS icon_search
  USING fts5(
    id UNINDEXED,
    text
  );
`;

const CREATE_ICON_CATEGORY_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_icons_category_id ON icons(category_id);
`;

const UPSERT_CATEGORY_SQL = `
  INSERT INTO categories (id, name, count, display_order)
  VALUES (@id, @name, @count, @display_order)
  ON CONFLICT(id) DO UPDATE SET
    name=excluded.name,
    count=excluded.count,
    display_order=excluded.display_order
`;

const UPSERT_ICON_SQL = `
  INSERT INTO icons (id, category_id, code, name, tags)
  VALUES (@id, @category_id, @code, @name, @tags)
  ON CONFLICT(id) DO UPDATE SET
    category_id=excluded.category_id,
    code=excluded.code,
    name=excluded.name,
    tags=excluded.tags
`;

const DELETE_SEARCH_SQL = `
  DELETE FROM icon_search WHERE id = @id
`;

const INSERT_SEARCH_SQL = `
  INSERT INTO icon_search (id, text)
  VALUES (@id, @text)
`;

const UPSERT_SVG_SQL = `
  INSERT OR REPLACE INTO icon_svgs (id, svg)
  VALUES (@id, @svg)
`;

const downloadZipAndExtract = async (url: string, dir: string) => {
  const response = await ky.get(url);
  const buffer = await response.arrayBuffer();
  const zip = new AdmZip(Buffer.from(buffer));
  zip.extractAllTo(dir, true);
};

const processSvgContent = (svgContent: string): string => {
  try {
    const { data } = optimize(svgContent, {
      multipass: true,
      plugins: [
        {
          name: 'addAttributesToSVGElement',
          params: {
            attributes: [
              {
                fill: 'currentColor',
              },
            ],
          },
        },
        {
          name: 'removeTitle',
        },
      ],
    });

    return data;
  } catch (error) {
    console.warn(
      'Failed to process SVG with SVGO, falling back to original:',
      error
    );
    return svgContent;
  }
};

const downloadRemixIconRepo = async () => {
  console.log('Downloading remix icon repo...');
  const url = `${GITHUB_DOMAIN}/${REMIX_ICON_REPO}/archive/refs/tags/v${REMIX_ICON_TAG}.zip`;

  await downloadZipAndExtract(url, WORK_DIR_PATH);
  console.log('Downloaded remix icon repo.');
};

const initDatabase = () => {
  const db = new SQLite(DATABASE_PATH);

  db.exec(CREATE_CATEGORIES_TABLE_SQL);
  db.exec(CREATE_ICONS_TABLE_SQL);
  db.exec(CREATE_ICON_CATEGORY_INDEX_SQL);
  db.exec(CREATE_ICON_SVGS_TABLE_SQL);
  db.exec(CREATE_ICON_SEARCH_TABLE_SQL);

  return db;
};

const initMinDatabase = () => {
  if (fs.existsSync(MIN_DATABASE_PATH)) {
    fs.unlinkSync(MIN_DATABASE_PATH);
  }

  const db = new SQLite(MIN_DATABASE_PATH);

  db.exec(CREATE_CATEGORIES_TABLE_SQL);
  db.exec(CREATE_ICONS_TABLE_SQL);
  db.exec(CREATE_ICON_CATEGORY_INDEX_SQL);
  db.exec(CREATE_ICON_SEARCH_TABLE_SQL);

  return db;
};

const readExistingMetadata = (db: SQLite.Database) => {
  const rows = db.prepare<unknown[], IconRow>('SELECT * FROM icons').all();

  const icons: Record<string, Icon> = {};

  for (const row of rows) {
    icons[row.id] = {
      id: row.id,
      code: row.code,
      name: row.name,
      tags: row.tags ? JSON.parse(row.tags) : [],
    };
  }

  const categoryRows = db
    .prepare<unknown[], IconCategory>('SELECT * FROM categories')
    .all();

  const categories: IconCategory[] = categoryRows.map((c) => ({
    id: c.id,
    name: c.name,
    count: c.count,
    display_order: c.display_order,
  }));

  return { icons, categories };
};

const processIcons = (
  database: SQLite.Database,
  minDatabase: SQLite.Database
) => {
  console.log('Processing icons...');

  const sprite = new SvgSprite({
    mode: {
      symbol: {
        dest: SPRITE_PATH,
      },
    },
  });

  const upsertCategory = database.prepare(UPSERT_CATEGORY_SQL);
  const upsertCategoryMin = minDatabase.prepare(UPSERT_CATEGORY_SQL);

  const upsertIcon = database.prepare(UPSERT_ICON_SQL);
  const upsertIconMin = minDatabase.prepare(UPSERT_ICON_SQL);

  const deleteSearch = database.prepare(DELETE_SEARCH_SQL);
  const deleteSearchMin = minDatabase.prepare(DELETE_SEARCH_SQL);

  const insertSearch = database.prepare(INSERT_SEARCH_SQL);
  const insertSearchMin = minDatabase.prepare(INSERT_SEARCH_SQL);

  const upsertSvg = database.prepare(UPSERT_SVG_SQL);

  const existing = readExistingMetadata(database);

  const remixTags = JSON.parse(
    fs.readFileSync(REMIX_ICON_TAGS_FILE_PATH, 'utf-8')
  ) as Record<string, Record<string, string>>;

  const categories = fs
    .readdirSync(REMIX_ICON_ICONS_DIR_PATH)
    .filter((category) => !UNBUNDLED_CATEGORIES.includes(category));
  let maxDisplayOrder = 0;

  for (const category of categories) {
    const catId = category.toLowerCase().replace(/\s+/g, '-');
    const iconFiles = fs.readdirSync(
      path.join(REMIX_ICON_ICONS_DIR_PATH, category)
    );
    const relevantFiles = iconFiles.filter(
      (f) =>
        !f.endsWith('-fill.svg') &&
        !UNBUNDLED_ICONS.includes(f.replace(/(-line)?\.svg$/, ''))
    );

    console.log(
      `Processing remix icon category: ${category} (${relevantFiles.length} icons)`
    );

    const existingCategory = existing.categories.find((c) => c.id === catId);
    const displayOrder = existingCategory
      ? existingCategory.display_order
      : maxDisplayOrder + 1;

    upsertCategory.run({
      id: catId,
      name: category,
      count: relevantFiles.length,
      display_order: displayOrder,
    });
    upsertCategoryMin.run({
      id: catId,
      name: category,
      count: relevantFiles.length,
      display_order: displayOrder,
    });

    if (displayOrder > maxDisplayOrder) {
      maxDisplayOrder = displayOrder;
    }

    for (const file of relevantFiles) {
      const iconName = file.replace('-line.svg', '').replace('.svg', '');
      const iconCode = `ri-${iconName}`;
      const existingIcon = Object.values(existing.icons).find(
        (i) => i.code === iconCode
      );

      if (!existingIcon) {
        console.log(`New remix icon: ${iconCode} (${iconName})`);
      }

      const setOfTags = new Set<string>(iconName.split('-'));
      if (remixTags[category] && remixTags[category][iconName]) {
        const extra = remixTags[category][iconName].split(',');
        for (const t of extra) {
          if (/^[a-zA-Z]+$/.test(t.trim())) setOfTags.add(t);
        }
      }

      const iconId = existingIcon ? existingIcon.id : generateId(IdType.Icon);
      const newIcon: Icon = {
        id: iconId,
        code: iconCode,
        name: iconName,
        tags: Array.from(setOfTags),
      };

      upsertIcon.run({
        id: newIcon.id,
        category_id: catId,
        code: newIcon.code,
        name: newIcon.name,
        tags: JSON.stringify(newIcon.tags),
      });
      upsertIconMin.run({
        id: newIcon.id,
        category_id: catId,
        code: newIcon.code,
        name: newIcon.name,
        tags: JSON.stringify(newIcon.tags),
      });

      deleteSearch.run({ id: newIcon.id });
      deleteSearchMin.run({ id: newIcon.id });

      insertSearch.run({
        id: newIcon.id,
        text: [newIcon.name, ...newIcon.tags].join(' '),
      });
      insertSearchMin.run({
        id: newIcon.id,
        text: [newIcon.name, ...newIcon.tags].join(' '),
      });

      const svgPath = path.join(REMIX_ICON_ICONS_DIR_PATH, category, file);
      if (fs.existsSync(svgPath)) {
        const svgBuffer = fs.readFileSync(svgPath);
        const svgContent = svgBuffer.toString('utf-8');
        const processedSvg = processSvgContent(svgContent);

        upsertSvg.run({
          id: newIcon.id,
          svg: Buffer.from(processedSvg),
        });

        sprite.add(newIcon.id, null, processedSvg);
      }
    }
  }

  console.log('Generating sprite...');
  sprite.compile((err, result) => {
    if (err) throw err;
    const sprite = result.symbol.sprite.contents.toString();
    fs.writeFileSync(SPRITE_PATH, sprite);
  });

  console.log('Done processing icons.');
};

const generateIcons = async () => {
  if (!fs.existsSync(WORK_DIR_PATH)) {
    fs.mkdirSync(WORK_DIR_PATH);
  }

  await downloadRemixIconRepo();

  const db = initDatabase();
  const minDb = initMinDatabase();

  processIcons(db, minDb);

  console.log('Vacuuming databases...');
  db.exec('VACUUM');
  minDb.exec('VACUUM');

  console.log('Cleaning up...');
  fs.rmSync(WORK_DIR_PATH, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 1000,
  });

  console.log('All done.');
};

generateIcons().catch((err) => {
  console.error(err);
  process.exit(1);
});
