# Huawei eNSP Pro Automation Protocol Reference

This document records the REST and STOMP-over-WebSocket protocol used by `dsh-ensp` (`src/core/pro/*`) to automate Huawei eNSP Pro (standalone offline VM and server deployments) without external dependencies or browser automation.

## 1. Authentication & Session Handling

Standalone offline eNSP Pro builds authenticate passwordlessly via a `GET` redirect:

```http
GET https://<host>:8443/api/login?service=https://<host>:8443
-> 302 Found
   Set-Cookie: csrfToken=<32-hex>; Path=/; Secure; SameSite=Strict
   Set-Cookie: JSESSIONID=<uuid>; Path=/; Secure; HttpOnly; SameSite=Lax
```

- Subsequent requests send the collected `Cookie` header and `X-CSRF-TOKEN: <csrfToken>`.
- Verify session state with `GET /api/getUserInfo` (`code === 0`, `data.userId`).
- Unauthenticated or expired sessions return `{ "code": 50010005, "message": "..." }` (or `50070014`); `EnspProClient` automatically re-authenticates once and retries.
- For deployments requiring credentials, `EnspProClient` falls back to `POST /api/login` with `{ username, password }`.
- Local eNSP Pro VMs use self-signed TLS certificates; `ProHttpClient` and `ProWebSocket` scope `rejectUnauthorized: false` per client (configurable via `ENSP_PRO_INSECURE=0` / `--strict-tls`) without mutating process-global TLS settings.

## 2. REST Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/login?service=<origin>` | Standalone session login |
| `GET` | `/api/getUserInfo` | Current user (`userId`, `username`, `projectId`) |
| `GET` | `/api/keepalive` | Keep session alive |
| `GET` | `/service/ensp/stmVersion` | Backend version (e.g. `V100R003C10SPC101`) |
| `POST` | `/service/ensp/sandbox/getByPage` | List sandboxes (`{ currentPage, pageSize, orderBy, orderDirection, projectId }`) |
| `POST` | `/service/ensp/sandbox/create` | Create sandbox (`{ name, isPublic: 0, maxVms: 100, keepTime: 0, projectId, type: 0 }`) |
| `GET` | `/service/ensp/sandbox/getOneSandbox?sandboxId=<id>` | Full sandbox snapshot (`devices`, `deviceIfs`, `links`, `status`) |
| `POST` | `/service/ensp/sandbox/batchDeleteSandbox` | Delete sandboxes (`{ sandboxIds: [...] }`) |
| `GET` | `/service/ensp/device-type/all?sandboxId=<id>` | Live device catalog including `ifAssembles`, `available`, CPU/RAM, and third-party custom images |
| `GET` | `/service/ensp/device-image/imported-images` | Imported native (`imageType=0`) and third-party (`imageType=1`) images |
| `POST` | `/service/ensp/device/batchCreate` | Create devices (`{ sandboxId, devices: [...] }`) |
| `POST` | `/service/ensp/device/batchDelete` | Delete devices (`{ sandboxId, deviceIds: [...] }`) |
| `POST` | `/service/ensp/device/batchStart` | Start devices (`{ sandboxId, deviceIds: [...] }`) |
| `POST` | `/service/ensp/device/batchStop` | Stop devices (`{ sandboxId, deviceIds: [...] }`) |
| `POST` | `/service/ensp/device/batchReboot` | Reboot devices (`{ sandboxId, deviceIds: [...] }`) |
| `GET` | `/service/ensp/device/getStartedDeviceNum` | Count of running devices on the server |
| `POST` | `/service/ensp/link/create` | Connect two interfaces (`{ sandboxId, leftDeviceId, leftIfId, rightDeviceId, rightIfId, linkTypeId: 1 }`) |
| `POST` | `/service/ensp/link/deleteLink` | Delete link (`{ linkId }`) |
| `GET` | `/service/ensp/device/property/refreshAttrs?deviceId=<id>` | Read PC / endpoint attributes |
| `POST` | `/service/ensp/device/property/updateAttrs?deviceId=<id>` | Update PC / endpoint attributes |

## 3. Device States

| Code | Name | Meaning |
|---|---|---|
| `0` | `STOPPED` | Powered off |
| `1` | `VM_READY` | QEMU VM running and ready |
| `2` | `VM_PENDING_ADD` | QEMU VM starting |
| `3` | `VM_PENDING_ADD_ERROR` | QEMU VM failed to start |
| `4` | `CONTAINER_READY` | Container device running and ready |
| `5` | `CONTAINER_PENDING_ADD_ERROR` | Container/device failed to start |
| `6` | `CONTAINER_PENDING_ADD` | Container starting |
| `15` | `CONFIGURATION_IMPORT_SUCCESS` | Running with imported config |
| `17` | `LOST` | Lost / crashed |

