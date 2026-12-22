// Contract of the saved-view repository (src/repos, user-management spec §5.2).
import { listContract } from './list-contract.js';

const item = (id, name) => ({ id, name, layout: 4, tiles: [{ nvrId: 'ab12cd34', cameraNo: 1 }, null, null, null] });

/** @param {string} label @param {import('./harness.js').RepoFactory} factory */
export const viewsContract = (label, factory) => listContract(`views, ${label}`, factory, { item });
