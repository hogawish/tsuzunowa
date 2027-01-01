import { config } from '@colanode/server/lib/config';

/**
 * Where people open the app. Without `web` in the configuration this comes from
 * the gateway settings that hosting/docker/release.yaml hands to the server.
 */
export const readWebAddress = (
  web: { protocol: string; domain: string } | undefined = config.web,
  env: NodeJS.ProcessEnv = process.env
): string => {
  if (web) return `${web.protocol}://${web.domain}`;
  // Several names are separated by a comma, spaces or both.
  const [site = ''] = (env.TSUZUNOWA_SITE_ADDRESS ?? '')
    .split(/[\s,]+/)
    .filter(Boolean);
  const plain = site.startsWith('http://');
  const name = site.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!name || name.startsWith(':') || name.includes('*'))
    return `http://localhost:${env.TSUZUNOWA_HTTP_PORT || '4000'}`;
  // An address with a port of its own already says everything.
  if (/:\d+$/.test(name)) return `${plain ? 'http' : 'https'}://${name}`;
  const port = plain ? env.TSUZUNOWA_HTTP_PORT : env.TSUZUNOWA_HTTPS_PORT;
  const usual = plain ? '80' : '443';
  return `${plain ? 'http' : 'https'}://${name}${
    port && port !== usual ? `:${port}` : ''
  }`;
};
