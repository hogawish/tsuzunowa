# The first operator of a new server

A server operator manages the whole server: accounts, sign-in rules, storage and
the other pages of Server administration.

A server does not need one. Without any settings, people open a new server,
register and create Workspaces right away. For an organization, turn on the setup
link: whoever starts the server becomes its operator before anyone else can
register.

## Set up a new server with an operator

1. Add one line to the `.env` file next to `hosting/docker/release.yaml`, before
   the first start:

   ```dotenv
   TSUZUNOWA_SETUP_LINK=true
   ```

2. Start the server. While it has no accounts, it writes a link to its log:

   ```sh
   docker compose -p tsuzunowa -f hosting/docker/release.yaml up -d --wait
   docker compose -p tsuzunowa -f hosting/docker/release.yaml logs server
   ```

3. Open the link. If people use another address than the one in the link, replace
   the part before `/setup`.
4. Enter your name, email address and password. You are signed in as the
   operator. The link stops working.

Until then nobody else can register or sign in. They see "This server is being
set up".

The link is as good as a password for the new server. Whoever opens it first
becomes the operator, so do not send it to others. It has no time limit.

The account is active at once, also when the server uses manual approval or email
verification. The server does not check the email address, so type it carefully.

## Show or replace the link

`logs server` shows the link again for as long as the container exists. If the log
is gone, or somebody else saw the link, make a new one. The old one stops working:

```sh
docker compose -p tsuzunowa -f hosting/docker/release.yaml exec server \
  node apps/server/dist/setup-link.js
```

Of several API servers that start together with one database, one writes the
link. The others write how to get a new one.

## Servers that are already in use

Nothing changes on a server that has an account, whoever its operators are. It
gives out no link and is never closed.

To give such a server an operator, add the ID of an account to
[the list in the configuration](#who-is-an-operator) and restart. Everyone keeps
their accounts, Workspaces and pages.

With the setting on, an empty database gets a link even if the configuration
names operators, because the accounts it names do not exist there yet.

## Without release.yaml

Give the server the same environment variable, or use its configuration, which
takes precedence:

```json
{ "administration": { "setupLink": true } }
```

## Who is an operator

An operator is an active account that

- registered with the link, or
- is listed in `administration.operatorAccountIds` in the server configuration.

The list is also the way back in when no operator can sign in: add the ID of an
account that can, and restart every API server. The ID ends in `ac` and is in the
answer to `POST /client/v1/accounts/sync`.

The [access history](access-history.md) records who became an operator.

A server version from before this feature knows only the list. Before going back
to one, add the operator's account ID there.

## How the link is protected

- Its secret is 256 random bits. The database keeps only a hash, and deletes that
  once the link is used.
- The secret follows a `#`, which browsers do not send, so it does not reach the
  access log of a proxy. The page removes it from the address bar.
- Registering and using up the link are one transaction. If two people open the
  link at the same time, one of them becomes the operator.
- Attempts count towards the limit for signing in from one address.
