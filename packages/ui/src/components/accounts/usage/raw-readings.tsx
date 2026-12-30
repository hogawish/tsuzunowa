import { useState } from 'react';

import {
  secondsBetweenReadings,
  secondsBetweenSizes,
  usageKeptDays,
} from '@colanode/core';
import { saveBlob } from '@colanode/ui/components/accounts/usage/csv';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';

/** A day of the reader, in the form that a date field uses. */
const dayField = (at: Date) =>
  [at.getFullYear(), at.getMonth() + 1, at.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');

const addDays = (day: string, days: number) => {
  const at = new Date(day + 'T00:00:00');
  at.setDate(at.getDate() + days);
  return at;
};

export const RawReadings = ({ accountId }: { accountId: string }) => {
  const today = dayField(new Date());
  const first = dayField(addDays(today, -usageKeptDays));
  const [from, setFrom] = useState(() => dayField(addDays(today, -1)));
  const [to, setTo] = useState(today);
  const [state, setState] = useState<'idle' | 'working' | 'failed'>('idle');
  const valid = from >= first && from <= to && to <= today;
  const download = async () => {
    setState('working');
    try {
      const request = await window.colanode.executeQuery({
        type: 'server.readings.request',
        accountId,
        from: addDays(from, 0).toISOString(),
        // The last day is part of the file.
        to: addDays(to, 1).toISOString(),
      });
      const response = await fetch(request.url, {
        headers: request.headers,
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('Refused');
      saveBlob(`server-readings-${from}-to-${to}.csv`, await response.blob());
      setState('idle');
    } catch {
      setState('failed');
    }
  };
  return (
    <section className="space-y-2" aria-label="Raw readings">
      <h4 className="text-lg font-semibold">Raw readings</h4>
      <p className="text-sm text-muted-foreground">
        Every number as it was read, before anything is worked out from it. One
        row has the time, where it was counted, the measure, the value and the
        unit. Time without a record has a row that says so.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1 text-sm">
          <span className="block">From</span>
          <Input
            type="date"
            className="w-40"
            value={from}
            min={first}
            max={to}
            onChange={(event) => setFrom(event.target.value)}
          />
        </label>
        <label className="space-y-1 text-sm">
          <span className="block">To</span>
          <Input
            type="date"
            className="w-40"
            value={to}
            min={from}
            max={today}
            onChange={(event) => setTo(event.target.value)}
          />
        </label>
        <Button
          variant="outline"
          disabled={!valid || state === 'working'}
          onClick={() => void download()}
        >
          {state === 'working' ? 'Downloading…' : 'Download CSV'}
        </Button>
        {state === 'failed' && (
          <span role="alert" className="text-sm text-destructive">
            Could not download.
          </span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        Read every {secondsBetweenReadings} seconds, sizes every{' '}
        {secondsBetweenSizes / 60} minutes, content by Workspace every hour.
        Kept for {usageKeptDays} days, as long as everything on this page. A
        spreadsheet opens about 10 days at a time.
      </p>
    </section>
  );
};
