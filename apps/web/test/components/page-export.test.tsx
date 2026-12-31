import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { strFromU8, unzipSync } from 'fflate';
import { expect, it, vi } from 'vitest';

import {
  PageExport,
  PageExportProvider,
  PageExportSettings,
} from '@colanode/ui/components/pages/page-export';
import { SharedFileBlock } from '@colanode/ui/components/pages/shared-file';
import { DownloadRefusedError } from '@colanode/ui/lib/download-refused';
import * as notionExports from '@colanode/ui/lib/notion-page-export';
import * as exports from '@colanode/ui/lib/page-export';

it('keeps shared record card content while omitting action buttons from HTML export', async () => {
  const source = document.createElement('div');
  source.innerHTML =
    '<button data-export-preserve-content><span>Green card</span><span>Ready</span></button><button>Delete record</button>';
  document.body.appendChild(source);
  try {
    const html = await exports.buildPageExport(source, 'Gallery');
    expect(html).toContain('Green card');
    expect(html).toContain('Ready');
    expect(html).not.toContain('Delete record');
    expect(html).not.toContain('data-export-preserve-content');
  } finally {
    source.remove();
  }
});

vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'reader', workspaceId: 'workspace' }),
}));
// Asks the server for earlier exports as soon as the dialog opens. It has its
// own test in static-site-export.test.tsx.
vi.mock('@colanode/ui/components/pages/kept-static-sites', () => ({
  KeptStaticSites: () => null,
}));
vi.mock('react-intersection-observer', () => ({
  useInView: () => ({ ref: () => {}, inView: false }),
}));
vi.mock('@colanode/ui/components/files/file-save-button', () => ({
  FileSaveButton: () => null,
}));

const renderExport = (children: Parameters<typeof render>[0]) =>
  render(
    <PageExportProvider>
      <PageExportSettings />
      {children}
    </PageExportProvider>
  );
const openExport = async () => {
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Page settings' }), {
    button: 0,
    ctrlKey: false,
    pointerType: 'mouse',
  });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Export page' }));
};

it('exports a readable page without editing rights and previews only its body for PDF printing', async () => {
  const download = vi
    .spyOn(exports, 'downloadPageHtml')
    .mockImplementation(() => {});
  renderExport(
    <>
      <aside>Unrelated sidebar</aside>
      <PageExport title="共有仕様">
        <p>Read-only body</p>
      </PageExport>
    </>
  );
  expect(screen.queryByRole('button', { name: 'Export page' })).toBeNull();
  await openExport();
  fireEvent.click(screen.getByRole('button', { name: 'Download HTML' }));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(download.mock.calls[0]![0]).toContain('Read-only body');
  expect(download.mock.calls[0]![0]).not.toContain('Unrelated sidebar');
  fireEvent.click(screen.getByRole('button', { name: 'PDF preview' }));
  const frame = (await screen.findByTitle(
    'Page export preview'
  )) as HTMLIFrameElement;
  expect(frame.getAttribute('sandbox')).toBe('allow-same-origin allow-modals');
  expect(frame.srcdoc).toContain('共有仕様');
  const print = vi
    .spyOn(frame.contentWindow!, 'print')
    .mockImplementation(() => {});
  vi.spyOn(frame.contentWindow!, 'focus').mockImplementation(() => {});
  fireEvent.load(frame);
  fireEvent.click(screen.getByRole('button', { name: 'Print / Save as PDF' }));
  expect(print).toHaveBeenCalledOnce();
});

