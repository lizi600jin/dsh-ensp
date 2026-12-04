/**
 * Public barrel for eNSP Pro automation modules.
 *
 * @module dsh-ensp/pro
 */

export { CookieJar, ProHttpClient, normaliseBaseUrl } from './http.mjs'
export { ProWebSocket, encodeFrame, decodeFrame } from './ws.mjs'
export { ProStompClient, buildStompFrame, parseStompFrame } from './stomp.mjs'
export { ProConsoleStream, openProConsole } from './console.mjs'
export {
  PRO_STATUS,
  DEVICE_READY_STATES,
  DEVICE_ERROR_STATES,
  PRO_MODEL_ALIASES,
  classifyDeviceType,
  isDeviceTypeAvailable,
  resolveProDeviceType,
  buildDeviceInterfaces,
  normaliseInterfaceName,
  resolveDeviceInterface,
  computeProPositions,
  extractDeviceInterfaceNames,
  rewriteScriptInterfaces,
  diagnoseSyntaxMismatch,
  normaliseBashCommand,
} from './models.mjs'
export { EnspProClient, resolveProConfig } from './client.mjs'
export {
  PRO_VERIFY_PRESETS,
  renderProSandboxMermaid,
  buildProVerifyPresetChecks,
  proDoctor,
  proStatus,
  proDeployTopology,
  proStartDevices,
  proStopDevices,
  proApplyConfigs,
  proQueryDevice,
  proWaitForCondition,
  proVerifyLab,
  proBackupConfigs,
  proWriteReport,
  proRunLab,
} from './workflow.mjs'
