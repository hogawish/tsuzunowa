import { z } from 'zod/v4';

export const pageShareSubjectSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('viewer'), viewerId: z.string().min(1).max(30) })
    .strict(),
  z
    .object({ kind: z.literal('group'), groupId: z.string().min(1).max(30) })
    .strict(),
]);
export type PageShareSubject = z.infer<typeof pageShareSubjectSchema>;

export type PageShareFolderPreview = {
  page: { id: string; name: string };
  subject: PageShareSubject;
  includeFolderDescendants: boolean;
  /** Current additional pages. Path excludes the shared root and this page. */
  pages: {
    id: string;
    name: string;
    path: { id: string; name: string; type: 'page' | 'folder' }[];
  }[];
  includesFuturePages: true;
  previewToken: string;
  expiresAt: string;
};
