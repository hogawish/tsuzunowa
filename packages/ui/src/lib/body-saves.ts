import { createElement, useSyncExternalStore } from 'react';
import { toast } from 'sonner';

import { MutationErrorCode } from '@colanode/client/mutations';
import { BODY_FORM } from '@colanode/core';
import { encodeState, mergeUpdates } from '@colanode/crdt';
import { copyText } from '@colanode/ui/lib/refused-changes';

type Reason = 'failed' | 'forbidden' | 'gone' | 'invalid';

/** An editor that has the body on screen. */
type OpenBody = {
  /** Whether closing the window can be held up by a question. */
  isWeb: boolean;
  readText: () => string;
  /** Saves what is on screen as one new edit, on top of what was saved. */
  saveScreen: () => void;
};

/** Edits of one body that this device has not stored yet. */
type Save = {
  key: string;
  userId: string;
  documentId: string;
  updates: Uint8Array[];
  isSending: boolean;
  failures: number;
  /** The reason the person knows of. */
  told?: Reason;
  isWeb: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** What the editor had when it was closed. */
  text: string;
};

const RETRY_DELAYS = [1000, 3000, 10_000, 30_000, 60_000];
// The first retry mostly works. Nobody has to hear of what took a second.
const FAILURES_UNTIL_TOLD = 2;

const reasons: Partial<Record<MutationErrorCode, Reason>> = {
  [MutationErrorCode.DocumentInvalid]: 'invalid',
  [MutationErrorCode.DocumentUpdateForbidden]: 'forbidden',
  [MutationErrorCode.WorkspaceReadonly]: 'forbidden',
  [MutationErrorCode.NodeNotFound]: 'gone',
  [MutationErrorCode.WorkspaceNotFound]: 'gone',
};

const notices: Record<Reason, { title: string; description: string }> = {
  failed: {
    title: 'Your latest changes are not saved yet.',
    description:
      'This device could not store them. Trying again automatically. Keep this window open.',
  },
  forbidden: {
    title: 'Your latest changes are not saved. You cannot edit this page.',
    description: 'Copy what you wrote if you want to keep it.',
  },
  gone: {
    title: 'Your latest changes are not saved. The page is gone.',
    description:
      'It was deleted, or you no longer have access to it. Copy what you wrote if you want to keep it.',
  },
  invalid: {
    title: 'Your latest changes are not saved.',
    description:
      'Something in them could not be stored. Undo the last change or try again. Keep this window open.',
  },
};

const saves = new Map<string, Save>();
const openBodies = new Map<string, OpenBody>();
const listeners = new Set<() => void>();
/** One notice, however many pages have edits that were not saved. */
let noticeId: string | undefined;
let noticeCount = 0;

const keyOf = (userId: string, documentId: string) => `${userId}:${documentId}`;

const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
  event.preventDefault();
  event.returnValue = true;
};

const changed = () => {
  if ([...saves.values()].some((save) => save.isWeb))
    window.addEventListener('beforeunload', warnBeforeLeaving);
  else window.removeEventListener('beforeunload', warnBeforeLeaving);
  for (const listener of listeners) listener();
};

const findOrAdd = (userId: string, documentId: string): Save => {
  const key = keyOf(userId, documentId);
  let save = saves.get(key);
  if (!save) {
    save = {
      key,
      userId,
      documentId,
      updates: [],
      isSending: false,
      failures: 0,
      isWeb: openBodies.get(key)?.isWeb ?? false,
      text: '',
    };
    saves.set(key, save);
  }
  return save;
};

const forget = (save: Save) => {
  clearTimeout(save.timer);
  if (saves.get(save.key) === save) saves.delete(save.key);
};

const showNotice = () => {
  const told = [...saves.values()].filter((save) => save.told);
  const [first] = told;
  if (!first) return;
  const isSame = told.every((save) => save.told === first.told);
  // Read when it is copied: more may have been typed by then.
  const readText = () =>
    told
      .map((save) => openBodies.get(save.key)?.readText() ?? save.text)
      .filter((text) => text.trim() !== '')
      .join('\n\n');
  // A closing notice takes a second one with its id along, so each has its own.
  noticeId ??= `body-not-saved-${++noticeCount}`;
  const id = noticeId;
  const close = () => {
    if (noticeId === id) noticeId = undefined;
  };
  toast.error(
    isSame
      ? notices[first.told!].title
      : 'Your latest changes to some pages are not saved.',
    {
      id,
      description: isSame
        ? notices[first.told!].description
        : 'Copy what you wrote if you want to keep it, or try again.',
      duration: Infinity,
      closeButton: true,
      onDismiss: close,
      // A plain button of the library would close the notice, and the text may
      // not have reached the clipboard.
      cancel: createElement(
        'button',
        {
          'data-button': true,
          'data-cancel': true,
          onClick: () => copyText(readText()),
        },
        'Copy text'
      ),
      action: {
        label: 'Try again',
        onClick: () => {
          close();
          for (const save of [...saves.values()]) if (save.told) tryAgain(save);
        },
      },
    }
  );
};

