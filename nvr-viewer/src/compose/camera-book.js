// The camera book (user-management spec §3.5, §5.1): every camera list read from a recorder is written to
// app.cameras, so grants, share links and limits can point at a camera. It wraps the NVR service's
// listCameras: after a list, the cameras go to the camera repository's seen(). Inside a request that is
// the request's scope; with no request (a recorder that dialled in, the previews scheduler) the
// repository falls back to its system method (src/web/scoped-repos.js BACKGROUND_WRITES).
// The write never delays or fails the list: a failure is logged (its code only).

/**
 * @typedef {{ listCameras: (nvr: { id: string }) => Promise<readonly { cameraNo: number, name?: string }[]> }} CameraLister
 * @typedef {{ seen: (publicId: string, cameras: readonly object[]) => Promise<boolean> }} CameraRepository
 */

/**
 * @template {CameraLister} S
 * @param {S} service
 * @param {{ cameras: CameraRepository, logger?: { warn?: (m: string) => void } }} deps
 * @returns {S & { refreshCameras: (nvr: { id: string }) => Promise<void> }}
 *   refreshCameras: lists and books a recorder's cameras, never throwing (Auto Connect's onSignedIn)
 */
export function withCameraBook(service, { cameras, logger }) {
  if (typeof cameras?.seen !== 'function') throw new TypeError('the camera book needs the camera repository');
  const book = (nvr, list) => {
    Promise.resolve()
      .then(() => cameras.seen(nvr.id, list))
      .catch((err) => logger?.warn?.(`camera book: cameras of ${nvr.id} not noted: ${err?.code ?? err?.name ?? 'error'}`));
  };
  const listCameras = async (nvr) => {
    const list = await service.listCameras(nvr);
    book(nvr, list);
    return list;
  };
  const refreshCameras = async (nvr) => {
    try {
      await listCameras(nvr);
    } catch (err) {
      logger?.warn?.(`camera book: cameras of ${nvr.id} could not be listed: ${err?.code ?? err?.name ?? 'error'}`);
    }
  };
  return Object.freeze({ ...service, listCameras, refreshCameras });
}
