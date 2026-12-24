import fs from 'fs';
import path from 'path';

const ASSETS_DIR = path.resolve('assets');
const IMAGES_DIR = path.resolve(ASSETS_DIR, 'images');

const EMOJIS_DIR = path.resolve(ASSETS_DIR, 'emojis');
const EMOJIS_DB_PATH = path.resolve(EMOJIS_DIR, 'emojis.db');
const EMOJIS_MIN_DB_PATH = path.resolve(EMOJIS_DIR, 'emojis.min.db');
const EMOJI_SVG_PATH = path.resolve(EMOJIS_DIR, 'emojis.svg');

const ICONS_DIR = path.resolve(ASSETS_DIR, 'icons');
const ICONS_DB_PATH = path.resolve(ICONS_DIR, 'icons.db');
const ICONS_MIN_DB_PATH = path.resolve(ICONS_DIR, 'icons.min.db');
const ICONS_SVG_PATH = path.resolve(ICONS_DIR, 'icons.svg');

const DESKTOP_ASSETS_DIR = path.resolve('apps', 'desktop', 'assets');
const WEB_PUBLIC_DIR = path.resolve('apps', 'web', 'public');
const WEB_ASSETS_DIR = path.resolve(WEB_PUBLIC_DIR, 'assets');
const MOBILE_ASSETS_DIR = path.resolve('apps', 'mobile', 'assets');

const copyFile = (source: string, target: string | string[]) => {
  if (!fs.existsSync(source)) {
    return;
  }

  const targets = Array.isArray(target) ? target : [target];

  targets.forEach((target) => {
    const targetDir = path.dirname(target);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    fs.copyFileSync(source, target);
  });
};

const execute = () => {
  copyFile(EMOJIS_DB_PATH, path.resolve(DESKTOP_ASSETS_DIR, 'emojis.db'));
  copyFile(EMOJIS_DB_PATH, path.resolve(MOBILE_ASSETS_DIR, 'emojis.db'));
  copyFile(EMOJIS_MIN_DB_PATH, path.resolve(WEB_ASSETS_DIR, 'emojis.db'));
  copyFile(EMOJI_SVG_PATH, path.resolve(WEB_ASSETS_DIR, 'emojis.svg'));

  copyFile(ICONS_DB_PATH, path.resolve(DESKTOP_ASSETS_DIR, 'icons.db'));
  copyFile(ICONS_DB_PATH, path.resolve(MOBILE_ASSETS_DIR, 'icons.db'));
  copyFile(ICONS_MIN_DB_PATH, path.resolve(WEB_ASSETS_DIR, 'icons.db'));
  copyFile(ICONS_SVG_PATH, path.resolve(WEB_ASSETS_DIR, 'icons.svg'));

  copyFile(
    path.resolve(IMAGES_DIR, 'tsuzunowa-logo.ico'),
    path.resolve(WEB_PUBLIC_DIR, 'favicon.ico')
  );

  copyFile(
    path.resolve(IMAGES_DIR, 'tsuzunowa-logo-192.png'),
    path.resolve(WEB_ASSETS_DIR, 'tsuzunowa-logo-192.png')
  );

  copyFile(
    path.resolve(IMAGES_DIR, 'tsuzunowa-logo-512.png'),
    path.resolve(WEB_ASSETS_DIR, 'tsuzunowa-logo-512.png')
  );

  copyFile(
    path.resolve(IMAGES_DIR, 'tsuzunowa-logo.png'),
    path.resolve(DESKTOP_ASSETS_DIR, 'tsuzunowa-logo.png')
  );

  copyFile(
    path.resolve(IMAGES_DIR, 'tsuzunowa-logo.ico'),
    path.resolve(DESKTOP_ASSETS_DIR, 'tsuzunowa-logo.ico')
  );

  copyFile(
    path.resolve(IMAGES_DIR, 'tsuzunowa-logo.icns'),
    path.resolve(DESKTOP_ASSETS_DIR, 'tsuzunowa-logo.icns')
  );
  copyFile(
    path.resolve(IMAGES_DIR, 'tsuzunowa-maskable-512.png'),
    path.resolve(WEB_ASSETS_DIR, 'tsuzunowa-maskable-512.png')
  );
  copyFile(
    path.resolve(ASSETS_DIR, 'branding', 'tsuzunowa-symbol.svg'),
    path.resolve(WEB_PUBLIC_DIR, 'favicon.svg')
  );

  // Remove only obsolete generated files, not user or application data. A font
  // left in web/public by an earlier install would still ship with the build.
  for (const filename of [
    path.resolve(WEB_ASSETS_DIR, 'colanode-logo-192.jpg'),
    path.resolve(WEB_ASSETS_DIR, 'colanode-logo-512.jpg'),
    ...['png', 'ico', 'icns'].map((extension) =>
      path.resolve(DESKTOP_ASSETS_DIR, 'colanode-logo.' + extension)
    ),
    ...[DESKTOP_ASSETS_DIR, WEB_ASSETS_DIR, MOBILE_ASSETS_DIR].flatMap((dir) =>
      [
        'satoshi-variable.woff2',
        'satoshi-variable-italic.woff2',
        'antonio.ttf',
      ].map((font) => path.resolve(dir, 'fonts', font))
    ),
  ]) {
    fs.rmSync(filename, { force: true });
  }
};

execute();
