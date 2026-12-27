import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const read = (name: string) =>
  fs.readFileSync(path.join(directory, name), 'utf8');

/** What every exported page loads. Neither depends on what is exported. */
export const staticSiteStyle = read('static-site-page.css');
export const staticSiteScript = read('static-site-page.js');
export const staticSiteSidebar = read('static-site-sidebar.js');