it('exports synced server descendants through the gear, independently of mounted or filtered content', async () => {
  const download = vi
    .spyOn(notionExports, 'downloadNotionZip')
    .mockImplementation(() => {});
  const executeMutation = vi.fn(async (query) => ({
    success: true,
    output: {
      action: 'read-export',
      snapshot: {
        id: query.pageId,
        name: query.pageId,
        kind: 'page',
        files: [],
        nextOffset: null,
        children:
          query.pageId === 'root'
            ? [{ id: 'child', name: 'child', kind: 'page' }]
            : [],
        content: {
          type: 'rich_text',
          blocks: {
            text: {
              id: 'text',
              parentId: query.pageId,
              type: 'paragraph',
              index: 'a0',
              content: [{ type: 'text', text: 'Synced body' }],
            },
          },
        },
      },
    },
  }));
  Object.assign(window, { colanode: { executeMutation } });
  renderExport(
    <PageExport title="Root" nodeId="root">
      <p>Unrelated local screen</p>
    </PageExport>
  );
  await openExport();
  fireEvent.click(screen.getByRole('button', { name: 'Notion ZIP' }));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(executeMutation).toHaveBeenNthCalledWith(1, {
    type: 'page.share',
    action: 'read-export',
    pageId: 'root',
    offset: 0,
    reportLimit: true,
    userId: 'reader',
  });
  expect(executeMutation).toHaveBeenNthCalledWith(2, {
    type: 'page.share',
    action: 'read-export',
    pageId: 'child',
    offset: 0,
    reportLimit: true,
    userId: 'reader',
  });
});

it('waits out the request limit for pages and attachments of a Notion ZIP', async () => {
  const download = vi
    .spyOn(notionExports, 'downloadNotionZip')
    .mockImplementation(() => {});
  const executeMutation = vi
    .fn()
    .mockResolvedValueOnce({
      success: false,
      error: { code: 'too_many_requests', message: 'Limited' },
    })
    .mockResolvedValue({
      success: true,
      output: {
        action: 'read-export',
        snapshot: {
          id: 'root',
          name: 'root',
          kind: 'page',
          files: [{ id: 'photo', name: 'photo.png', mimeType: 'image/png' }],
          nextOffset: null,
          children: [],
          content: {
            type: 'rich_text',
            blocks: {
              photo: {
                id: 'photo',
                parentId: 'root',
                type: 'file',
                index: 'a0',
              },
            },
          },
        },
      },
    });
  const executeQuery = vi
    .fn()
    .mockResolvedValue({ url: 'http://localhost/photo', headers: {} });
  Object.assign(window, { colanode: { executeMutation, executeQuery } });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValue({
      ok: true,
      status: 200,
      blob: async () => new Blob(['original'], { type: 'image/png' }),
    });
  vi.stubGlobal('fetch', fetch);
  renderExport(
    <PageExport title="Root" nodeId="root">
      <p>Body</p>
    </PageExport>
  );
  await openExport();
  vi.useFakeTimers();
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Notion ZIP' }));
    await act(() => vi.advanceTimersByTimeAsync(9_000));
    expect(screen.getByRole('status')).toHaveTextContent(
      '0 pages read. Waiting until the server takes more requests…'
    );
    expect(executeMutation).toHaveBeenCalledOnce();

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(executeMutation).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent(
      '1 pages read. Waiting until the server takes more requests…'
    );

    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(screen.queryByRole('alert')).toBeNull();
  expect(
    Object.values(unzipSync(download.mock.calls[0]![0])).some(
      (bytes) => strFromU8(bytes) === 'original'
    )
  ).toBe(true);
});

