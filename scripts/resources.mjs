import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { resourceStatus, sampleResources } from '../tools/resource-guard.mjs';

export async function checkResources({ read = sampleResources } = {}) {
  return resourceStatus(await read(), 'start');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await checkResources();
  console.log(JSON.stringify(result, null, 2));
  if (!result.allowed) process.exitCode = 1;
}
