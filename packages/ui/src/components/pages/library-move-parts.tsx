import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import type { MoveStatus } from '@colanode/ui/lib/transfer/move';

const SHOWN = 50;

export const describeMove = (status: MoveStatus | null) => {
  const count = ({ done, total }: { done: number; total: number }) =>
    `${done.toLocaleString('en')} / ${total.toLocaleString('en')} pages and rows`;
  switch (status?.step) {
    case 'writing':
      return `Moving… ${count(status)}`;
    case 'sending':
      return 'Sending to the server…';
    case 'checking':
      return `Checking that everything arrived… ${count(status)}`;
    case 'waiting':
      return status.message;
    case 'removing':
      return 'Removing what was already here…';
    default:
      return 'Moving…';
  }
};

export const MoveProblems = ({ problems }: { problems: string[] }) => (
  <ul className="max-h-40 list-disc overflow-auto pl-5">
    {problems.slice(0, SHOWN).map((text, position) => (
      <li key={position}>{text}</li>
    ))}
    {problems.length > SHOWN && <li>and {problems.length - SHOWN} more</li>}
  </ul>
);

const place =
  'fixed bottom-4 right-4 z-40 w-80 max-w-[calc(100vw-2rem)] space-y-2';
const DOCK = 'library-move-dock';

/** Where every move is shown, so that no card covers another. */
export const MoveDock = ({ children }: { children?: ReactNode }) => (
  <div id={DOCK} className={place}>
    {children}
  </div>
);

export const InMoveDock = ({ children }: { children: ReactNode }) => {
  const [dock, setDock] = useState<HTMLElement | null>();
  useEffect(() => setDock(document.getElementById(DOCK)), []);
  if (dock === undefined) return null;
  return dock ? (
    createPortal(children, dock)
  ) : (
    <div className={place}>{children}</div>
  );
};
