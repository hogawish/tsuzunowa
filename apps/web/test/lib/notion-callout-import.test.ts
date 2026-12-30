import { getSchema, type JSONContent } from '@tiptap/core';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { strToU8, zipSync } from 'fflate';
import { expect, it, vi } from 'vitest';

import { buildEditorContent } from '@colanode/client/lib';
import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { BlockquoteNode } from '@colanode/ui/editor/extensions/blockquote';
import { CodeMark } from '@colanode/ui/editor/extensions/code';
import { CodeBlockNode } from '@colanode/ui/editor/extensions/code-block';
import { ColorMark } from '@colanode/ui/editor/extensions/color';
import { LinkMark } from '@colanode/ui/editor/extensions/link';
import {
  importNotionPlan,
  notionZipPreviewReport,
  previewNotionZip,
} from '@colanode/ui/lib/notion-import';

const PAGE = 'Page ' + '1'.repeat(32) + '.html';
const archive = (files: Record<string, string | Uint8Array>) =>
  zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, value]) => [
        path,
        typeof value === 'string' ? strToU8(value) : value,
      ])
    )
  );
const containers = (blocks: JSONContent[]): JSONContent[] =>
  blocks.flatMap((block) => [
    ...(block.type === 'blockquote' && block.attrs?.container === true
      ? [block]
      : []),
    ...containers(block.content ?? []),
  ]);
const read = (
  content: string,
  extra: Record<string, string | Uint8Array> = {}
) => previewNotionZip(archive({ [PAGE]: content, ...extra }));

it('linked inline code retains safe external and native references through the real schema and CRDT reload', async () => {
  const schema = getSchema([
    Document,
    Paragraph,
    Text,
    BlockquoteNode,
    ColorMark,
    CodeMark,
    LinkMark,
  ]);
  const child = 'Child ' + 'd'.repeat(32) + '.html';
  for (const source of ['figure', 'aside', 'markdown']) {
    const markdown = source === 'markdown';
    let body = markdown
      ? '<callout color="red">\n[`External`](https://example.com/target) [`Internal`](' +
        encodeURI(child) +
        ') [`Unsafe`](javascript:alert(1)) [`Signed`](https://example.invalid/file?signature=private-fixture) `Plain`\n</callout>'
      : '<figure class="callout block-color-red"><p><a href="https://example.com/target"><code>External</code></a> <code><a href="' +
        child +
        '">Internal</a></code> <code><a href="javascript:alert(1)">Unsafe</a></code> <code><a href="https://example.invalid/file?signature=private-fixture">Signed</a></code> <code>Plain</code></p></figure>';
    if (source === 'aside')
      body = body
        .replace(
          '<figure class="callout block-color-red">',
          '<aside class="callout block-color-red" data-notion-callout><div><span class="icon" data-emoji="💡"></span></div><div>'
        )
        .replace('</figure>', '</div></aside>');
    const path = 'Code.' + (markdown ? 'md' : 'html');
    const plan = previewNotionZip(
      archive({ [path]: body, [child]: '<p>Child body</p>' })
    );
    const original = plan.items.find((item) => item.path === path)!.body;
    expect(() =>
      schema.nodeFromJSON({ type: 'doc', content: original }).check()
    ).not.toThrow();
    expect(JSON.stringify(original)).not.toContain('private-fixture');
    expect(JSON.stringify(original)).not.toContain('javascript:');
    expect(
      plan.calloutDifferences?.some((entry) => entry.code === 'callout-format')
    ).toBe(true);
    const inputs: Record<string, unknown>[] = [];
    vi.stubGlobal('colanode', {
      executeMutation: vi.fn(async (input: Record<string, unknown>) => {
        inputs.push(input);
        return { success: true, output: {} };
      }),
    });
    try {
      await importNotionPlan(plan, {
        parentId: 'parent',
        workspaceId: 'ws',
        userId: 'user',
      });
      const creates = inputs.filter((input) => input.type === 'node.create');
      const source = creates.find(
        (input) => (input.attributes as { name: string }).name === 'Code'
      )!;
      const nativeChild = creates.find(
        (input) =>
          (input.attributes as { metadata?: Record<string, string> })
            .metadata?.['notion.id'] === 'd'.repeat(32)
      )!;
      const update = inputs.find(
        (input) =>
          input.type === 'document.update' && input.documentId === source.nodeId
      )!;
      const content = richTextContentSchema.parse(
        new YDoc(update.update as string).getObject()
      );
      const reloaded = buildEditorContent(update.documentId as string, content);
      expect(() => schema.nodeFromJSON(reloaded).check()).not.toThrow();
      const runs = containers(reloaded.content!)[0]!.content![0]!.content!;
      for (const [label, href] of [
        ['External', 'https://example.com/target'],
        ['Internal', '/ws/' + nativeChild.nodeId],
      ]) {
        const run = runs.find((run) => run.text === label)!;
        expect(run.marks).toContainEqual({ type: 'link', attrs: { href } });
        expect(run.marks?.some((mark) => mark.type === 'code')).toBe(false);
      }
      for (const label of ['Plain', 'Unsafe', 'Signed'])
        expect(runs.find((run) => run.text === label)?.marks).toEqual([
          { type: 'code' },
        ]);
    } finally {
      vi.unstubAllGlobals();
    }
  }
});

