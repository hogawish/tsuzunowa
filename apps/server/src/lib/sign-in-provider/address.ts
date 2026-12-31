import { config } from '@colanode/server/lib/config';
import { readWebAddress } from '@colanode/server/lib/web-address';

const CALLBACK_PATH = '/client/v1/auth/provider/callback';

// Nothing here comes from a request. Whoever sends one could name any host.

/** Where the web app is open. */
export const webOrigin = () => new URL(readWebAddress()).origin;

/** Where browsers reach this server. */
const serverAddress = () => {
  const { serverAddress } = config.account.signInProvider;
  if (serverAddress) return serverAddress.replace(/\/+$/, '');
  return webOrigin() + (config.pathPrefix ? `/${config.pathPrefix}` : '');
};

/** Where a browser starts to sign in. */
export const startUrl = () =>
  serverAddress() + '/client/v1/auth/provider/start';

/** The one address that a provider may send people back to. */
export const callbackUrl = () => serverAddress() + CALLBACK_PATH;

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** Without https, others on the network could read the answer. */
export const isSafeAddress = (address: string) => {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  if (url.username || url.password) return false;
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && LOCAL_HOSTS.includes(url.hostname))
  );
};

export const usesHttps = () => callbackUrl().startsWith('https://');
