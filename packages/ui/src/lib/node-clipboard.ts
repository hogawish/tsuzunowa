import { z } from 'zod/v4';

// Only this app reads this format. Other apps get the names and links.
const FORMAT = 'application/x-colanode-nodes';
export const MAX_PASTED_NODES = 100;

const clipboardSchema = z.object({
  userId: z.string(),
  workspaceId: z.string(),
  action: z.enum(['copy', 'cut']),
  nodes: z
    .array(
      z.object({
        id: z.string(),
        type: z.enum(['page', 'record', 'database']),
        name: z.string(),
        /** The block only pointed at an item that lives somewhere else. */
        linked: z.boolean().optional(),
        /** How a database was shown. Its block may have an id of its own. */
        database: z
          .object({
            id: z.string(),
            viewId: z.string().nullable(),
            inline: z.boolean(),
            /** The page the block was in. */
            cutFrom: z.string().optional(),
          })
          .optional(),
        originalParentId: z.string().optional(),
      })
    )
    .min(1),
});

export type NodeClipboard = z.infer<typeof clipboardSchema>;

const nodeLink = (workspaceId: string, id: string) =>
  new URL(
    `/${encodeURIComponent(workspaceId)}/${encodeURIComponent(id)}`,
    window.location.origin
  ).href;

export const nodeText = (workspaceId: string, id: string, name: string) =>
  `${name || 'Untitled'} ${nodeLink(workspaceId, id)}`;

export const nodeAnchor = (workspaceId: string, id: string, name: string) => {
  const link = document.createElement('a');
  link.href = nodeLink(workspaceId, id);
  link.textContent = name || 'Untitled';
  return link;
};

export const writeNodeClipboard = (
  data: DataTransfer,
  clipboard: NodeClipboard,
  html: string,
  text: string
) => {
  data.clearData();
  data.setData('text/html', html);
  data.setData('text/plain', text);
  data.setData(FORMAT, JSON.stringify(clipboard));
};

/**
 * Reads what was copied. The content is a claim, not a permission: whether
 * this person can read the source and create a copy is checked when copying.
 */
export const readNodeClipboard = (
  data: DataTransfer | null
): NodeClipboard | null => {
  const value = data?.getData(FORMAT);
  if (!value) return null;
  try {
    return clipboardSchema.parse(JSON.parse(value));
  } catch {
    return null;
  }
};

/** A place where Ctrl+C and Ctrl+V mean text. */
export const isTextTarget = (target: EventTarget | null) => {
  if (!(target instanceof HTMLElement)) return false;
  const field = target.closest('input, textarea, select');
  if (field) {
    return !(
      field instanceof HTMLInputElement &&
      ['checkbox', 'radio', 'button'].includes(field.type)
    );
  }
  const editable = target.closest('[contenteditable]');
  return !!editable && editable.getAttribute('contenteditable') !== 'false';
};

export const hasSelectedText = () => {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && !!selection.toString();
};