it('shows permission failures without downloading a partially collected hierarchy', async () => {
  const download = vi
    .spyOn(notionExports, 'downloadNotionZip')
    .mockImplementation(() => {});
  Object.assign(window, {
    colanode: {
      executeMutation: vi.fn().mockResolvedValue({
        success: false,
        error: { message: 'Access changed' },
      }),
    },
  });
  renderExport(
    <PageExport title="Root" nodeId="root">
      <p>Body</p>
    </PageExport>
  );
  await openExport();
  fireEvent.click(screen.getByRole('button', { name: 'Notion ZIP' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Access changed');
  expect(download).not.toHaveBeenCalled();
});

it('uses one ZIP action and can switch to this page only without reading descendants', async () => {
  const download = vi
    .spyOn(notionExports, 'downloadNotionZip')
    .mockImplementation(() => {});
  const executeMutation = vi.fn();
  Object.assign(window, { colanode: { executeMutation } });
  renderExport(
    <PageExport title="One page" nodeId="root">
      <p>Local body</p>
    </PageExport>
  );
  await openExport();
  expect(screen.getAllByRole('button', { name: 'Notion ZIP' })).toHaveLength(1);
  const checkbox = screen.getByRole('checkbox', {
    name: 'Include subpages & databases in Notion ZIP',
  });
  expect(checkbox).toBeChecked();
  fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole('button', { name: 'Notion ZIP' }));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(executeMutation).not.toHaveBeenCalled();
});

it('sends a connection token only on an explicit transfer click and clears it after the result', async () => {
  const executeMutation = vi.fn().mockResolvedValue({
    success: true,
    output: {
      action: 'transfer-notion',
      result: {
        url: 'https://www.notion.so/copied',
        complete: true,
        pages: 2,
        warnings: [],
      },
    },
  });
  Object.assign(window, { colanode: { executeMutation } });
  renderExport(
    <PageExport title="Source" nodeId="root">
      <p>Body</p>
    </PageExport>
  );
  await openExport();
  const input = screen.getByLabelText('Notion connection token');
  fireEvent.change(input, { target: { value: 'synthetic-notion-key' } });
  fireEvent.change(screen.getByLabelText('Destination Notion page'), {
    target: { value: 'https://www.notion.so/target' },
  });
  expect(executeMutation).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole('button', { name: 'Create a new copy in Notion' })
  );
  await screen.findByRole('link', { name: 'Open copied page in Notion' });
  expect(input).toHaveValue('');
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'page.share',
    action: 'transfer-notion',
    pageId: 'root',
    userId: 'reader',
    token: 'synthetic-notion-key',
    parent: 'https://www.notion.so/target',
  });
});

it('includes an unpreviewed image using the current reader’s authorized original download', async () => {
  const download = vi
    .spyOn(exports, 'downloadPageHtml')
    .mockImplementation(() => {});
  const executeQuery = vi.fn().mockResolvedValue({
    url: 'http://localhost/image-original',
    headers: { Authorization: 'Bearer synthetic-test-token' },
  });
  Object.assign(window, { colanode: { executeQuery } });
  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    blob: async () => new Blob(['full image bytes'], { type: 'image/png' }),
  });
  vi.stubGlobal('fetch', fetch);
  renderExport(
    <PageExport title="Images">
      <SharedFileBlock
        file={{ id: 'image1', name: 'Original.png', subtype: 'image' }}
      />
    </PageExport>
  );
  expect(screen.queryByRole('img')).toBeNull();
  expect(executeQuery).not.toHaveBeenCalled();
  await openExport();
  fireEvent.click(screen.getByRole('button', { name: 'Download HTML' }));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(executeQuery).toHaveBeenCalledExactlyOnceWith({
    type: 'file.download.request.get',
    purpose: 'export',
    id: 'image1',
    userId: 'reader',
  });
  expect(fetch).toHaveBeenCalledWith(
    'http://localhost/image-original',
    expect.objectContaining({
      headers: { Authorization: 'Bearer synthetic-test-token' },
      cache: 'no-store',
    })
  );
  expect(download.mock.calls[0]![0]).toContain('data:image/png;base64,');
  expect(download.mock.calls[0]![0]).not.toContain('synthetic-test-token');
});

it('exports an unpreviewed picture whose response names no type', async () => {
  const download = vi
    .spyOn(exports, 'downloadPageHtml')
    .mockImplementation(() => {});
  Object.assign(window, {
    colanode: {
      executeQuery: vi
        .fn()
        .mockResolvedValue({ url: 'http://localhost/drawing', headers: {} }),
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      blob: async () =>
        new Blob(['<svg/>'], { type: 'application/octet-stream' }),
    })
  );
  renderExport(
    <PageExport title="Images">
      <SharedFileBlock
        file={{
          id: 'image1',
          name: 'Drawing.svg',
          subtype: 'image',
          mimeType: 'image/svg+xml',
        }}
      />
    </PageExport>
  );
  await openExport();
  fireEvent.click(screen.getByRole('button', { name: 'Download HTML' }));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(download.mock.calls[0]![0]).toContain(
    `data:image/svg+xml;base64,${btoa('<svg/>')}`
  );
});

