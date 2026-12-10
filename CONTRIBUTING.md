<!-- Modified by hogawish: adapt the contribution guide for Tsuzunowa. -->

# Contributing to Tsuzunowa

Thanks for contributing! Tsuzunowa is an independently maintained fork of
[Colanode](https://github.com/colanode/colanode). See [FORK.md](FORK.md) for the
project's origins and how it has evolved.

## Before you start

Report Tsuzunowa bugs and propose changes in
[Tsuzunowa Issues](https://github.com/hogawish/tsuzunowa/issues). For a bug report,
include the version or commit, steps to reproduce, and what you expected to
happen. For significant changes you plan to submit to Tsuzunowa, please discuss
the approach early in an issue or a draft pull request. See the
[roadmap](https://github.com/hogawish/tsuzunowa/issues/1) for current priorities.

For suspected vulnerabilities, follow the private reporting instructions in
[SECURITY.md](SECURITY.md).

## Ways to contribute

- Report bugs and regressions
- Propose features or improvements
- Improve documentation
- Submit code changes

## Development setup

Use the Node.js version in [`.node-version`](.node-version) and run `npm ci`
from the repository root. The install generates or copies emoji and icon assets
into the apps. Commit changes to the source assets and tooling.

See the [development section](README.md#development) for the monorepo layout and
the [server guide](apps/server/README.md#quick-start-local-dev) for local
PostgreSQL and Redis setup. The [Docker preview guide](docs/node26-preview.md)
covers building and running the Web and API together with fresh test data.

## Tests

Run the relevant checks from the repository root.

```sh
npm run test -w @colanode/web -- --run
npm run test -w @colanode/server
```

The server tests use Testcontainers and need a running Docker daemon.
For changes that need manual verification, describe the steps and results in
your PR.

## Pull request process

- Fork `hogawish/tsuzunowa`, create a branch from `main`, and open a pull
  request against `main`.
- Keep PRs focused and scoped to a single change when possible.
- Update or add docs if your change affects usage or setup.
- For UI changes, include screenshots or a short video.

## License

By contributing, you agree that your contributions are licensed under the
[Apache License, Version 2.0](LICENSE).
