import { X } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';

import {
  getSpaceRoleName,
  getWorkspaceRoleName,
  type InviteeCandidate,
  type InviteeSearchTarget,
  isValidEmail,
  type NodeRole,
  shareRoleNames,
  type WorkspaceRole,
} from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { isInputMethodKey } from '@colanode/ui/lib/ime';
import { type Invitee, isSameEmail } from '@colanode/ui/lib/invitees';
import { cn } from '@colanode/ui/lib/utils';

const SEARCH_DELAY = 200;
const FULL_RESULT = 10;

// Someone found for a space or page is described in the words of its invite
// form where it has them.
const accessName = (role: string) =>
  role === 'viewer' || role === 'editor'
    ? shareRoleNames[role]
    : getSpaceRoleName(role as NodeRole);
const accessRank: Record<string, number> = {
  viewer: 1,
  collaborator: 2,
  editor: 3,
  admin: 4,
};

interface InviteePickerProps {
  target: InviteeSearchTarget;
  /** The access being given. Someone with weaker access can be raised to it. */
  role?: 'viewer' | 'editor';
  value: Invitee[];
  onChange: (value: Invitee[]) => void;
  text: string;
  onTextChange: (text: string) => void;
  disabled?: boolean;
}

export const InviteePicker = ({
  target,
  role,
  value,
  onChange,
  text,
  onTextChange,
  disabled,
}: InviteePickerProps) => {
  const { userId } = useWorkspace();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [composing, setComposing] = useState(false);
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [found, setFound] = useState<{
    query: string;
    people: InviteeCandidate[];
    error?: string;
  }>({ query: '', people: [] });

  const query = text.trim();
  const targetId = target.type === 'workspace' ? '' : target.id;

  useEffect(() => {
    if (!query || composing) return;
    let current = true;
    const timer = setTimeout(async () => {
      const result = await window.colanode
        .executeMutation({
          type: 'invitee.search',
          userId,
          query,
          target:
            target.type === 'workspace'
              ? { type: 'workspace' }
              : { type: target.type, id: targetId },
        })
        .catch(() => null);
      if (!current) return;
      setFound(
        result?.success
          ? { query, people: result.output.people }
          : {
              query,
              people: [],
              error:
                result?.error.message ??
                'Search is unavailable. Enter the full email address.',
            }
      );
    }, SEARCH_DELAY);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, composing, userId, target.type, targetId]);

  const people = found.people.filter(
    ({ email }) => !value.some((person) => isSameEmail(person.email, email))
  );
  // Until the answer for the current text arrives, Enter must not pick from
  // the previous one.
  const fresh = found.query === query;
  const showList = open && query !== '' && found.query !== '' && !disabled;

  const describe = (person: InviteeCandidate) => {
    if (target.type === 'workspace') {
      return person.inWorkspace
        ? {
            blocked: true,
            note: `Already in this workspace · ${getWorkspaceRoleName(person.currentRole as WorkspaceRole)}`,
          }
        : { blocked: false, note: 'Not in this workspace' };
    }
    if (!person.inWorkspace)
      return { blocked: false, note: 'Joins as a guest' };
    if (!person.currentRole) return { blocked: false, note: '' };
    const access = accessName(person.currentRole);
    const blocked =
      !role || (accessRank[person.currentRole] ?? 0) >= (accessRank[role] ?? 0);
    return {
      blocked,
      note: blocked ? `Already has access · ${access}` : `${access} now`,
    };
  };

  const exact = people.findIndex(({ email }) => isSameEmail(email, query));
  // A complete address means that address, not someone whose address starts
  // the same way.
  const suggested =
    exact >= 0 || isValidEmail(query)
      ? exact
      : people.findIndex((person) => !describe(person).blocked);
  const active = showList && fresh ? (highlighted ?? suggested) : -1;

  // Escape should close the suggestions, or cancel a conversion, before it
  // closes the dialog around this field. The dialog listens on the document.
  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.target !== inputRef.current) return;
      if (isInputMethodKey(event)) {
        event.stopPropagation();
      } else if (showList) {
        event.stopPropagation();
        event.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [showList]);

  const add = (person: Invitee) => {
    if (!value.some(({ email }) => isSameEmail(email, person.email)))
      onChange([...value, person]);
    onTextChange('');
    setHighlighted(null);
    setNotice('');
    inputRef.current?.focus();
  };

  const choose = (person: InviteeCandidate) => {
    const { blocked, note } = describe(person);
    if (blocked) setNotice(`${person.name}: ${note}`);
    else add(person);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isInputMethodKey(event.nativeEvent)) {
      // Safari would submit the form with the Enter that ends a conversion.
      if (event.key === 'Enter') event.preventDefault();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!query) return;
      event.preventDefault();
      setOpen(true);
      if (!people.length || !fresh) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setHighlighted(
        active < 0
          ? step > 0
            ? 0
            : people.length - 1
          : (active + step + people.length) % people.length
      );
    } else if (event.key === 'Enter' && query) {
      event.preventDefault();
      const person = people[active];
      if (person) choose(person);
      else if (isValidEmail(query)) add({ email: query });
    } else if (event.key === 'Backspace' && !text && value.length) {
      onChange(value.slice(0, -1));
    }
  };

  const outside = value.filter((person) => !person.inWorkspace);

  return (
    <div className="min-w-40 flex-1 space-y-1">
      <div
        className={cn(
          'flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border border-input bg-background px-2 py-1 text-sm shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50',
          disabled && 'opacity-50'
        )}
      >
        {value.map((person) => (
          <span
            key={person.email}
            title={person.email}
            className="flex max-w-full items-center gap-1 rounded border bg-accent px-1.5 py-0.5"
          >
            <span className="truncate">{person.name ?? person.email}</span>
            <button
              type="button"
              disabled={disabled}
              aria-label={`Do not invite ${person.name ?? person.email}`}
              className="cursor-pointer text-muted-foreground hover:text-foreground"
              onClick={() =>
                onChange(value.filter(({ email }) => email !== person.email))
              }
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          role="combobox"
          aria-label="Name or email"
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={
            active >= 0 ? `${listId}-${active}` : undefined
          }
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={256}
          placeholder={value.length ? '' : 'Name or email'}
          className="min-w-24 flex-1 bg-transparent py-0.5 outline-none placeholder:text-muted-foreground"
          disabled={disabled}
          value={text}
          onChange={(event) => {
            onTextChange(event.target.value);
            setHighlighted(null);
            setNotice('');
            setOpen(true);
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={onKeyDown}
        />
      </div>
      {showList && (
        <div className="rounded-md border bg-popover text-popover-foreground">
          <div
            id={listId}
            role="listbox"
            aria-label="People"
            className="max-h-60 overflow-y-auto"
          >
            {people.map((person, index) => {
              const { blocked, note } = describe(person);
              return (
                <div
                  key={person.email}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === active}
                  aria-disabled={blocked}
                  ref={(element) => {
                    if (index === highlighted)
                      element?.scrollIntoView?.({ block: 'nearest' });
                  }}
                  className={cn(
                    'flex cursor-pointer items-center gap-2 px-2 py-1.5 text-sm hover:bg-accent',
                    index === active && 'bg-accent',
                    blocked && 'cursor-default opacity-60'
                  )}
                  // Keep the text field focused.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(person)}
                >
                  <Avatar
                    id={`${person.email}us`}
                    name={person.name}
                    avatar={person.avatar}
                    className="size-7 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate">{person.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {person.email}
                    </p>
                  </div>
                  {note && (
                    <span className="max-w-1/2 shrink-0 text-right text-xs text-muted-foreground">
                      {note}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {fresh && (found.error || !people.length) && (
            <p className="p-2 text-xs text-muted-foreground">
              {found.error ??
                (isValidEmail(query)
                  ? `Press Enter to add ${query}.`
                  : [...query].length < 2
                    ? 'No one found. Type more of the name or email address.'
                    : 'No one found. Enter a full email address to invite someone else.')}
            </p>
          )}
          {fresh && found.people.length >= FULL_RESULT && (
            <p className="border-t p-2 text-xs text-muted-foreground">
              Keep typing to narrow the list.
            </p>
          )}
        </div>
      )}
      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      {target.type !== 'workspace' &&
        outside.map((person) => (
          <p
            key={person.email}
            role="note"
            className="text-xs text-muted-foreground"
          >
            {person.inWorkspace === false
              ? `${person.name ?? person.email} is not in this workspace. Inviting adds them as a guest right away.`
              : `${person.email} gets an invitation link to join as a guest if they are not in this workspace yet.`}
          </p>
        ))}
    </div>
  );
};
