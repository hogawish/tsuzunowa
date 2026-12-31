import { PathService } from '@colanode/client/services';

/** Everything lies in one folder, whose place the Rust side decides. */
export class TauriPathService implements PathService {
  constructor(
    private readonly root: string,
    private readonly databases = { emojis: 'emojis.db', icons: 'icons.db' }
  ) {}

  public join = (...parts: string[]) =>
    parts.join(this.root.includes('\\') ? '\\' : '/');

  /** Apart from `app`, which a reset clears. */
  public get libraries() {
    return this.join(this.root, 'libraries');
  }

  /** What two apps share: this one, and the one that opens a server. */
  public get handoffs() {
    return this.join(this.root, 'moves');
  }

  public get app() {
    return this.join(this.root, 'app');
  }

  public get appDatabase() {
    return this.join(this.app, 'app.db');
  }

  public get avatars() {
    return this.join(this.app, 'avatars');
  }

  public get temp() {
    return this.join(this.app, 'temp');
  }

  public get assets() {
    return this.join(this.app, 'assets');
  }

  public get fonts() {
    return this.join(this.assets, 'fonts');
  }

  public get emojisDatabase() {
    return this.join(this.assets, this.databases.emojis);
  }

  public get iconsDatabase() {
    return this.join(this.assets, this.databases.icons);
  }

  public tempFile = (name: string) => this.join(this.temp, name);

  public avatar = (id: string) => this.join(this.avatars, `${id}.jpeg`);

  public workspace = (userId: string) =>
    this.join(this.app, 'workspaces', userId);

  public workspaceDatabase = (userId: string) =>
    this.join(this.workspace(userId), 'workspace.db');

  public workspaceFiles = (userId: string) =>
    this.join(this.workspace(userId), 'files');

  public workspaceFile = (userId: string, fileId: string, extension: string) =>
    this.join(this.workspaceFiles(userId), fileId + extension);

  public font = (name: string) => this.join(this.fonts, name);

  public dirname = (path: string) => path.replace(/[\\/][^\\/]*$/, '');

  public filename = (path: string) =>
    path
      .split(/[\\/]/)
      .pop()!
      .replace(/(?<=.)\.[^.]*$/, '');

  public extension = (path: string) =>
    /.(\.[^.\\/]*)$/.exec(path.split(/[\\/]/).pop()!)?.[1] ?? '';
}
