import { ReactNode } from 'react';

import {
  TsuzunowaLogo,
  TsuzunowaWordmark,
} from '@colanode/ui/components/ui/logo';

/** The logo beside what somebody who is not signed in can do. */
export const AuthFrame = ({ children }: { children: ReactNode }) => (
  <div className="w-full flex-1 flex lg:flex-row flex-col items-center justify-center lg:gap-40 gap-20">
    <div className="flex flex-col items-center justify-center bg-background px-6 py-12">
      <div className="flex flex-row items-center gap-3 lg:gap-4">
        <TsuzunowaLogo className="size-[90px] shrink-0 lg:size-[112px]" />
        <div>
          <h1 className="text-[42px] leading-none text-[#063B67] dark:text-[#FBF7F1] lg:text-[52px]">
            <span className="sr-only">Tsuzunowa</span>
            <TsuzunowaWordmark aria-hidden="true" />
          </h1>
          <p className="mt-3 text-lg text-muted-foreground">
            One original. <br /> Many ways to work together.
          </p>
        </div>
      </div>
    </div>

    <div className="w-96 max-w-xl flex flex-col items-center justify-center bg-background">
      {children}
    </div>
  </div>
);