it('colored Containers keep plain and Mermaid code editable through the real editor schema and CRDT reload', async () => {
  const schema = getSchema([
    Document,
    Paragraph,
    Text,
    BlockquoteNode,
    CodeBlockNode,
    ColorMark,
    CodeMark,
  ]);
  expect(schema.nodes.codeBlock!.spec.marks).toBe('');
  expect(schema.marks.code!.excludes(schema.marks.color!)).toBe(false);
  for (const source of ['figure', 'aside', 'markdown']) {
    const markdown = source === 'markdown';
    let body = markdown
      ? '<callout color="red">\nParagraph `inline code`\n\n```js\nconst x = 1;\n\n  keep();\n```\n\n```mermaid\nflowchart LR\n  A-->B\n```\n</callout>'
      : '<figure class="callout block-color-red"><p>Paragraph <code>inline code</code></p><pre><code>const x = 1;\n\n  keep();</code></pre><pre class="language-mermaid"><code>flowchart LR\n  A--&gt;B</code></pre></figure>';
    if (source === 'aside')
      body = body
        .replace(
          '<figure class="callout block-color-red">',
          '<aside class="callout block-color-red" data-notion-callout><div><span class="icon" data-emoji="💡"></span></div><div>'
        )
        .replace('</figure>', '</div></aside>');
    const plan = previewNotionZip(
      archive({ ['Code.' + (markdown ? 'md' : 'html')]: body })
    );
    const original = plan.items[0]!.body;
    expect(() =>
      schema.nodeFromJSON({ type: 'doc', content: original }).check()
    ).not.toThrow();
    const outer = containers(original)[0]!;
    const code = outer.content!.filter((node) => node.type === 'codeBlock');
    expect(code).toHaveLength(2);
    expect(
      code.map((node) => node.content?.map((text) => text.text).join(''))[0]
    ).toContain('const x = 1;\n\n  keep();');
    expect(code[1]!.attrs?.language).toBe('mermaid');
    expect(
      code
        .flatMap((node) => node.content ?? [])
        .every((text) => !text.marks?.length)
    ).toBe(true);
    expect(
      outer.content![0]!.content?.find((text) => text.text === 'inline code')
        ?.marks
    ).toEqual([{ type: 'code' }]);
    expect(
      outer.content![0]!.content?.find((text) =>
        text.text?.startsWith('Paragraph')
      )?.marks
    ).toContainEqual({ type: 'color', attrs: { color: 'red' } });
    const inputs: Record<string, unknown>[] = [];
    vi.stubGlobal('colanode', {
      executeMutation: vi.fn(async (input: Record<string, unknown>) => {
        inputs.push(input);
        return { success: true, output: {} };
      }),
    });
    try {
      await importNotionPlan(plan, {
        parentId: 'parent',
        workspaceId: 'ws',
        userId: 'user',
      });
      const update = inputs.find((input) => input.type === 'document.update')!;
      const content = richTextContentSchema.parse(
        new YDoc(update.update as string).getObject()
      );
      const reloaded = buildEditorContent(update.documentId as string, content);
      expect(() => schema.nodeFromJSON(reloaded).check()).not.toThrow();
      expect(JSON.stringify(reloaded)).toContain('const x = 1;');
      expect(JSON.stringify(reloaded)).toContain('flowchart LR');
    } finally {
      vi.unstubAllGlobals();
    }
  }
});

