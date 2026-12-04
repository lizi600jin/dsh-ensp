/**
 * eNSP Pro device catalog, model aliasing, interface resolution, and layout helpers.
 *
 * Bridges `dsh-ensp` canonical model names (Classic blueprints & custom labs)
 * AND third-party imported images (such as `CUSTOM-IPS` and `CUSTOM-DDOS`)
 * onto whatever device templates the live eNSP Pro server advertises.
 *
 * @module dsh-ensp/pro/models
 */

/** eNSP Pro device & topology status codes (extracted from the SPA runtime). */
export const PRO_STATUS = {
  TOPO: {
    CREATING: 0,
    READY: 1,
    CREATE_FAIL: 2,
    DELETE: 3,
    DELETE_FAIL: 4,
    FULL_DELETE_FAIL: 5,
    DELETE_SUCCESS: 6,
    NO_CREATING: 7,
    DELETE_FAIL_TIME: 8,
  },
  DEVICE: {
    STOPPED: 0,
    VM_READY: 1,
    VM_PENDING_ADD: 2,
    VM_PENDING_ADD_ERROR: 3,
    CONTAINER_READY: 4,
    CONTAINER_PENDING_ADD_ERROR: 5,
    CONTAINER_PENDING_ADD: 6,
    DISPLAY_PENDING_DELETING: 7,
    DISPLAY_STOP: 11,
    DISPLAY_STARTING: 12,
    DISPLAY_DELETING: 13,
    DELETE_SUCCESS: 14,
    CONFIGURATION_IMPORT_SUCCESS: 15,
    CONFIGURATION_IMPORT_FAIL: 16,
    LOST: 17,
  },
  SANDBOX_TYPE: {
    NORMAL: 0,
    EXAM_QUESTIONS: 1,
    TEACHER_QUESTIONS: 2,
    TEACHER_ANSWER: 3,
    CLOUD_TEMPLATE: 4,
    CUSTOM_SANDBOX: 5,
  },
}

/** Device states that mean the VM/container is up and accepting console traffic. */
export const DEVICE_READY_STATES = new Set([
  PRO_STATUS.DEVICE.VM_READY,
  PRO_STATUS.DEVICE.CONTAINER_READY,
  PRO_STATUS.DEVICE.CONFIGURATION_IMPORT_SUCCESS,
])

/** Device states that mean boot failed permanently. */
export const DEVICE_ERROR_STATES = new Set([
  PRO_STATUS.DEVICE.VM_PENDING_ADD_ERROR,
  PRO_STATUS.DEVICE.CONTAINER_PENDING_ADD_ERROR,
  PRO_STATUS.DEVICE.CONFIGURATION_IMPORT_FAIL,
  PRO_STATUS.DEVICE.LOST,
])

/**
 * Ordered alias preferences mapping canonical / Classic / shorthand model names
 * to eNSP Pro device type names or displayNames.
 *
 * Lookup matches dynamically against the live server catalog, so offline VMs
 * with third-party imported IPS (`CUSTOM-IPS`) and AntiDDoS (`CUSTOM-DDOS`)
 * resolve automatically without hardcoding DB primary keys.
 */