const tryAgain = (save: Save) => {
  const { told } = save;
  // Should it fail again, that is news.
  save.told = undefined;
  save.failures = FAILURES_UNTIL_TOLD - 1;
  const body = openBodies.get(save.key);
  if (told === 'invalid' && body) body.saveScreen();
  else if (save.updates.length > 0) void send(save);
  else fail(save, told!);
  changed();
};

const fail = (save: Save, reason: Reason) => {
  // Whoever deleted the page has closed it, and does not miss the last words.
  if (reason === 'gone' && !openBodies.has(save.key)) {
    const wasTold = !!save.told;
    forget(save);
    if (wasTold) settle();
    changed();
    return;
  }
  save.failures++;
  if (reason === 'failed') {
    const delay =
      RETRY_DELAYS[Math.min(save.failures, RETRY_DELAYS.length) - 1];
    clearTimeout(save.timer);
    save.timer = setTimeout(() => void send(save), delay);
  }
  if (
    save.told !== reason &&
    (reason !== 'failed' || save.failures >= FAILURES_UNTIL_TOLD)
  ) {
    save.told = reason;
    showNotice();
  }
  changed();
};

/** Takes the notice back, or leaves it to the pages that still need it. */
const settle = () => {
  if (!noticeId) return;
  if ([...saves.values()].some((save) => save.told)) {
    showNotice();
    return;
  }
  toast.dismiss(noticeId);
  noticeId = undefined;
};

/** One at a time: a later edit cannot be read without the ones before it. */
const send = async (save: Save) => {
  if (save.isSending || save.updates.length === 0) return;
  clearTimeout(save.timer);
  save.isSending = true;
  const count = save.updates.length;
  let reason: Reason | undefined;
  try {
    const result = await window.colanode.executeMutation({
      type: 'document.update',
      userId: save.userId,
      documentId: save.documentId,
      update: encodeState(mergeUpdates(save.updates)),
      form: BODY_FORM,
    });
    if (!result.success) reason = reasons[result.error.code] ?? 'failed';
  } catch {
    // It may have been stored after all. Storing it twice changes nothing.
    reason = 'failed';
  }
  save.isSending = false;
  // What it held was saved in another way in the meantime.
  if (saves.get(save.key) !== save) return;

  if (reason) {
    fail(save, reason);
    return;
  }
  save.updates.splice(0, count);
  finish(save);
};

const finish = (save: Save) => {
  const wasTold = !!save.told;
  save.told = undefined;
  save.failures = 0;
  if (save.updates.length > 0) void send(save);
  else forget(save);
  if (wasTold) {
    settle();
    toast.success('Your changes are saved.');
  }
  changed();
};

/**
 * Stores an edit on this device. An edit that could not be stored is kept here
 * and tried again, also after its editor was closed. What the server makes of
 * it is another matter, see `reportRefused`.
 */
export const saveBody = (
  userId: string,
  documentId: string,
  update: Uint8Array
) => {
  const save = findOrAdd(userId, documentId);
  save.updates.push(update);
  void send(save);
  changed();
};

/** Says that what is on screen cannot be made into an edit. */
export const reportInvalidBody = (userId: string, documentId: string) =>
  fail(findOrAdd(userId, documentId), 'invalid');

/** Says that what is on screen is what was stored or handed over. */
export const reportUnchangedBody = (userId: string, documentId: string) => {
  const save = saves.get(keyOf(userId, documentId));
  if (save?.updates.length === 0) finish(save);
};

/** The edits that an editor has to add to what is stored. */
export const getUnsavedUpdates = (userId: string, documentId: string) =>
  saves.get(keyOf(userId, documentId))?.updates ?? [];

/** Lets go of the edits, for an editor that saves its screen as a new one. */
export const dropUnsavedUpdates = (userId: string, documentId: string) => {
  const save = saves.get(keyOf(userId, documentId));
  // One that is being stored for the first time is not lost.
  if (!save || save.failures === 0) return false;
  const { told, failures } = save;
  forget(save);
  // The notice stays until the new edit is stored.
  if (told) {
    const next = findOrAdd(userId, documentId);
    Object.assign(next, { told, failures });
  }
  changed();
  return true;
};

export const registerOpenBody = (
  userId: string,
  documentId: string,
  body: OpenBody
) => {
  const key = keyOf(userId, documentId);
  openBodies.set(key, body);
  return () => {
    const save = saves.get(key);
    if (save) save.text = body.readText();
    if (openBodies.get(key) === body) openBodies.delete(key);
  };
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Whether the person was told that edits of this body are not stored. */
export const useBodyNotSaved = (userId: string, documentId: string) =>
  useSyncExternalStore(
    subscribe,
    () => !!saves.get(keyOf(userId, documentId))?.told
  );
