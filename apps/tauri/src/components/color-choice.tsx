import { useState } from 'react';

import type { Colors } from '@colanode/tauri/services/colors';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

/** Which two colors tell a workspace on this device from one on a server. */
export const ColorChoice = ({
  colors,
  onChoose,
}: {
  colors: Colors;
  onChoose: (id: string) => Promise<void>;
}) => {
  const [chosen, setChosen] = useState(colors.chosen);
  const choose = (id: string) => {
    const before = chosen;
    setChosen(id);
    onChoose(id).catch((error) => {
      console.error('The colors could not be kept.', error);
      setChosen(before);
    });
  };
  return (
    <fieldset className="border-t pt-6">
      <legend className="float-left mb-2 w-full font-semibold">Colors</legend>
      <div className="clear-both grid grid-cols-2 gap-2">
        {colors.all.map(({ id, name, device, server }) => (
          <label
            key={id}
            className="flex cursor-pointer flex-col gap-1.5 rounded-md border p-2 text-sm hover:bg-accent has-checked:border-foreground has-focus-visible:ring-2"
          >
            <span className="flex items-center gap-2">
              <input
                type="radio"
                name="colors"
                className="accent-foreground"
                checked={id === chosen}
                onChange={() => choose(id)}
              />
              {name}
            </span>
            <span aria-hidden className="flex gap-1.5">
              <Sample color={device[0]}>{deviceWorkspace.label}</Sample>
              <Sample color={server[0]}>Server</Sample>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
};

const Sample = ({ color, children }: { color: string; children: string }) => (
  <span
    className="rounded-md px-2.5 text-[10px] leading-4 font-semibold text-white"
    style={{ backgroundColor: color }}
  >
    {children}
  </span>
);
