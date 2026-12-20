import { VisuallyHidden } from '@radix-ui/react-visually-hidden';
import { useLocation } from '@tanstack/react-router';
import { Menu, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Sidebar } from '@colanode/ui/components/layouts/sidebars/sidebar';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from '@colanode/ui/components/ui/sheet';

export const SidebarMobile = () => {
  const location = useLocation();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <VisuallyHidden>
        <SheetTitle>Sidebar</SheetTitle>
        <SheetDescription>
          Tsuzunowa sidebar for mobile devices
        </SheetDescription>
      </VisuallyHidden>
      <SheetTrigger asChild>
        <button className="px-2 outline-none" aria-label="Open sidebar">
          <Menu className="size-4 text-muted-foreground" />
        </button>
      </SheetTrigger>
      <SheetContent
        side="left"
        className="w-[90%] max-w-sm p-0 border-0"
        showCloseButton={false}
        aria-describedby="mobile-sidebar-description"
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('a[href]')) {
            setOpen(false);
          }
        }}
      >
        <Sidebar />
        <SheetClose asChild>
          <button
            type="button"
            className="absolute bottom-3 right-3 z-10 rounded-md border bg-background p-2 shadow-sm"
            aria-label="Close sidebar"
          >
            <X className="size-4" />
          </button>
        </SheetClose>
      </SheetContent>
    </Sheet>
  );
};