it('retains mixed body text and media in a leading icon-class wrapper', () => {
  const plan = read(
    '<figure class="callout"><div class="icon"><img src="body.png"/><p>Actual body sentinel</p></div><div><p>Next</p></div></figure>',
    { 'body.png': new Uint8Array([1, 2, 3]) }
  );
  const outer = containers(plan.items[0]!.body)[0]!;
  expect(JSON.stringify(outer)).toContain('Actual body sentinel');
  expect(JSON.stringify(outer)).toContain('Next');
  expect(outer.content?.some((block) => block.type === 'file')).toBe(true);
  expect(plan.attachments.map((file) => file.path)).toEqual(['body.png']);
  expect(
    plan.calloutDifferences?.some((entry) => entry.code === 'callout-structure')
  ).toBe(true);
});

it('retains explicit empty child paragraphs, brown text and brown backgrounds', () => {
  const plan = read(
    '<figure class="callout block-color-brown"><p></p><p></p><p>Brown text</p></figure><figure class="callout block-color-brown_background"><p>Brown background</p></figure><figure class="callout" style="color:rgb(80,50,30)"><p><span class="color-brown">Inline brown</span></p></figure>'
  );
  const kept = containers(plan.items[0]!.body);
  expect(kept[0]!.content?.map((block) => block.type)).toEqual([
    'paragraph',
    'paragraph',
    'paragraph',
  ]);
  expect(kept[1]!.attrs?.blockBackground).toBe('brown');
  expect(JSON.stringify(kept[0])).toContain('"color":"brown"');
  expect(JSON.stringify(kept[2])).toContain('Inline brown');
  expect(JSON.stringify(kept[2])).toContain('"color":"brown"');
  expect(
    plan.calloutDifferences?.filter((entry) => entry.code === 'callout-color')
      .length
    // The color given as a number, which has no name in the palette.
  ).toBe(1);
  const markdown = previewNotionZip(
    archive({ 'Empty.md': '<callout>\n<p/>\n<p/>\n\nText\n</callout>' })
  );
  expect(
    containers(markdown.items[0]!.body)[0]!.content?.map((block) => block.type)
  ).toEqual(['paragraph', 'paragraph', 'paragraph']);
});

