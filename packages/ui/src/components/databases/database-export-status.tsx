// Queries without a visible loading indicator still participate in page
// export. Keep existing content mounted while counts or rows refresh.
export const DatabaseExportStatus = ({
  query,
}: {
  query: {
    isError?: boolean;
    isPending?: boolean;
    isFetching?: boolean;
    isReady?: boolean;
    isLoading?: boolean;
  };
}) => {
  if (query.isError) return <span hidden data-export-database-error />;
  if (
    query.isPending ||
    query.isFetching ||
    query.isLoading ||
    query.isReady === false
  )
    return <span hidden data-export-file-loading />;
  return null;
};
