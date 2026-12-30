export type FileDownloadPermissionGetQueryInput = {
  type: 'file.download.permission.get';
  fileId: string;
  userId: string;
  /** Asks the server again, however recent the last answer is. */
  fresh?: boolean;
};

/** Null when the server cannot say: it is out of reach, or an older one. */
export type FileDownloadPermissionGetQueryOutput = boolean | null;

declare module '@colanode/client/queries' {
  interface QueryMap {
    'file.download.permission.get': {
      input: FileDownloadPermissionGetQueryInput;
      output: FileDownloadPermissionGetQueryOutput;
    };
  }
}