export const PRO_MODEL_ALIASES = {
  // Switches
  S5700: ['ENSP-LSW', 'LSW', 'S5700', 'CE', 'ENSP-CE', 'CE6800', 'CE12800'],
  S3700: ['ENSP-LSW', 'LSW', 'S3700', 'S5700', 'CE', 'ENSP-CE'],
  LSW: ['ENSP-LSW', 'LSW', 'S5700', 'CE', 'ENSP-CE'],
  CE: ['ENSP-CE', 'CE', 'CE12800', 'CE6800', 'ENSP-LSW', 'LSW'],
  CE6800: ['ENSP-CE', 'CE6800', 'CE', 'ENSP-LSW'],
  CE12800: ['ENSP-CE', 'CE12800', 'CE', 'ENSP-LSW'],

  // Routers
  AR2220: ['ENSP-AR', 'AR', 'AR1000V', 'AR2220', 'ENSP-NE', 'NE8000', 'NE40E'],
  AR2240: ['ENSP-AR', 'AR', 'AR1000V', 'AR2240', 'ENSP-NE', 'NE8000'],
  AR1220: ['ENSP-AR', 'AR', 'AR1000V', 'AR1220', 'ENSP-NE'],
  Router: ['ENSP-AR', 'AR', 'AR1000V', 'ENSP-NE', 'NE8000'],
  AR: ['ENSP-AR', 'AR', 'AR1000V'],
  NE8000: ['ENSP-NE', 'NE8000', 'NE', 'NE40E'],
  NE40E: ['ENSP-NE', 'NE40E', 'NE8000', 'NE'],

  // Firewalls
  USG6000V: ['ENSP-USG', 'USG-MID', 'USG6000V', 'USG', 'FW'],
  USG5500: ['ENSP-USG', 'USG-MID', 'USG6000V', 'USG', 'FW'],
  USG: ['ENSP-USG', 'USG-MID', 'USG6000V', 'USG', 'FW'],
  FW: ['ENSP-USG', 'USG-MID', 'USG6000V', 'USG', 'FW'],

  // Third-party / security appliances (IPS & AntiDDoS)
  IPS: ['CUSTOM-IPS', 'ENSP-IPS', 'IPS', 'NIP6000', 'NIP'],
  'CUSTOM-IPS': ['CUSTOM-IPS', 'ENSP-IPS', 'IPS'],
  NIP6000: ['CUSTOM-IPS', 'ENSP-IPS', 'IPS', 'NIP6000'],
  DDOS: ['CUSTOM-DDOS', 'ENSP-DDOS', 'ANTIDDOS', 'ANTI-DDOS', 'DDOS'],
  AntiDDoS: ['CUSTOM-DDOS', 'ENSP-DDOS', 'ANTIDDOS', 'ANTI-DDOS', 'DDOS'],
  'ANTI-DDOS': ['CUSTOM-DDOS', 'ENSP-DDOS', 'ANTIDDOS', 'ANTI-DDOS', 'DDOS'],
  'CUSTOM-DDOS': ['CUSTOM-DDOS', 'ENSP-DDOS', 'ANTIDDOS', 'DDOS'],

  // Wireless
  AC6005: ['ENSP-AC', 'AC', 'AC6005', 'AC6605'],
  AC: ['ENSP-AC', 'AC', 'AC6005'],
  AP6050: ['ENSP-AP', 'AP', 'AP6050'],
  AP: ['ENSP-AP', 'AP'],
  STA: ['PC-STA', 'ENSP-STA', 'STA'],

  // Endpoints & Cloud
  PC: ['PC-CLIENT', 'PC', 'ENSP-PC', 'HOST', 'CLIENT'],
  Client: ['PC-CLIENT', 'PC', 'ENSP-PC', 'CLIENT'],
  Laptop: ['PC-CLIENT', 'PC-DUAL', 'PC'],
  Server: ['PC-SERVER', 'SERVER', 'ENSP-SERVER', 'PC-CLIENT'],
  'PC-DUAL': ['PC-DUAL', 'PC-CLIENT'],
  Cloud: ['ENSP-CLOUD', 'CLOUD'],
}

/**
 * Inspect a Pro device type record and classify its role, console capability,
 * and whether it runs as a heavy QEMU image (like USG / third-party IPS / AntiDDoS).
 *
 * @param {object} deviceType
 */
