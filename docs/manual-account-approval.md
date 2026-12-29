# Manual account approval

When `account.verificationType` is `manual`, invited addresses are initially
Pending. A completed email/password or verified Google registration changes
the account to Unverified and sign-in is refused until an operator approves
the account. An invited Pending account cannot be approved before registration.

A signed-in, Active [server operator](first-operator.md#who-is-an-operator)
can use Server administration → Accounts → Account approvals. The badge on
Accounts shows the current waiting count; it refreshes every 30 seconds and when the page
is refreshed. The list shows registered accounts and their registration
name, email and existing Workspace membership roles. Manual email registration does not establish email ownership; verify the identity of the registrant independently before approving. Approval permits sign-in and existing membership/grant access. Approval requires explicit confirmation. An approved account
becomes Active, its existing Workspace membership names are updated
transactionally, and the existing `user.updated` and `account.updated` events
are published after commit. Workspace role, membership status and custom
name are preserved. Approval history records the target account, operator
account and timestamp. Retrying the approval returns the existing result and
does not insert another audit entry.

Workspace owners/admins without server operator status, and all Agent
content and management keys, cannot read or approve the registrations.
The route requires a normal active operator device session. Manual verification
cannot be completed via email verification OTP or password reset; password
reset for an already registered account preserves its current approval status.
Google authentication in manual mode requires a verified Google email
and remains subject to approval. The automatic and email verification modes
activate accounts without an operator; see Confirming who registers.

## Initial operator setup

On a new server, turn on [the setup link](first-operator.md) before the first
start and register the first operator with it. That account is active at once,
also when `account.verificationType` is `manual` from the start.

Without the link, establish the first trusted operator using
the automatic verification mode during initial configuration on a private
installation/network. Register that account, create or join its first
Workspace and confirm the account is Active. Locate its account ID in the
account/device login response or by the owner's existing administrative
configuration tooling. Set `administration.operatorAccountIds` to explicitly
include that account ID, then set `account.verificationType: "manual"` and
restart through the normal configuration procedure. Confirm the existing
operator can sign in, navigate to Server administration → Accounts, and see
Account approvals before inviting additional users. An instance that already has an
Active operator simply needs the operator ID configured before enabling
manual verification.

This change is reviewed separately from the Agent key administration feature
and depends on its Server administration navigation and device-authenticated
operator guard. It does not require granting a management key or enabling
Workspace creation for normal users.

## Managing verification mode

An Active server operator can use **Server administration → Accounts → Account
verification mode** to choose Automatic, Email verification, or Manual approval. Review and
confirm the change to apply it immediately. The setting is stored in PostgreSQL
and shared by all server instances using that database. Until the first change,
the existing `account.verificationType` configuration remains authoritative.
After a change, the database override survives restarts and takes precedence
over the file. The page displays the current effective mode and a paginated
history of changes, including the previous and new mode, operator, and time.
Concurrent edits require a refresh before confirmation.

Changing the mode preserves existing account statuses. New authentication
requests use the selected mode. In Automatic mode, new email registrations
become Active, but previously Unverified accounts are not activated by the
setting change itself. Select Manual approval again to explicitly approve
remaining registered accounts, or choose Email verification to let them
complete email verification. Old email verification codes cannot activate
accounts while Manual approval is selected. Switching to Email verification
requires configured email delivery. It does not change SMTP configuration.

Workspace administrators and Agent keys cannot read or change this server
setting. Account activation paths serialize with the committed setting change.

## Confirming who registers

In the Automatic and Email verification modes, an invited address is handed
over when the code emailed to it is entered, provided email delivery is
configured. The invited account does not change before that, so an unfinished
registration can be started again. The password and name entered when the code
was requested are the ones that take effect.

Adding Google sign-in to an existing account requires a verified Google email.
If the account's password has not been confirmed, by an emailed code or by an
operator's approval, the next Google sign-in removes it and signs its other
devices out. Its owner continues with Google, or sets a password through
password reset when email delivery is configured. Codes entered before this
check was introduced were not recorded, so those passwords count as
unconfirmed.

## Acceptance

The integration tests use synthetic accounts to exercise invitation, pending
approval rejection, registration, blocked login, explicit approval, duplicate
approval, membership name synchronization, authorized and unauthorized
operators, Agent management key rejection, OTP/reset, historical device tokens
and Google/manual/automatic/email modes. No live user data or installation is
used.
