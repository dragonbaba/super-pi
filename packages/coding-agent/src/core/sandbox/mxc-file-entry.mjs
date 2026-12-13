// Fixed CLI entry. Parse the actual request once; imports never execute requests.
import fs from 'node:fs';
import { runFileWorker } from './mxc-file-worker.mjs';
import { runFileMutationRequest } from './mxc-file-mutation-worker.mjs';
import { runFileObservationRequest } from './mxc-file-observation-worker.mjs';
import { FILE_RPC_REQUEST_BYTES } from '../files/file-operation-limits.mjs';
import { boundedReason } from '../files/file-tree-core.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readLocalMedia } from '../../utils/local-media.mjs';
let request;
try {
  const file = process.argv[2];
  if (fs.statSync(file).size > FILE_RPC_REQUEST_BYTES) throw new Error('Request exceeds its actual byte budget');
  const serialized = fs.readFileSync(file, 'utf8'); request = JSON.parse(serialized);
  if (request?.rpc === 'file-mutation-v3') process.stdout.write(await runFileMutationRequest(request, serialized));
  else if (request?.rpc === 'file-observation-v1') process.stdout.write(await runFileObservationRequest(request, serialized));
  else if (request.operation === 'read_media') {
    const { id, workspaces, input, exchange } = request;
    const root = workspaces[input.workspaceIndex ?? 0];
    if (typeof root !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new Error('Invalid media request');
    const { info, artifact } = await readLocalMedia(path.resolve(root, input.path), input, input.limits, undefined, root, workspaces);
    const media = { info };
    if (artifact) {
      media.artifact = { name: id + '-0.bin', bytes: artifact.length, sha256: createHash('sha256').update(artifact).digest('hex') };
      fs.writeFileSync(path.join(exchange, media.artifact.name), artifact, { flag: 'wx' });
    }
    process.stdout.write(JSON.stringify({ id, ok: true, text: 'Media read', media }));
  } else runFileWorker(request);
} catch (error) {
  // A fatal observation/cleanup failure after an execute dispatch never claims
  // no effects. The host also rejects this unpaired reply as transport loss.
  process.stdout.write(JSON.stringify({ id: request?.operation === 'read_media' ? request.id : undefined, ok: false, phase: 'request', noEffects: request?.rpc !== 'file-mutation-v3' || request?.phase !== 'execute',
    error: boundedReason(error instanceof Error ? error.message : String(error)) }));
  process.exitCode = 1;
}