export function classifyDeviceType(deviceType) {
  const tokens = [
    deviceType?.name,
    deviceType?.displayName,
    deviceType?.code,
    deviceType?.superDeviceType?.name,
  ]
    .filter(Boolean)
    .join(' ')
    .toUpperCase()

  const isCustom = tokens.includes('CUSTOM') || deviceType?.imageType === 'custom'
  if (tokens.includes('DDOS')) {
    return {
      category: 'antiddos',
      hasConsole: true,
      shell: 'vrp',
      syntaxFamily: 'third-party-antiddos',
      capabilities: ['antiddos', 'ddos-mitigation'],
      interfaceHint: 'GE0/0/0..3 (third-party AntiDDoS)',
      isCustom,
      isHeavyQemu: true,
    }
  }
  if (tokens.includes('IPS') || tokens.includes('NIP')) {
    return {
      category: 'ips',
      hasConsole: true,
      shell: 'vrp',
      syntaxFamily: 'third-party-ips',
      capabilities: ['ips', 'security-inspection'],
      interfaceHint: 'GE0/0/0..3 (third-party IPS)',
      isCustom,
      isHeavyQemu: true,
    }
  }
  if (tokens.includes('USG') || tokens.includes('FIREWALL') || tokens.includes('FW')) {
    return {
      category: 'firewall',
      hasConsole: true,
      shell: 'vrp',
      syntaxFamily: 'yunshan-firewall',
      capabilities: ['firewall-zone', 'security-policy', 'nat', 'ipsec', 'l3-routing'],
      interfaceHint: 'GE0/0/0..9 (YunShan OS short GE names)',
      isCustom,
      isHeavyQemu: true,
    }
  }
  if (tokens.includes('NE8000') || tokens.includes('ENSP-NE') || /\bNE\b/.test(tokens)) {
    return {
      category: 'router',
      hasConsole: true,
      shell: 'vrp',
      syntaxFamily: 'vrp8-router',
      capabilities: ['l3-routing', 'ospf', 'bgp', 'isis', 'mpls', 'commit-candidate'],
      interfaceHint: 'GE0/7/0..9 (VRP8 commit required)',
      isCustom,
      isHeavyQemu: true,
    }
  }
  if (tokens.includes('ENSP-CE') || /\bCE\b/.test(tokens)) {
    return {
      category: 'switch',
      hasConsole: true,
      shell: 'vrp',
      syntaxFamily: 'vrp8-dc-switch',
      capabilities: ['dc-switch', 'portswitch', 'commit-candidate', 'vxlan', 'evpn'],
      interfaceHint: 'GE1/0/1..10 (CloudEngine DC syntax; use ENSP-LSW for campus vlan batch / port link-type)',
      isCustom,
      isHeavyQemu: true,
    }
  }
  if (tokens.includes('LSW') || tokens.includes('SWITCH') || tokens.includes('S5700') || tokens.includes('S3700')) {
    return {
      category: 'switch',
      hasConsole: true,
      shell: 'vrp',
      syntaxFamily: 'yunshan-campus-switch',
      capabilities: ['l2-vlan', 'vlan-batch', 'port-link-type', 'vlanif-l3', 'stp', 'eth-trunk'],
      interfaceHint: 'GE1/0/1..10 (YunShan OS short GE names; supports vlan batch & port link-type)',
      isCustom,
      isHeavyQemu: false,
    }
  }
  if (tokens.includes('AR') || tokens.includes('ROUTER')) {
    return {
      category: 'router',
      hasConsole: true,
      shell: 'vrp',
      syntaxFamily: 'vrp8-router',
      capabilities: ['l3-routing', 'ospf', 'bgp', 'isis', 'nat', 'acl', 'dhcp'],
      interfaceHint: 'GE0/0/0..9',
      isCustom,
      isHeavyQemu: false,
    }
  }
  if (tokens.includes('AC')) {
    return {
      category: 'ac',
      hasConsole: true,
      shell: 'vrp',
      syntaxFamily: 'vrp-wlan-ac',
      capabilities: ['wlan', 'capwap', 'vlan', 'dhcp'],
      interfaceHint: 'GE0/0/1..10',
      isCustom,
      isHeavyQemu: false,
    }
  }
  if (tokens.includes('STA')) {
    return {
      category: 'wireless',
      hasConsole: false,
      shell: null,
      syntaxFamily: 'wireless-sta',
      capabilities: ['wlan-client'],
      interfaceHint: 'Wlan1/0/0',
      isCustom,
      isHeavyQemu: false,
    }
  }
  if (tokens.includes('SERVER')) {
    return {
      category: 'server',
      hasConsole: true,
      shell: 'bash',
      syntaxFamily: 'linux-bash',
      capabilities: ['linux-shell', 'ifconfig', 'ping'],
      interfaceHint: 'Linux eth0 (use ifconfig eth0 & ping -c 4 <ip>; ipconfig is unavailable)',
      isCustom,
      isHeavyQemu: false,
    }
  }
  if (tokens.includes('PC') || tokens.includes('HOST') || tokens.includes('CLIENT')) {
    return {
      category: 'pc',
      hasConsole: true,
      shell: 'bash',
      syntaxFamily: 'linux-bash',
      capabilities: ['linux-shell', 'ifconfig', 'ping'],
      interfaceHint: 'Linux eth0 (use ifconfig eth0 & ping -c 4 <ip>; ipconfig is unavailable)',
      isCustom,
      isHeavyQemu: false,
    }
  }
  if (tokens.includes('CLOUD')) {
    return {
      category: 'cloud',
      hasConsole: false,
      shell: null,
      syntaxFamily: 'cloud-bridge',
      capabilities: ['host-bridge'],
      interfaceHint: 'Eth',
      isCustom,
      isHeavyQemu: false,
    }
  }
  if (tokens.includes('AP')) {
    return {
      category: 'wireless',
      hasConsole: true,
      shell: 'vrp',
      syntaxFamily: 'vrp-wlan-ap',
      capabilities: ['wlan-ap'],
      interfaceHint: 'MultiGE0/0/0, Wlan0/0/1',
      isCustom,
      isHeavyQemu: false,
    }
  }
  return {
    category: 'other',
    hasConsole: true,
    shell: 'vrp',
    syntaxFamily: 'generic-vrp',
    capabilities: [],
    interfaceHint: '',
    isCustom,
    isHeavyQemu: isCustom,
  }
}

