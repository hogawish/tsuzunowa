import { accountIdSchema } from '@colanode/server/lib/config/administration';

const usage = `Usage:
  node dist/account-case-repair.js <pending-account-id> <active-account-id>
  node dist/account-case-repair.js <pending-account-id> <active-account-id> --apply
  node dist/account-case-repair.js <pending-account-id> <active-account-id> --undo
`;

const run = async () => {
  const [sourceId, targetId, flag, ...extra] = process.argv.slice(2);
  if (sourceId === '--help' && targetId === undefined) {
    process.stdout.write(usage);
    return;
  }
  if (
    !accountIdSchema.safeParse(sourceId).success ||
    !accountIdSchema.safeParse(targetId).success ||
    !sourceId ||
    !targetId ||
    sourceId === targetId ||
    extra.length ||
    (flag !== undefined && flag !== '--apply' && flag !== '--undo')
  ) {
    process.stderr.write(usage);
    process.exitCode = 1;
    return;
  }
  const { database } = await import('@colanode/server/data/database');
  try {
    const { repairCaseVariantAccount } =
      await import('@colanode/server/lib/account-case-repair');
    const result = await repairCaseVariantAccount(
      flag === '--apply' ? 'apply' : flag === '--undo' ? 'undo' : 'preview',
      { sourceId, targetId }
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.status === 'blocked') process.exitCode = 2;
  } finally {
    await database.destroy();
  }
};

void run().catch((error: unknown) => {
  const busy =
    error instanceof Error && 'code' in error && error.code === '55P03';
  process.stderr.write(
    busy
      ? 'Repair stopped because the database is busy. No changes committed.\n'
      : 'Account recovery failed. Check the database connection, schema and permissions before retrying.\n'
  );
  process.exitCode = 1;
});
