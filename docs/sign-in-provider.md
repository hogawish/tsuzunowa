# Sign in through your organization

A server operator can connect one identity provider, such as Keycloak, Okta or
Microsoft Entra ID. People then sign in with the account of their organization.
It works with any provider that supports OpenID Connect.

It is off by default. A server without a provider keeps its password and Google
sign-in, and only shows operators one more line, **Server administration →
Security → Sign-in provider: Not connected**.

It has been tried with Keycloak 26.8. It has not been tried with a real Okta or
Entra ID organization yet.

## Before you connect

- People have to open the server with `https`.
- The server needs its public address. With `release.yaml` it uses
  `TSUZUNOWA_SITE_ADDRESS`. Otherwise set `web.protocol` and `web.domain`. If the
  API has another address than the web app, also set
  `account.signInProvider.serverAddress`.
- The server encrypts the client secret in the database. `release.yaml` keeps
  the key in the `identity` volume. In other deployments set one of these:

| Setting                                | Meaning                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------- |
| `account.signInProvider.keyDirectory`  | A folder that outlasts the container. The server makes a key there                    |
| `account.signInProvider.encryptionKey` | 32 random bytes in Base64, best as `env://` or `file://`. Needed with several servers |

The key is not in a database backup. If it is lost, enter the client secret
again.

## Connect

1. Open **Server administration → Security → Sign-in provider → Connect**. Copy
   the redirect URI shown there.
2. At the provider, create a confidential web application with the authorization
   code flow and that redirect URI.
3. Enter a name for the button, the issuer, the client ID, the client secret and
   the email domains of your organization.
4. Confirm that it is you, then sign in with the provider once.

The connection becomes active only when that sign-in works. Until then, and if it
fails, nothing changes for anybody.

### Keycloak

1. In your realm, create a client of the type OpenID Connect.
2. Turn on **Client authentication** and **Standard flow**. Leave the other flows
   off.
3. Add the redirect URI under **Valid redirect URIs**, without a wildcard.
4. Copy the secret from the **Credentials** tab.

The issuer is `https://<host>/realms/<realm>`. Keycloak lets people in here only
when their email address is marked as verified.

### Okta

1. Create an app integration with **OIDC - OpenID Connect** and **Web
   Application**.
2. Choose the **Authorization Code** grant and add the sign-in redirect URI.
3. Assign the people or groups who may use Tsuzunowa.
4. Copy the client ID and the client secret.

The issuer is `https://<your organization>.okta.com`, or
`https://<your organization>.okta.com/oauth2/<id>` for a custom authorization
server. The server reads the ID token and the userinfo endpoint at every sign-in,
so it does not matter which of the two holds the email address.

### Microsoft Entra ID

Use the issuer of your own tenant,
`https://login.microsoftonline.com/<tenant ID>/v2.0`. Addresses that serve every
organization, such as `common`, are refused.

## Which email addresses count

The provider's issuer and its permanent number for a person identify that person.
An email address is used only the first time, to find an invitation or an
existing account.

- **Count when the provider says it checked them** is the default. The provider
  has to send `email_verified: true`.
- **Are set by our administrators; people cannot change their own** is for
  providers that do not send this. The server then accepts every address in your
  email domains.

**Choose the second one only if nobody can change their own email address at the
provider.** Otherwise a person could enter a colleague's address and appear here
under it. Check this in your directory, including self-service profile pages.

An address that the provider did not mark as verified never opens an invitation
by itself, whatever you choose. An operator connects these people.

## People who already have an account

| What the server finds                                                        | What happens                                                                             |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| An account in use with the same address                                      | Its owner confirms once with the password or Google account used so far                  |
| An invitation nobody has used, with a verified address in your email domains | The person gets the invited account                                                      |
| No account                                                                   | A new one is made. With manual approval it waits for an operator                         |
| An account that cannot be matched, or an owner who cannot confirm it         | An operator connects it under **Waiting to be connected**. Requests end after seven days |

An existing password stays, except when an operator connects an account that
nobody has confirmed. Somebody else may have set that password.

A server operator's account cannot be connected by another operator. Its owner
confirms it, or uses [the link from the server](#when-the-provider-cannot-be-used).

People can also connect their account under their own account settings.

## Who has to use it

**Who has to use it** offers nobody, server operators, operators and people with
your email domains, or everybody. The screen shows how many people, devices and
Agent keys this concerns before you save.

People who have to use it

- cannot sign in, reset a password or confirm a change in another way,
- sign in again after a number of days that you choose. It starts at 7 and can be
  turned off,
- keep unsent edits on the device while they are signed out,
- have Agent keys that pause until they sign in, and then work again.

The rule is about accounts. Links that open a shared page without an account
still work.

## A second step

Set up two-step sign-in at the provider. To have the server check it too, open
**More settings** and name the `amr` or `acr` values that show a second step. An
operator has to sign in with it once before it counts, so a value that never
arrives cannot shut everybody out.

## When the provider cannot be used

Somebody with access to the server itself can create a link for an operator:

```sh
docker compose -p tsuzunowa -f hosting/docker/release.yaml exec server \
  node apps/server/dist/operator-sign-in-link.js --email operator@example.com
```

The link works once, within 15 minutes, and only for an active server operator.
If the API has another address than the web app, the page asks for it.
The session ends after an hour. During its first 15 minutes, the operator can
correct or disconnect the provider without another confirmation. The link is
only printed by the command. Do not send it to others.

## Disconnect

**Disconnect** brings back the password and Google sign-in for everybody. People
who never had a password set one with "Forgot password?", which needs email. The
links between accounts and the provider stay, for connecting it again.

## What is recorded

The screen lists the latest changes, and the [access history](access-history.md)
keeps them: connections, changed settings by name, connected accounts and
emergency links. Secrets, addresses and the provider's messages are not in it.