/**
 * Check whether an eNSP Pro device type is marked available / draggable.
 * @param {object} dt
 */
export function isDeviceTypeAvailable(dt) {
  if (!dt) return false
  if (dt.available === undefined || dt.available === null) return true
  return dt.available === true || dt.available === 1 || dt.available === '1'
}

/**
 * Resolve a requested model name (or numeric deviceTypeId) against the live
 * device-type catalog returned by `/service/ensp/device-type/all`.
 *
 * @param {string|number} requested
 * @param {Array<object>} catalog
 * @returns {object} matching deviceType record from `catalog`
 */
export function resolveProDeviceType(requested, catalog = []) {
  if (!Array.isArray(catalog) || !catalog.length) {
    throw new Error(`eNSP Pro device catalog is empty; cannot resolve model "${requested}"`)
  }

  // 1. Numeric ID match
  if (typeof requested === 'number' || /^\d+$/.test(String(requested).trim())) {
    const numId = Number(requested)
    const exactId = catalog.find((d) => Number(d.id) === numId)
    if (exactId) {
      if (!isDeviceTypeAvailable(exactId)) {
        throw new Error(`device type id=${numId} (${exactId.name || exactId.displayName}) is not available (available=0)`)
      }
      return exactId
    }
  }

  const raw = String(requested ?? '').trim()
  const norm = (s) => String(s ?? '').trim().toUpperCase()
  const key = norm(raw)

  const candidates = [
    key,
    ...(PRO_MODEL_ALIASES[raw] ?? PRO_MODEL_ALIASES[key] ?? []),
  ].map(norm)

  const matchFields = (dt) => [norm(dt.name), norm(dt.displayName), norm(dt.code)].filter(Boolean)

  // Prefer exact matches among available types, then substring matches among available types.
  let unavailableHit = null
  for (const cand of candidates) {
    const exactAvail = catalog.find((dt) => isDeviceTypeAvailable(dt) && matchFields(dt).includes(cand))
    if (exactAvail) return exactAvail
    if (!unavailableHit) {
      unavailableHit = catalog.find((dt) => matchFields(dt).includes(cand)) || null
    }
  }

  for (const cand of candidates) {
    const partialAvail = catalog.find(
      (dt) =>
        isDeviceTypeAvailable(dt) &&
        matchFields(dt).some((f) => f.includes(cand) || (f.length >= 2 && cand.includes(f))),
    )
    if (partialAvail) return partialAvail
  }

  if (unavailableHit) {
    throw new Error(
      `eNSP Pro model "${raw}" matched "${unavailableHit.name || unavailableHit.displayName}" (id=${unavailableHit.id}), ` +
        'but it is not available (available=0). Import/enable its image first.',
    )
  }

  const availNames = catalog
    .filter(isDeviceTypeAvailable)
    .map((d) => `${d.name || d.displayName}(id=${d.id})`)
    .join(', ')
  throw new Error(`unknown eNSP Pro model "${raw}"; available on server: ${availNames || '(none)'}`)
}

