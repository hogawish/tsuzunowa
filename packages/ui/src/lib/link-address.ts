import { toast } from 'sonner';

export const linkAddressAttribute = 'data-link-address';

/**
 * How a link is drawn when its address is not one the app opens: as text that
 * still carries the address, so it can be read and copied.
 */
export const plainLinkAttributes = (address: unknown) => ({
  [linkAddressAttribute]: String(address ?? ''),
  title: String(address ?? ''),
  class: 'cursor-pointer underline decoration-dotted',
});

export const showLinkAddress = (address: string) => {
  toast('This address cannot be opened from here.', {
    id: 'link-address',
    description: address,
    action: {
      label: 'Copy address',
      onClick: () => {
        navigator.clipboard.writeText(address).catch(() => {
          toast.error('Could not copy the address.');
        });
      },
    },
  });
};
