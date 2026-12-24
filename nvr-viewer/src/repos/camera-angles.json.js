// Other angles in <data>/camera-angles.json, { "<recorder id>": [[4,13],[16,18]] }: the JSON repository.
import fs from 'node:fs/promises';
import { storedAngles } from '../camera-angles.js';
import { logger as defaultLogger } from '../logger.js';
import { writeJsonAtomic } from './json-file.js';

/** @param {string} file @param {{ logger?: typeof defaultLogger }} [opts] */
export async function createCameraAnglesJson(file, { logger = defaultLogger } = {}) {
  let all = {};
  try {
    all = JSON.parse(await fs.readFile(file, 'utf8')) ?? {};
  } catch (err) {
    // Only a picture beside a recording: a damaged file must not stop the app. It is replaced at the next save.
    if (err?.code !== 'ENOENT') logger.warn(`Other angles could not be read (${err.message}); starting without them.`);
  }
  let writing = Promise.resolve();
  const persist = (update) => {
    const job = async () => { const next = update(all); await writeJsonAtomic(file, next); all = next; };
    const run = writing.then(job, job);
    writing = run.catch(() => undefined);
    return run;
  };
  return Object.freeze({
    /** @param {string} nvrId */
    get: async (nvrId) => storedAngles(Object.hasOwn(all, nvrId) ? all[nvrId] : []),
    set: (nvrId, pairs) => persist((now) => ({ ...now, [nvrId]: pairs })),
    remove: async (nvrId) => { if (Object.hasOwn(all, nvrId)) await persist(({ [nvrId]: _gone, ...rest }) => rest); },
  });
}