/**
 * Compute the exact interface list eNSP Pro expects in `batchCreate` for a deviceType.
 * Mirrors the frontend `getNewDeviceData` / `getDeviceInterfaceName` logic.
 *
 * @param {object} deviceType
 * @returns {Array<{name: string, ifType: object, serialId: number}>}
 */
export function buildDeviceInterfaces(deviceType) {
  const assembles = [...(deviceType?.ifAssembles ?? [])].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
  const list = []
  let serialId = 0
  for (const o of assembles) {
    const count = Number(o.ifNumber ?? 0)
    const start = Number(o.ifPortStart ?? 0)
    const typeName = o.ifType?.name ?? o.ifTypeName ?? 'GE'
    for (let h = 0; h < count; h += 1) {
      const portNum = start + h
      const name =
        o.ifClassId === null || o.ifClassId === undefined
          ? `${typeName}${o.ifSlotId}/${o.ifPicId}/${portNum}`
          : `${typeName}${o.ifClassId}/${o.ifSlotId}/${o.ifPicId}/${portNum}`
      list.push({ name, ifType: o.ifType, serialId })
      serialId += 1
    }
  }
  return list
}

/**
 * Normalise a VRP or Pro interface name for fuzzy matching.
 * e.g. `GigabitEthernet0/0/1` -> `ge0/0/1`, `Ethernet0/0/1` -> `eth0/0/1`, `10GE1/0/0` -> `10ge1/0/0`.
 */
export function normaliseInterfaceName(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/^gigabitethernet\s*/i, 'ge')
    .replace(/^xgigabitethernet\s*/i, 'xge')
    .replace(/^100ge\s*/i, '100ge')
    .replace(/^40ge\s*/i, '40ge')
    .replace(/^25ge\s*/i, '25ge')
    .replace(/^10ge\s*/i, '10ge')
    .replace(/^fastethernet\s*/i, 'fe')
    .replace(/^ethernet\s*/i, 'eth')
    .replace(/^serial\s*/i, 's')
    .replace(/^meth\s*/i, 'meth')
    .replace(/\s+/g, '')
}

/** Extract trailing numeric tuple `[a, b, c]` from an interface name, if any. */
function portTuple(name) {
  const m = String(name ?? '').match(/(\d+(?:\/\d+)*)$/)
  return m ? m[1] : null
}

