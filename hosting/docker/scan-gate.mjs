import { readFileSync } from 'node:fs';

export function blockingVulnerabilities(report) {
  return (report.Results || []).flatMap((result) =>
    (result.Vulnerabilities || [])
      .filter(
        (item) =>
          ['HIGH', 'CRITICAL'].includes(item.Severity) && item.FixedVersion
      )
      .map((item) => ({
        target: result.Target,
        id: item.VulnerabilityID,
        severity: item.Severity,
        package: item.PkgName,
        installed: item.InstalledVersion,
        fixed: item.FixedVersion,
      }))
  );
}
if (process.argv[2]) {
  const blocked = blockingVulnerabilities(
    JSON.parse(readFileSync(process.argv[2], 'utf8'))
  );
  console.log(
    JSON.stringify({ fixableHighCritical: blocked.length, blocked }, null, 2)
  );
  if (blocked.length) process.exitCode = 1;
}
