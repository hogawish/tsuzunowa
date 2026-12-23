import { useDefaultRowsPerPage } from '@colanode/ui/hooks/use-rows-per-page';

/** One table row: a cell of 2rem and the line under it. */
export const TABLE_ROW_HEIGHT = 33;

// The toolbar, column header, reading bars and new-row line around the rows.
const TABLE_CHROME_HEIGHT = 184;

/**
 * Stands in for an embedded database until its view is known. It takes the
 * room a full table would, so the text below does not start under the
 * heading and then get pushed down the page as the rows arrive.
 */
export const DatabaseFrame = ({ name }: { name?: string }) => {
  const rows = useDefaultRowsPerPage();
  return (
    <div
      role="status"
      data-database-frame
      // An export waits for this to go rather than leaving the table out.
      data-export-file-loading
      className="w-full"
      style={{ minHeight: TABLE_CHROME_HEIGHT + rows * TABLE_ROW_HEIGHT }}
    >
      <p className="border-b py-1.5 text-sm text-muted-foreground">
        {name ? `Loading ${name}…` : 'Loading database…'}
      </p>
    </div>
  );
};
