import type fs from 'node:fs';
import type http from 'node:http';
import type stream from 'node:stream';

import { FileStore } from '@tus/file-store';
import { ERRORS, type Upload } from '@tus/server';

import { resolveStoragePath } from '@colanode/server/lib/storage/paths';

/** A file store that only serves uploads inside its own directory. */
export class ContainedFileStore extends FileStore {
  private assertContained(id: string) {
    if (!resolveStoragePath(this.directory, id)) throw ERRORS.FILE_NOT_FOUND;
  }

  override async create(file: Upload): Promise<Upload> {
    this.assertContained(file.id);
    return super.create(file);
  }

  override read(id: string): fs.ReadStream {
    this.assertContained(id);
    return super.read(id);
  }

  override async remove(id: string): Promise<void> {
    this.assertContained(id);
    return super.remove(id);
  }

  override async write(
    readable: http.IncomingMessage | stream.Readable,
    id: string,
    offset: number
  ): Promise<number> {
    this.assertContained(id);
    return super.write(readable, id, offset);
  }

  override async getUpload(id: string): Promise<Upload> {
    this.assertContained(id);
    return super.getUpload(id);
  }

  override async declareUploadLength(
    id: string,
    uploadLength: number
  ): Promise<void> {
    this.assertContained(id);
    return super.declareUploadLength(id, uploadLength);
  }
}
