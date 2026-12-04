/** The trust boundary in two numbers. Root (0) owns custody and physical
 * effects. The storage user owns run storage, provider credentials and the
 * host inference process. The worker identity is issued to every sandboxed
 * process (control, SDK, command, publisher, parser). Sandbox mounts idmap
 * stored `STORAGE_UID` to `WORKER_UID`, so whatever a worker writes is stored
 * as the storage user. */
/** Each identity's primary group has the same number. */
export const STORAGE_UID = 1000;
export const WORKER_UID = 2000;
