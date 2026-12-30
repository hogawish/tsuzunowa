import { FastifyPluginCallback } from 'fastify';

import { fileDownloadRoute } from './file-download';
import { fileDownloadPermissionRoutes } from './file-download-permission';
import { fileUploadTusRoute } from './file-upload-tus';

export const fileRoutes: FastifyPluginCallback = (instance, _, done) => {
  instance.register(fileUploadTusRoute);
  instance.register(fileDownloadRoute);
  instance.register(fileDownloadPermissionRoutes);

  done();
};