/**
 * Resolve a requested interface name on a created Pro device (which owns `deviceIfs` with `id`s).
 *
 * Matching order:
 * 1. `"auto"` -> first unused non-management interface
 * 2. Exact case-insensitive name match
 * 3. Normalised prefix+tuple match (`GigabitEthernet0/0/1` <-> `GE0/0/1`)
 * 4. Same slot/port numeric tuple (`0/0/1` <-> `GE0/0/1` or `Eth0/0/1`)
 * 5. Last-number ordinal match among non-management interfaces (e.g. Classic `GE0/0/0` -> Pro `GE1/0/0` or `Eth0/0/0`)
 *
 * @param {object} device - device returned by `getSandbox`
 * @param {string} requestedPort
 * @param {Set<number>} [usedIfIds]
 */
export function resolveDeviceInterface(device, requestedPort, usedIfIds = new Set()) {
  const ifs = [...(device?.deviceIfs ?? [])].sort((a, b) => (a.serialId ?? a.id ?? 0) - (b.serialId ?? b.id ?? 0))
  if (!ifs.length) {
    throw new Error(`device "${device?.name}" has no interfaces in eNSP Pro`)
  }

  const unused = ifs.filter((i) => !usedIfIds.has(i.id))
  const nonMgmtUnused = unused.filter((i) => !/^(?:meth|mgmt|manage|console)/i.test(i.name || ''))
  const pool = nonMgmtUnused.length ? nonMgmtUnused : unused

  const raw = String(requestedPort ?? 'auto').trim()
  if (!raw || raw.toLowerCase() === 'auto') {
    if (!pool.length) throw new Error(`device "${device.name}" has no free interfaces left`)
    return pool[0]
  }

  const lower = raw.toLowerCase()
  const exact = ifs.find((i) => String(i.name || '').toLowerCase() === lower)
  if (exact) {
    if (usedIfIds.has(exact.id)) {
      throw new Error(`interface ${exact.name} on "${device.name}" is already linked`)
    }
    return exact
  }

  const targetNorm = normaliseInterfaceName(raw)
  const normHit = pool.find((i) => normaliseInterfaceName(i.name) === targetNorm)
  if (normHit) return normHit

  const tuple = portTuple(raw)
  if (tuple) {
    const tupleHit = pool.find((i) => portTuple(i.name) === tuple)
    if (tupleHit) return tupleHit

    // Cross-family / cross-slot fallback (e.g. Classic S5700 GE0/0/1 -> Pro CE GE1/0/0 or PC Eth0/0/1 -> eth0)
    const parts = tuple.split('/').map(Number)
    const lastNum = parts[parts.length - 1]
    const byLast = pool.find((i) => {
      const p = portTuple(i.name)
      if (!p) return false
      const segs = p.split('/').map(Number)
      return segs[segs.length - 1] === lastNum
    })
    if (byLast) return byLast
  }

  // Last resort: if device only has 1 unused interface (typical for PC/Server), bind it.
  if (pool.length === 1) return pool[0]

  const avail = pool.map((i) => i.name).join(', ')
  throw new Error(`cannot match interface "${raw}" on "${device.name}"; available: ${avail || '(none)'}`)
}

/**
 * Convert device `{x, y}` coordinates (either Classic pixels or normalized `[-0.5, 0.5]`)
 * into eNSP Pro's normalized canvas coordinates centered around `(0, 0)`.
 *
 * @param {Array<{name: string, x?: number, y?: number}>} devices
 * @returns {Map<string, {positionX: number, positionY: number}>}
 */