it.each([
  ['image/vnd.adobe.photoshop', 0, false],
  ['image/tiff', 0, false],
  // Drawn all the same, by a browser that can or because the type is wrong.
  ['image/tiff', 300, true],
  ['image/png', 0, true],
])(
  'exports %s drawn %i wide as a picture: %s',
  async (mimeType, naturalWidth, isPicture) => {
    const fetch = vi.fn(async () => ({
      ok: true,
      // Some storages do not say what type a file has.
      blob: async () =>
        new Blob([isPicture ? 'BM' : '8BPS'], {
          type: isPicture ? 'image/png' : '',
        }),
    }));
    vi.stubGlobal('fetch', fetch);
    const source = document.createElement('div');
    source.innerHTML = '<p>Body text</p>';
    const block = document.createElement('div');
    block.dataset.exportImageId = 'file';
    block.dataset.exportImageName = 'layers.psd';
    block.dataset.exportAttachmentMime = mimeType;
    const image = document.createElement('img');
    image.src = 'blob:http://localhost/file';
    Object.defineProperty(image, 'naturalWidth', { value: naturalWidth });
    block.appendChild(image);
    source.appendChild(block);
    document.body.appendChild(source);
    try {
      const html = await exports.buildPageExport(source, 'Page', {
        resolveImage: vi.fn().mockRejectedValue(new Error('Not a picture')),
      });
      expect(html).toContain('Body text');
      expect(html).toContain('layers.psd');
      expect(html.includes('<img ')).toBe(isPicture);
      expect(fetch).toHaveBeenCalledTimes(isPicture ? 1 : 0);
    } finally {
      source.remove();
    }
  }
);

it('opens the record export without opening or exporting the database behind it', async () => {
  const download = vi
    .spyOn(exports, 'downloadPageHtml')
    .mockImplementation(() => {});
  render(
    <PageExportProvider>
      <PageExportSettings />
      <PageExport title="Database">
        <p>Database contents</p>
      </PageExport>
      <PageExportProvider>
        <PageExportSettings />
        <PageExport title="Record">
          <p>Record contents</p>
        </PageExport>
      </PageExportProvider>
    </PageExportProvider>
  );
  fireEvent.pointerDown(
    screen.getAllByRole('button', { name: 'Page settings' })[1]!,
    { button: 0, ctrlKey: false, pointerType: 'mouse' }
  );
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Export page' }));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Download HTML' }));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(download.mock.calls[0]![1]).toBe('Record');
  expect(download.mock.calls[0]![0]).toContain('Record contents');
  expect(download.mock.calls[0]![0]).not.toContain('Database contents');
});

it('offers Notion ZIP inside the gear export dialog, including an offscreen authorized body image', async () => {
  const download = vi
    .spyOn(notionExports, 'downloadNotionZip')
    .mockImplementation(() => {});
  const executeQuery = vi.fn().mockResolvedValue({
    url: 'http://localhost/notion-original',
    headers: { Authorization: 'Bearer synthetic-notion-token' },
  });
  Object.assign(window, { colanode: { executeQuery } });
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['original'], { type: 'image/png' }),
    })
  );
  renderExport(
    <PageExport title="ナギ">
      <p>本文</p>
      <SharedFileBlock
        file={{ id: 'photo', name: 'image.png', subtype: 'image' }}
      />
    </PageExport>
  );
  expect(screen.queryByRole('button', { name: 'Notion ZIP' })).toBeNull();
  await openExport();
  fireEvent.click(screen.getByRole('button', { name: 'Notion ZIP' }));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(download.mock.calls[0]![1]).toBe('ナギ');
  const archive = unzipSync(download.mock.calls[0]![0]);
  expect(
    Object.values(archive).some((bytes) => strFromU8(bytes) === 'original')
  ).toBe(true);
  expect(strFromU8(archive['notion-export/ナギ.html']!)).not.toContain(
    'synthetic-notion-token'
  );
  expect(executeQuery).toHaveBeenCalledExactlyOnceWith({
    type: 'file.download.request.get',
    purpose: 'export',
    id: 'photo',
    userId: 'reader',
  });
});