it('imports a Container with native DB/row/page references and exact image bytes into a CRDT document', async () => {
  const page = 'a'.repeat(32),
    db = 'b'.repeat(32),
    row = 'c'.repeat(32),
    child = 'd'.repeat(32);
  const stem = 'Root ' + page,
    dbPath = stem + '/Tasks ' + db,
    childPath = stem + '/Child ' + child + '.html';
  const image = new Uint8Array([137, 80, 78, 71, 5, 6, 7]);
  const plan = previewNotionZip(
    archive({
      [stem + '.html']:
        '<p>Before</p><figure class="callout block-color-yellow_background"><span class="icon">💡</span><div><p>Body sentinel</p><a href="' +
        dbPath +
        '.csv">Tasks</a><img src="photo.png"/><a href="' +
        childPath +
        '">Child</a></div></figure><p>After</p>',
      [dbPath + '.csv']: 'Name,Status\nRow,Ready',
      [dbPath + '/Row ' + row + '.html']: '<p>Row sentinel</p>',
      [childPath]: '<p>Child sentinel</p>',
      'photo.png': image,
    })
  );
  const inputs: Record<string, unknown>[] = [];
  const saveTempFile = vi.fn(async (file: File) => {
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = reject;
      reader.readAsArrayBuffer(file);
    });
    expect(new Uint8Array(bytes)).toEqual(image);
    return { id: 'temporary-image' };
  });
  vi.stubGlobal('colanode', {
    saveTempFile,
    executeMutation: vi.fn(async (input: Record<string, unknown>) => {
      inputs.push(input);
      return {
        success: true,
        output: input.type === 'file.create' ? { id: 'stored-image' } : {},
      };
    }),
  });
  try {
    await importNotionPlan(plan, {
      parentId: 'existing-parent',
      workspaceId: 'ws',
      userId: 'user',
    });
    const creates = inputs.filter((input) => input.type === 'node.create');
    const nativeId = (sourceId: string) =>
      creates.find(
        (input) =>
          (input.attributes as { metadata?: Record<string, string> })
            .metadata?.['notion.id'] === sourceId
      )!.nodeId as string;
    const document = inputs.find(
      (input) =>
        input.type === 'document.update' && input.documentId === nativeId(page)
    )!;
    const content = richTextContentSchema.parse(
      new YDoc(document.update as string).getObject()
    );
    const editor = buildEditorContent(nativeId(page), content);
    const outer = containers(editor.content!)[0]!;
    expect(outer.attrs).toMatchObject({
      container: true,
      icon: '💡',
      blockBackground: 'yellow',
    });
    expect(
      outer.content?.find((node) => node.type === 'database')?.attrs?.id
    ).toBe(nativeId(db));
    expect(outer.content?.find((node) => node.type === 'page')?.attrs?.id).toBe(
      nativeId(child)
    );
    expect(outer.content?.find((node) => node.type === 'file')?.attrs?.id).toBe(
      'stored-image'
    );
    const record = creates.find((input) => input.nodeId === nativeId(row))!;
    expect((record.attributes as { parentId: string }).parentId).toBe(
      nativeId(db)
    );
    expect(JSON.stringify(content)).not.toContain('importTarget');
    expect(saveTempFile).toHaveBeenCalledTimes(1);
    expect(
      inputs.filter(
        (input) =>
          input.type === 'node.create' && input.nodeId === 'existing-parent'
      )
    ).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('preserves a Notion Callout tree before generic figure/media handling', () => {
  const plan = read(
    '<p>Before</p><figure class="callout block-color-yellow_background"><div><span class="icon">💡</span></div><div><p>Body <strong>bold</strong> <span class="color-red">red</span></p><h2>Heading</h2><ul><li>List item</li></ul><figure class="image"><img class="icon" src="photo.png"/></figure><figure class="callout block-color-blue_background"><span class="icon">✨</span><p>Inner</p></figure><p><a href="https://example.invalid/body">Link</a></p></div></figure><blockquote><p>Ordinary quote</p></blockquote><p>After</p>',
    { 'photo.png': new Uint8Array([137, 80, 78, 71]) }
  );
  const body = plan.items.find((item) => item.path === PAGE)!.body;
  expect(containers(body)).toHaveLength(2);
  expect(body.map((block) => block.type)).toEqual([
    'paragraph',
    'blockquote',
    'blockquote',
    'paragraph',
  ]);
  const outer = body[1]!;
  expect(outer.attrs).toMatchObject({
    container: true,
    icon: '💡',
    blockBackground: 'yellow',
  });
  expect(outer.content?.map((block) => block.type)).toEqual([
    'paragraph',
    'heading2',
    'bulletList',
    'file',
    'blockquote',
    'paragraph',
  ]);
  expect(containers(body)[1]!.attrs).toMatchObject({
    icon: '✨',
    blockBackground: 'blue',
  });
  expect(body[2]!.attrs?.container).not.toBe(true);
  expect(plan.attachments.map((file) => file.path)).toEqual(['photo.png']);
  expect(JSON.stringify(body)).toContain('https://example.invalid/body');
  const red = outer.content?.[0]?.content?.find((node) => node.text === 'red');
  expect(red?.marks).toContainEqual({ type: 'color', attrs: { color: 'red' } });
});

it('preserves empty/native containers and keeps ordinary quotes separate', () => {
  const body = read(
    '<figure class="callout"></figure><blockquote data-type="container" data-icon="💡" data-block-background="green"><p>Native</p></blockquote><blockquote><p>Quote</p></blockquote>'
  ).items[0]!.body;
  expect(containers(body)).toHaveLength(2);
  expect(body[0]!.content).toEqual([{ type: 'paragraph' }]);
  expect(body[1]!.attrs).toMatchObject({
    container: true,
    icon: '💡',
    blockBackground: 'green',
  });
  expect(body[2]!.attrs?.container).not.toBe(true);
});

it('does not fetch or publish URL icons and reports unsupported decoration', () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('No network expected'));
  try {
    const plan = read(
      '<figure class="callout block-color-unknown_background"><div><img class="icon" src="https://example.invalid/icon.png?signature=synthetic-private"/></div><div><p>Retained body</p></div></figure>'
    );
    expect(containers(plan.items[0]!.body)).toHaveLength(1);
    expect(containers(plan.items[0]!.body)[0]!.attrs?.icon).toBeNull();
    expect(JSON.stringify(plan.items)).not.toContain('synthetic-private');
    expect(JSON.stringify(plan.items)).toContain('Retained body');
    const report = notionZipPreviewReport(plan, {
      workspaceId: 'ws',
      parentId: 'parent',
    });
    expect(
      report.differences.some(
        (difference) => difference.code === 'callout-icon'
      )
    ).toBe(true);
    expect(
      report.differences.some(
        (difference) => difference.code === 'callout-color'
      )
    ).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it('keeps genuine icon-class media outside a proven decoration slot', () => {
  const plan = read(
    '<figure class="image"><img class="icon" src="photo.png"/></figure><figure class="callout"><p>First body</p><figure class="image"><img class="icon" src="photo.png"/></figure></figure>',
    { 'photo.png': new Uint8Array([1, 2, 3]) }
  );
  expect(containers(plan.items[0]!.body)).toHaveLength(1);
  const all = JSON.stringify(plan.items[0]!.body);
  expect(all.match(/importAttachmentPath/g)).toHaveLength(2);
});

it('keeps unknown icon-like body text and applies foreground color without replacing explicit child marks', () => {
  const plan = read(
    '<figure class="callout block-color-blue"><span class="icon">Body label</span><p>Blue <span class="color-red">Red</span></p></figure>'
  );
  const container = containers(plan.items[0]!.body)[0]!;
  expect(JSON.stringify(container)).toContain('Body label');
  const texts: JSONContent[] = [];
  const visit = (node: JSONContent) => {
    if (node.type === 'text') texts.push(node);
    node.content?.forEach(visit);
  };
  visit(container);
  expect(texts.find((node) => node.text === 'Red')?.marks).toContainEqual({
    type: 'color',
    attrs: { color: 'red' },
  });
  expect(
    texts.find((node) => node.text?.includes('Blue'))?.marks
  ).toContainEqual({ type: 'color', attrs: { color: 'blue' } });
  expect(plan.warnings.join(' ')).toContain('callout-structure');
});

for (const tab of ['', '\t'])
  it('converts Callout Markdown children ' + (tab ? 'v1' : 'v2'), () => {
    const content =
      '<callout icon="💡" color="blue_bg">\n' +
      [
        'Text',
        '',
        '# Child heading',
        '',
        '<callout icon="✨" color="red_bg">',
        'Inner',
        '</callout>',
      ]
        .map((line) => tab + line)
        .join('\n') +
      '\n</callout>\n\nAfter';
    const plan = previewNotionZip(archive({ 'Page.md': content }));
    const body = plan.items[0]!.body;
    expect(containers(body)).toHaveLength(2);
    expect(containers(body)[0]!.attrs).toMatchObject({
      icon: '💡',
      blockBackground: 'blue',
    });
    expect(containers(body)[1]!.attrs).toMatchObject({
      icon: '✨',
      blockBackground: 'red',
    });
    expect(body.at(-1)?.content?.[0]?.text).toBe('After');
  });