## 4. Console Protocol (STOMP 1.2 over WebSocket / SockJS)

eNSP Pro exposes interactive device consoles through Spring WebSocket + STOMP at `/web.socket`:

- **Transport:** `ProStompClient` connects directly to `wss://<host>:8443/web.socket/websocket` (raw WebSocket STOMP 1.2) with automatic fallback to SockJS framing (`/web.socket/<server>/<session>/websocket`).
- **Session key:** `key = "${sandboxId}/${deviceId}"`
- **Destinations:**
  - Subscribe output: `/user/topic/console/message/${key}` (plain UTF-8 terminal text with ANSI escapes)
  - Subscribe heartbeat: `/user/topic/console/heartbeat/${key}`
  - Open console: `SEND /app/console/connect/${key}`
  - Send keystrokes: `SEND /app/console/message/${key}` (line terminator `\r`)
  - Console heartbeat: `SEND /app/console/heartbeat/${key}` (every 30s)
  - Close console: `SEND /app/console/close/${key}`
- **First-boot console login & VRP8 prompts:**
  - Fresh eNSP Pro devices may present `Please Press ENTER.` followed by `Please configure the login password (8-16)` / `Enter Password:` / `Confirm Password:` or `Username:` / `Password:` / `Change now? [Y/N]:`. `ConsoleSession.prime()` handles these prompts automatically using `auth` (default password `Admin@123`).
  - VRP8 devices (`ENSP-CE`, `ENSP-AR`, `ENSP-LSW`, `ENSP-NE`, `ENSP-USG`) use `[~host]` (clean system view) and `[*host]` (uncommitted candidate changes); `pushConfig` automatically issues `commit` when `autoCommit` is enabled.

## 5. Third-Party Imported Security Images (IPS & AntiDDoS)

Offline eNSP Pro packages frequently ship unavailable native `ENSP-IPS` / `ENSP-DDOS` entries (`available: false`), requiring third-party QCOW2 imports (`CUSTOM-IPS`, `CUSTOM-DDOS`) with:

1. Nested hardware virtualization enabled on the VM host (`/proc/cpuinfo` exposes `vmx`/`svm` and `/dev/kvm` exists; e.g. VMware `vhv.enable = "TRUE"`).
2. Uploaded filename matching the backend whitelist `third-party-image.qcow2` (native packages match `^ensp-(ac|ar|ce|lsw|ne8000|usg-mid|ddos|ips)\.tar\.gz$`).
3. Valid `qemu_vm_config.json` and `available = 1` in the device catalog.

`dsh-ensp` never hardcodes database IDs: `resolveProDeviceType()` inspects the live `/service/ensp/device-type/all` catalog, resolves `IPS` -> `CUSTOM-IPS` and `AntiDDoS` / `DDOS` -> `CUSTOM-DDOS` (always preferring `available === true`), reads interface definitions dynamically from `ifAssembles`, and staggers heavy QEMU device boots via `batchSize`.

## 6. Field Notes & Troubleshooting

- **YunShan OS interface names:** `ENSP-LSW` (`S6700`) and `ENSP-USG` (`USG6306F`) run Huawei YunShan OS and expect short interface names (`GE1/0/1`, `GE0/0/0`) rather than `GigabitEthernet1/0/1`. `proApplyConfigs` probes each live device and rewrites interface names automatically, reporting every change in `rewrites`.
- **`ENSP-CE` vs `ENSP-LSW`:** `ENSP-CE` is a CloudEngine DC switch (`vrp8-dc-switch`) and does not accept campus `vlan batch` / `port link-type` syntax without CE commands (`portswitch` + `commit`). Use `ENSP-LSW` for standard campus switching labs.
- **PC consoles run Linux bash:** `PC-CLIENT`, `PC-SERVER`, and `PC-DUAL` expose a Linux bash console. Use `ifconfig eth0` and `ping -c 4 <ip>` (bare `ping` never exits, and `ipconfig` does not exist). `ConsoleSession` detects bash errors (`command not found`, etc.) and sets `ok: false`.
- **Windows system proxy (`NO_PROXY`):** When manually debugging eNSP Pro from PowerShell (`Invoke-WebRequest`), a configured system HTTP proxy may intercept private VM traffic to `:8443` and return `500`. Set `NO_PROXY=<vm-ip>` (Node's `ProHttpClient` connects directly via `node:https` and is unaffected by Windows IE/system proxy settings).