export function computeProPositions(devices = []) {
  const out = new Map()
  if (!devices.length) return out

  const hasExplicit = devices.every(
    (d) => typeof d.x === 'number' && typeof d.y === 'number' && Number.isFinite(d.x) && Number.isFinite(d.y),
  )

  if (hasExplicit) {
    const alreadyNormalized = devices.every((d) => Math.abs(d.x) <= 0.6 && Math.abs(d.y) <= 0.6)
    if (alreadyNormalized) {
      for (const d of devices) {
        out.set(d.name, { positionX: Number(d.x.toFixed(4)), positionY: Number(d.y.toFixed(4)) })
      }
      return out
    }
    const xs = devices.map((d) => d.x)
    const ys = devices.map((d) => d.y)
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    const spanX = Math.max(maxX - minX, 400)
    const spanY = Math.max(maxY - minY, 300)
    const midX = (minX + maxX) / 2
    const midY = (minY + maxY) / 2
    for (const d of devices) {
      const px = ((d.x - midX) / spanX) * 0.65
      const py = ((d.y - midY) / spanY) * 0.55
      out.set(d.name, {
        positionX: Number(Math.max(-0.42, Math.min(0.42, px)).toFixed(4)),
        positionY: Number(Math.max(-0.38, Math.min(0.38, py)).toFixed(4)),
      })
    }
    return out
  }

  // Deterministic grid layout
  const cols = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(devices.length))))
  const rows = Math.ceil(devices.length / cols)
  devices.forEach((d, idx) => {
    const col = idx % cols
    const row = Math.floor(idx / cols)
    const px = cols === 1 ? 0 : -0.32 + (col / (cols - 1)) * 0.64
    const py = rows === 1 ? 0 : -0.26 + (row / (rows - 1)) * 0.52
    out.set(d.name, { positionX: Number(px.toFixed(4)), positionY: Number(py.toFixed(4)) })
  })
  return out
}

/**
 * Extract real interface names accepted by a live eNSP Pro device from
 * `display current-configuration | include interface` or
 * `display interface brief` / `display ip interface brief` output.
 *
 * @param {string} cliOutput
 * @returns {string[]} deduplicated interface names in discovery order
 */
export function extractDeviceInterfaceNames(cliOutput) {
  const found = []
  const seen = new Set()
  const add = (name) => {
    const clean = String(name ?? '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    found.push(clean)
  }

  for (const rawLine of String(cliOutput ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    // Match `interface GE1/0/1` from `display current-configuration | include interface`
    const cfgMatch = /^interface\s+((?:GigabitEthernet|XGigabitEthernet|100GE|40GE|25GE|10GE|FastEthernet|Ethernet|MultiGE|MEth|GE|XGE|Eth|Serial|Vlanif|LoopBack|Eth-Trunk|Tunnel|NULL)\S*)/i.exec(
      line,
    )
    if (cfgMatch) {
      add(cfgMatch[1])
      continue
    }
    // Match leading interface column from `display [ip] interface brief`
    const tblMatch = /^((?:GigabitEthernet|XGigabitEthernet|100GE|40GE|25GE|10GE|FastEthernet|Ethernet|MultiGE|MEth|GE|XGE|Eth|Serial)\d+(?:\/\d+)+(?:[.:]\d+)?)\b/i.exec(
      line,
    )
    if (tblMatch) add(tblMatch[1])
  }
  return found
}

/** Interface token regex for rewriting long/short physical interface names in VRP scripts. */
const PHYSICAL_IF_TOKEN_RE =
  /\b((?:GigabitEthernet|XGigabitEthernet|FastEthernet|Ethernet|100GE|40GE|25GE|10GE|MultiGE|MEth|GE|XGE|Eth|Serial)\s*\d+(?:\/\d+)+)(\.\d+)?\b/gi

/**
 * Rewrite physical interface names inside a configuration script to match the
 * exact spelling accepted by the live device (e.g., YunShan OS expects
 * `GE1/0/1` instead of classic VRP `GigabitEthernet1/0/1`).
 *
 * Never mutates `Vlanif*`, `LoopBack*`, `Eth-Trunk*`, `Tunnel*`, or `NULL*`.
 * Returns every rewrite explicitly so callers can report what changed.
 *
 * @param {string} script
 * @param {string[]} realInterfaces - discovered from the live device
 * @param {{osHint?: string}} [options]
 * @returns {{script: string, rewrites: Array<{line: number, from: string, to: string, note: string}>}}
 */
export function rewriteScriptInterfaces(script, realInterfaces = [], { osHint = 'device' } = {}) {
  const text = String(script ?? '')
  if (!realInterfaces.length) return { script: text, rewrites: [] }

  const canonicalByNorm = new Map()
  for (const real of realInterfaces) {
    // Strip subinterface suffix if present for base-interface lookup
    const base = String(real).replace(/\.\d+$/, '')
    const key = normaliseInterfaceName(base)
    if (key && !canonicalByNorm.has(key)) canonicalByNorm.set(key, base)
  }

  const rewrites = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const outLines = lines.map((line, idx) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('!') || trimmed.startsWith('#')) return line
    // Only rewrite lines that reference interfaces as CLI arguments
    if (!/\b(?:interface|trunkport|port|undo\s+interface|source-interface)\b/i.test(trimmed)) return line

    return line.replace(PHYSICAL_IF_TOKEN_RE, (full, baseToken, subIf = '') => {
      const compactFrom = baseToken.replace(/\s+/g, '')
      const targetBase = canonicalByNorm.get(normaliseInterfaceName(compactFrom))
      if (!targetBase) return full
      const targetFull = `${targetBase}${subIf}`
      if (targetFull === full) return full
      rewrites.push({
        line: idx + 1,
        from: full,
        to: targetFull,
        note: `rewrote ${full} to ${targetFull} (${osHint})`,
      })
      return targetFull
    })
  })

  return { script: outLines.join('\n'), rewrites }
}

