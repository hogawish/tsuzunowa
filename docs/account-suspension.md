# Suspending accounts

A server operator can suspend the account of someone who has left, and resume it
later. [Who is an operator](first-operator.md#who-is-an-operator) says who that is.

## Suspend

Open Server administration → Accounts → Account suspension, find the person and
choose Suspend. In one step:

- they are signed out on every device, and open connections close;
- no way to sign in works until the account is resumed: password, Google,
  password reset, verification code, registration or an invitation;
- their Agent keys and management keys are revoked, and their membership
  delegations are turned off;
- automatic Notion syncs that run as them are turned off, their running Notion
  imports are paused, and their page transfers are closed. If a request had
  already been sent to Notion, the transfer is marked for review instead;
- invitations they sent cannot be accepted while they are suspended.

What they wrote, their memberships and their files stay. A request that the
server is already answering, such as a download, can still finish.

Someone who was an operator is one again after a resume, unless you also
[remove them as an operator](first-operator.md#hand-over-to-another-operator).

You cannot suspend yourself or the last active operator. If the person is the
only owner of a shared workspace, the screen names the workspace first. Choose
another owner before you suspend them, because nobody else can.

The screen also says how many spaces of shared workspaces have no other active
admin. It gives only the number, because an operator may not see every space.
You can suspend the person anyway. To avoid spaces that nobody manages, have the
person add another admin first. The same number is shown before you choose "No
access" for someone in one workspace.

An active admin has the Space admin role on the space itself, belongs to the workspace
and has an account that can sign in. Groups give viewing or editing only, so
they do not count. Neither do people who are suspended, were removed or have not
signed up yet. [Access review](access-history.md) lists the spaces with one
active admin or none.

## What stays on their devices

A device that is suspended shows only the sign-in screen the next time it
connects, but the local copy stays on it, including edits that were not sent, so
that the person can continue after a resume. A device that stays offline keeps
showing its copy. Collect or wipe company devices as usual.

When someone is removed from one workspace instead, each device deletes its copy
of that workspace the next time it connects, including edits that were not sent.
A space that is no longer shared with someone leaves their devices the same way.

## Resume

Choose Resume. The account returns to the state it had before, and the person
signs in again. Agent keys, delegations and automatic Notion syncs do not come
back; set them up again if they are needed.

## Removing someone from one workspace

Choose "No access" for them under the workspace's users. When you choose a role
for them again, you decide what they get back:

- **Start fresh** (default): their earlier spaces, shared pages, groups and
  unanswered invitations are removed.
- **Restore earlier access**: they get those back.

Direct chats stay with the two people in them. Agent keys from before never
work again. Someone let back in with a management key always starts fresh.

## Keep a list outside the database

A restored backup brings back the accounts as they were on that day. Someone who
was suspended later is active in it. Save the list after every suspension and
resumption, next to the backups rather than in the database:

```sh
ROOT=/var/backups/tsuzunowa
docker compose -p tsuzunowa -f hosting/docker/release.yaml exec -T server \
  node apps/server/dist/account-suspensions.js export \
  > "$ROOT/suspended-accounts.new" \
  && mv "$ROOT/suspended-accounts.new" "$ROOT/suspended-accounts.txt"
```

The list holds one email address per line. Lines that start with `#` are ignored,
and you can add addresses by hand. It is personal data: keep it as private as the
backups.

## After restoring a backup

Do this after the database is restored and **before the server starts**, so that
nobody can sign in in between. The steps in
[the backup guide](../hosting/backup/README.md) include it.

1. Bring the list up to date. Add anyone who left since it was saved, and take
   out anyone who has been resumed.
2. Apply it, with the same Compose files as the rest of the recovery:

   ```sh
   docker compose -p tsuzunowa -f hosting/docker/release.yaml \
     -f hosting/docker/restore.override.yaml run --rm -T --no-deps server \
     node apps/server/dist/account-suspensions.js apply - \
     < "$ROOT/suspended-accounts.txt"
   ```

3. Read the result. Each address is reported as `suspended`,
   `already suspended`, `not found` or `not suspended`. The command ends with
   code 0 only if every address is suspended. `not found` means that the account
   did not exist when the backup was taken.
4. Start the server, and check Server administration → Accounts → Account
   suspension → Suspended only.

The command updates the restored database to the current version first, does the
same as the Suspend button and can be repeated. It does not ask about workspaces
with one owner. If the server is running anyway, restart it so that open
connections close.

The list covers suspended accounts only. Repeat other changes made after the
backup by hand, such as people removed from one workspace or pages no longer
shared.
