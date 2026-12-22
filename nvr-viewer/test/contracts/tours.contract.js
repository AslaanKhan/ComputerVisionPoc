// Contract of the wall-tour repository (src/repos, user-management spec §5.2).
import { listContract } from './list-contract.js';

const item = (id, name) => ({ id, name, secs: 10, skipOffline: true, steps: [{ kind: 'view', id: 'all' }] });

/** @param {string} label @param {import('./harness.js').RepoFactory} factory */
export const toursContract = (label, factory) => listContract(`tours, ${label}`, factory, { item });