/**
 * Detect common eNSP Pro model / syntax mismatches (e.g. pushing campus LSW
 * commands like `vlan batch` or `port link-type` onto CloudEngine `ENSP-CE`)
 * and return an actionable diagnostic hint, or null if not applicable.
 */
export function diagnoseSyntaxMismatch(deviceType, failedCommand, errorOutput) {
  const cls = classifyDeviceType(deviceType)
  const cmd = String(failedCommand ?? '').trim()
  const err = String(errorOutput ?? '')
  if (
    cls.syntaxFamily === 'vrp8-dc-switch' &&
    /^(?:vlan\s+batch|port\s+link-type|port\s+default\s+vlan|port\s+trunk)/i.test(cmd)
  ) {
    return (
      `Hint: ${deviceType?.name || 'ENSP-CE'} uses CloudEngine DC syntax (vrp8-dc-switch), which differs from campus LSW. ` +
      'Use ENSP-LSW for campus commands (`vlan batch`, `port link-type`), or run `portswitch` + CE syntax with `commit`.'
    )
  }
  if (
    cls.syntaxFamily === 'yunshan-campus-switch' ||
    cls.syntaxFamily === 'yunshan-firewall'
  ) {
    if (/\bGigabitEthernet\d/i.test(cmd) && /Wrong parameter|Unrecognized command/i.test(err)) {
      return `Hint: ${deviceType?.name || 'YunShan OS'} expects short interface names (e.g. GE1/0/1 or GE0/0/0) instead of GigabitEthernet.`
    }
  }
  if (cls.shell === 'bash' && /\b(?:ipconfig|display|system-view)\b/i.test(cmd)) {
    return 'Hint: eNSP Pro PC/Server runs Linux bash — use `ifconfig eth0` and `ping -c 4 <ip>` instead of Windows `ipconfig` or VRP commands.'
  }
  return null
}

/**
 * Guard bare Linux `ping <target>` commands without `-c <count>` so bash PC
 * consoles do not hang indefinitely waiting for Ctrl-C.
 *
 * @param {string} command
 * @returns {{command: string, rewritten: boolean, note: string|null}}
 */
export function normaliseBashCommand(command) {
  const trimmed = String(command ?? '').trim()
  if (/^ping\s+(?!.*(?:-c\s*\d|--count))/i.test(trimmed)) {
    const rewritten = trimmed.replace(/^ping\s+/i, 'ping -c 4 ')
    return {
      command: rewritten,
      rewritten: true,
      note: `rewrote "${trimmed}" to "${rewritten}" (Linux ping runs forever without -c)`,
    }
  }
  return { command: trimmed, rewritten: false, note: null }
}
