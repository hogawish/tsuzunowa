import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  type SiteArchive,
  SITE_STAGE,
  type SiteFolder,
  SiteFolderError,
  updateSiteFolder,
} from '@colanode/core/lib/static-site-folder';
import type { SiteList } from '@colanode/core/lib/static-site-list';

// Built into one file that needs nothing but Node, and handed out by the server
// to whoever keeps an export up to date with an Agent key.

const USAGE = `Usage:
  TSUZUNOWA_KEY=<agent key> node static-site-folder.mjs --server <address>
    --workspace <id> --page <id> [options] <folder>

Exports the page into an empty folder, or brings an earlier export there up to
date. Only what changed is downloaded, and what is gone is deleted.

  --attachments <all|100mb|10mb|none>  Largest attachments to take (all)
  --everything                         Also a table with all rows and columns
  --verify                             Read the attachments in the folder too
`;

/** Names the export that was asked for, until it is in the folder. */
const ASKED = `${SITE_STAGE}export-id`;

const createSha256 = () => {
  const hash = createHash('sha256');
  return {
    update: (chunk: Uint8Array) => void hash.update(chunk),
    hex: () => hash.digest('hex'),
  };
};

const isMissing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === 'ENOENT';

export const openSiteFolder = (directory: string): SiteFolder => {
  const root = path.resolve(directory);
  const at = (name: string) => path.join(root, ...name.split('/'));
  let count = 0;
  return {
    list: async () => {
      const files = new Map<string, number>();
      const walk = async (prefix: string) => {
        const entries = await readdir(at(prefix || '.'), {
          withFileTypes: true,
        }).catch((error: unknown) => {
          if (isMissing(error)) return [];
          throw error;
        });
        for (const entry of entries) {
          const name = prefix + entry.name;
          if (entry.isDirectory()) await walk(`${name}/`);
          else files.set(name, (await stat(at(name))).size);
        }
      };
      await walk('');
      return files;
    },
    read: async (name) => {
      // Opened here, so that a missing file is an error of this call.
      const file = await open(at(name));
      return Readable.toWeb(
        createReadStream('', { fd: file })
      ) as ReadableStream<Uint8Array>;
    },
    write: async (name, chunks) => {
      const part = at(`tsuzunowa-update/part-${process.pid}-${count++}`);
      await mkdir(path.dirname(part), { recursive: true });
      await mkdir(path.dirname(at(name)), { recursive: true });
      const file = await open(part, 'wx');
      try {
        for await (const chunk of chunks) await file.write(chunk);
        await file.datasync();
        await file.close();
        await rename(part, at(name));
      } catch (error) {
        await file.close().catch(() => {});
        await unlink(part).catch(() => {});
        throw error;
      }
    },
    remove: async (name) => {
      try {
        await unlink(at(name));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      // Folders that are empty now go as well.
      for (
        let parent = path.dirname(at(name));
        parent.startsWith(root + path.sep);
        parent = path.dirname(parent)
      )
        try {
          await rmdir(parent);
        } catch {
          break;
        }
    },
  };
};

type Answer = {
  id: string;
  state: string;
  message?: string;
  error?: string;
  missing?: unknown;
  contents?: unknown;
  update?: { applied: boolean; reason?: SiteArchive['reason'] };
  file?: { size: number };
};

export const updateWithKey = async ({
  server,
  key,
  workspace,
  page,
  folder,
  attachments = 'all',
  everything = false,
  verify = false,
  fetch: send = fetch,
  onProgress,
}: {
  server: string;
  key: string;
  workspace: string;
  page: string;
  folder: SiteFolder;
  attachments?: string;
  everything?: boolean;
  verify?: boolean;
  fetch?: typeof fetch;
  onProgress?: (text: string) => void;
}) => {
  const base = `${server.replace(/\/+$/, '')}/agent/v1/workspaces/${encodeURIComponent(workspace)}`;
  const headers = { Authorization: `Bearer ${key}` };
  const call = async (url: string, init: RequestInit = {}) => {
    const response = await send(base + url, {
      ...init,
      headers: { ...headers, ...init.headers },
    });
    if (response.ok) return response;
    const text = await response.text();
    let message = `The server answered ${response.status}.`;
    try {
      message = (JSON.parse(text) as Answer).message ?? message;
    } catch {
      // Not from the app, perhaps from a proxy in front of it.
    }
    throw new SiteFolderError(message);
  };

  const forget = (id: string) =>
    call(`/static-sites/${id}`, { method: 'DELETE' }).catch(() => {});
  // One that was killed left its export on the server, which keeps only a few.
  if ((await folder.list()).has(ASKED)) {
    const id = await new Response(await folder.read(ASKED)).text();
    if (/^[0-9a-z]+$/.test(id)) await forget(id);
  }

  let answer: Answer | null = null;
  try {
    const result = await updateSiteFolder({
      folder,
      verify,
      createHash: createSha256,
      onProgress: (received, total) =>
        onProgress?.(`Received ${received} of ${total} bytes`),
      request: async (previous: SiteList | null) => {
        const asked = await call(
          `/nodes/${encodeURIComponent(page)}/static-site`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              attachments,
              everything,
              wait: 30,
              ...(previous && { previous }),
            }),
          }
        );
        answer = (await asked.json()) as Answer;
        const { id } = answer;
        await folder.write(
          ASKED,
          (async function* () {
            yield new TextEncoder().encode(id);
          })()
        );
        const own = `/static-sites/${id}`;
        while (answer.state !== 'done') {
          if (answer.state === 'failed')
            throw new SiteFolderError(answer.error ?? 'The export failed.');
          onProgress?.(`The server is ${answer.state}`);
          answer = (await (await call(`${own}?wait=30`)).json()) as Answer;
        }
        return {
          size: answer.file!.size,
          reason: answer.update?.reason,
          open: async (start, end) =>
            (
              await call(`${own}/file`, {
                headers: { Range: `bytes=${start}-${end}` },
              })
            ).body as ReadableStream<Uint8Array>,
        };
      },
    });
    const { contents, missing } = answer! as Answer;
    return { ...result, contents, missing };
  } finally {
    // It is in the folder now, or not wanted. The server need not keep it.
    const id = (answer as Answer | null)?.id;
    if (id) {
      await forget(id);
      await folder.remove(ASKED).catch(() => {});
    }
  }
};

const main = async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      workspace: { type: 'string' },
      page: { type: 'string' },
      attachments: { type: 'string' },
      everything: { type: 'boolean' },
      verify: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  const { server, workspace, page } = values;
  const key = process.env.TSUZUNOWA_KEY;
  const [directory] = positionals;
  if (values.help) return void process.stdout.write(USAGE);
  if (!server || !workspace || !page || !key || !directory) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  await mkdir(directory, { recursive: true });
  const result = await updateWithKey({
    server,
    workspace,
    page,
    key,
    folder: openSiteFolder(directory),
    attachments: values.attachments,
    everything: values.everything,
    verify: values.verify,
    onProgress: (text) => process.stderr.write(`${text}\n`),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  });
