/**
 * Local DSH adapter.
 *
 * The Dot agent/service lives in cloud/. DSH still loads this package as the
 * local UI integration, so the host half currently re-exports the cloud service
 * entry. Once the cloud service runs independently, this file becomes the thin
 * HTTP bridge to the service API.
 */

export { apply, checkPresence, inject } from '../../../../cloud/service/index.js'