const imageBlock = (id: string, name: string, refused?: string) => {
  const block = document.createElement('div');
  block.dataset.exportImageId = id;
  block.dataset.exportImageName = name;
  if (refused) block.dataset.exportRefused = refused;
  const image = document.createElement('img');
  image.src = `http://localhost/${id}`;
  block.appendChild(image);
  return block;
};

it('exports the text without the images that may not be downloaded, and names them', async () => {
  const fetch = vi.fn(async () => ({
    ok: true,
    blob: async () => new Blob(['bytes'], { type: 'image/png' }),
  }));
  vi.stubGlobal('fetch', fetch);
  const source = document.createElement('div');
  source.innerHTML = '<p>Body text</p>';
  const cover = document.createElement('img');
  cover.src = 'http://localhost/cover';
  cover.dataset.exportFileId = 'cover';
  cover.dataset.exportImageName = 'cover.png';
  source.append(
    imageBlock('mine', 'mine.png'),
    imageBlock('theirs', 'theirs.png'),
    imageBlock('shared', 'shared.png', 'true'),
    imageBlock('open', 'open.png', 'false'),
    cover
  );
  document.body.appendChild(source);
  const canDownload = vi.fn(async (id: string) => id === 'mine');
  try {
    const html = await exports.buildPageExport(source, 'Page', {
      resolveImage: vi.fn(),
      canDownload,
    });
    expect(html).toContain('Body text');
    for (const name of ['theirs.png', 'shared.png', 'cover.png'])
      expect(html).toContain(`[Not included: ${name}]`);
    expect(html.match(/<img /g)).toHaveLength(2);
    // The answer for a file on a shared page came with the page.
    expect(canDownload.mock.calls.map(([id]) => id)).toEqual([
      'mine',
      'theirs',
      'cover',
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    source.remove();
  }
});

it('reads an image from the server when nobody can say whether it may be downloaded', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob(['on the screen'], { type: 'image/png' }),
    }))
  );
  const source = document.createElement('div');
  source.append(
    imageBlock('refused', 'refused.png'),
    imageBlock('offline', 'offline.png')
  );
  document.body.appendChild(source);
  try {
    const html = await exports.buildPageExport(source, 'Page', {
      canDownload: async () => null,
      resolveImage: async (id) => {
        throw id === 'refused' ? new DownloadRefusedError() : new Error('x');
      },
    });
    expect(html).toContain('[Not included: refused.png]');
    expect(html).not.toContain('[Not included: offline.png]');
    expect(html).toContain(btoa('on the screen'));
  } finally {
    source.remove();
  }
});

it.each([
  ['Download HTML', 'downloadPageHtml'],
  ['Notion ZIP', 'downloadNotionZip'],
] as const)(
  '%s names in the file what the server did not hand out',
  async (button, writer) => {
    const html = vi
      .spyOn(exports, 'downloadPageHtml')
      .mockImplementation(() => {});
    const zip = vi
      .spyOn(notionExports, 'downloadNotionZip')
      .mockImplementation(() => {});
    Object.assign(window, {
      colanode: {
        executeQuery: vi.fn().mockResolvedValue({
          url: 'http://localhost/original',
          headers: {},
        }),
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ code: 'file_download_not_allowed' }, { status: 403 })
      )
    );
    renderExport(
      <PageExport title="Limited">
        <p>Body text</p>
        <SharedFileBlock
          file={{ id: 'photo', name: 'photo.png', subtype: 'image' }}
        />
      </PageExport>
    );
    await openExport();
    fireEvent.click(screen.getByRole('button', { name: button }));
    const written = writer === 'downloadPageHtml' ? html : zip;
    await waitFor(() => expect(written).toHaveBeenCalledOnce());
    expect(screen.queryByText('photo.png', { selector: 'li' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    if (writer === 'downloadPageHtml') {
      expect(html.mock.calls[0]![0]).toContain('[Not included: photo.png]');
      return;
    }
    const archive = unzipSync(zip.mock.calls[0]![0]);
    expect(Object.keys(archive)).toEqual(['notion-export/Limited.html']);
    const page = strFromU8(archive['notion-export/Limited.html']!);
    expect(page).toContain('Body text');
    expect(page).toContain('[Not included: photo.png]');
  }
);
