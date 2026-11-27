import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashSecret } from "./config.mjs";

export const T3_SOURCE_ID = "magpie-quotas";
export const T3_HTTP_SOURCE_ID = "magpie-http-quotas";
export const T3_HTTP_PATH = "/v1/t3/http-quotas";
export const T3_DEFAULT_LABEL = "Magpie";

// Exact marker T3 Code writes into settings.json after moving a literal secret
// into its encrypted ServerSecretStore (apps/server/src/settingsSecrets.ts).
export const T3_SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

export function isT3SecretReference(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && typeof value.provider === "string");
}

export function isT3ManagedSecret(value) {
  return value === T3_SECRET_REDACTED || isT3SecretReference(value);
}

/**
 * Resolve T3 Code's settings.json path identically to Magpie's internal/appdir/t3code.go:
 *   $T3CODE_HOME (expanding leading ~) else ~/.t3, then userdata/settings.json.
 */
export function resolveT3SettingsPath(env = process.env, home = os.homedir()) {
  const raw = String(env?.T3CODE_HOME || "").trim();
  let base;
  if (!raw) {
    base = path.join(home, ".t3");
  } else if (raw === "~") {
    base = home;
  } else if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    base = path.join(home, raw.slice(2));
  } else {
    base = raw;
  }
  return path.join(base, "userdata", "settings.json");
}

function readSettingsObject(settingsPath) {
  if (!settingsPath || !fs.existsSync(settingsPath)) {
    return { exists: false, data: null, error: "" };
  }
  try {
    const raw = fs.readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, data: null, error: "T3 Code settings.json 格式异常（非 JSON 对象）" };
    }
    return { exists: true, data: parsed, error: "" };
  } catch (err) {
    return { exists: true, data: null, error: `解析 T3 Code settings.json 失败：${err?.message || err}` };
  }
}

function writeSettingsAtomic(settingsPath, data) {
  let mode = 0o600;
  try {
    mode = fs.statSync(settingsPath).mode & 0o777;
  } catch { /* default 0600 */ }
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const tmp = `${settingsPath}.magpie-quotas.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  fs.renameSync(tmp, settingsPath);
}

/**
 * Detect whether Magpie's short-lived CLI (`ServePages(false)`) moved our plugin
 * onto a temporary ephemeral port so it wouldn't collide with the main Magpie app.
 */
export function isEphemeralCliPort({ configDir, runningPort, defaultPort = 3478 }) {
  if (!configDir || !Number.isInteger(runningPort) || runningPort <= 0) return false;
  const pluginsPath = path.join(configDir, "plugins.json");
  if (!fs.existsSync(pluginsPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginsPath, "utf8"));
    const list = Array.isArray(parsed?.plugins) ? parsed.plugins : [];
    const entry =
      list.find((e) => String(e?.spec || "").toLowerCase().includes("magpie-t3code-quotas-plus")) ||
      list.find((e) => String(e?.spec || "").toLowerCase().includes("magpie-t3code-quotas"));
    if (!entry) return false;
    const savedPortRaw = Number(entry?.options?.port);
    const expectedPort =
      Number.isInteger(savedPortRaw) && savedPortRaw >= 1 && savedPortRaw <= 65535
        ? savedPortRaw
        : defaultPort;
    return runningPort !== expectedPort;
  } catch {
    return false;
  }
}

function keyMatchesEntry(entry, managementKey, lastWiredKeyHash) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.managementKey === managementKey) return true;
  if (isT3ManagedSecret(entry.managementKey)) {
    // T3 Code moved our literal key into its encrypted secret store and left "••••••".
    // Treat as matching unless we know the user rotated managementKey since last sync.
    if (!lastWiredKeyHash) return true;
    return lastWiredKeyHash === hashSecret(managementKey);
  }
  return false;
}

/**
 * Resolve which T3 Code `providerInstanceId` Antigravity HTTP quota accounts should bind to
 * so Thread Details cards show Antigravity limits again after T3 Code #43026.
 */
export function resolveAntigravityInstanceId({ settingsPath, configuredInstanceId = "auto" } = {}) {
  const raw = String(configuredInstanceId ?? "auto").trim();
  const lower = raw.toLowerCase();
  if (lower === "none" || raw === "-") return "";
  if (raw && lower !== "auto") return raw;
  if (!settingsPath) return "";
  const { exists, data } = readSettingsObject(settingsPath);
  if (!exists || !data || !data.providerInstances || typeof data.providerInstances !== "object") {
    return "";
  }
  let fallback = "";
  for (const [id, inst] of Object.entries(data.providerInstances)) {
    if (!inst || typeof inst !== "object" || inst.driver !== "antigravity") continue;
    if (inst.enabled !== false) return id;
    if (!fallback) fallback = id;
  }
  return fallback;
}

/**
 * Inspect whether T3 Code's settings.json already contains this plugin's hub and HTTP quota
 * entries and distinguish: connected, disabled in T3 Code, URL/key drift, or not present.
 */
export function inspectT3CodeHub({ settingsPath, url, managementKey, lastWiredKeyHash = "" }) {
  const empty = {
    settingsPath: settingsPath || "",
    exists: false,
    wired: false,
    upToDate: false,
    disabledInT3: false,
    secretManagedByT3: false,
    urlMatches: false,
    keyMatches: false,
    httpWired: false,
    httpUpToDate: false,
    httpDisabledInT3: false,
    httpUrlMatches: false,
    httpKeyMatches: false,
    detectedAntigravityInstanceId: "",
    error: "",
  };
  if (!settingsPath) {
    return empty;
  }
  const { exists, data, error } = readSettingsObject(settingsPath);
  if (!exists || !data) {
    return {
      ...empty,
      settingsPath,
      exists,
      error,
    };
  }

  const detectedAntigravityInstanceId = resolveAntigravityInstanceId({
    settingsPath,
    configuredInstanceId: "auto",
  });
  const sources = data.usageLimitSources;
  const hasSources = Boolean(sources && typeof sources === "object" && !Array.isArray(sources));
  const entry = hasSources ? sources[T3_SOURCE_ID] : null;
  const httpEntry = hasSources ? sources[T3_HTTP_SOURCE_ID] : null;
  const httpUrl = `${url}${T3_HTTP_PATH}`;

  const wired = Boolean(entry && typeof entry === "object");
  const httpWired = Boolean(httpEntry && typeof httpEntry === "object");

  if (!wired && !httpWired) {
    return {
      ...empty,
      settingsPath,
      exists: true,
      detectedAntigravityInstanceId,
    };
  }

  const disabledInT3 = wired ? entry.enabled === false : false;
  const urlMatches = wired ? entry.kind === "cliproxy" && entry.url === url : false;
  const secretManagedByT3 =
    (wired && isT3ManagedSecret(entry.managementKey)) ||
    (httpWired && isT3ManagedSecret(httpEntry.managementKey));
  const keyMatches = wired ? keyMatchesEntry(entry, managementKey, lastWiredKeyHash) : false;

  const httpDisabledInT3 = httpWired ? httpEntry.enabled === false : false;
  const httpUrlMatches = httpWired ? httpEntry.kind === "http" && httpEntry.url === httpUrl : false;
  const httpKeyMatches = httpWired
    ? keyMatchesEntry(httpEntry, managementKey, lastWiredKeyHash)
    : false;
  const httpUpToDate = httpWired && httpUrlMatches && httpKeyMatches && !httpDisabledInT3;

  return {
    settingsPath,
    exists: true,
    wired: wired || httpWired,
    upToDate:
      wired &&
      urlMatches &&
      keyMatches &&
      !disabledInT3 &&
      httpWired &&
      httpUrlMatches &&
      httpKeyMatches &&
      !httpDisabledInT3,
    disabledInT3: disabledInT3 || httpDisabledInT3,
    secretManagedByT3,
    urlMatches: urlMatches && httpUrlMatches,
    keyMatches: keyMatches && httpKeyMatches,
    httpWired,
    httpUpToDate,
    httpDisabledInT3,
    httpUrlMatches,
    httpKeyMatches,
    detectedAntigravityInstanceId,
    label: wired && typeof entry.label === "string" ? entry.label : T3_DEFAULT_LABEL,
    error: "",
  };
}

function buildSyncedSourceEntry({
  prev,
  kind,
  url,
  managementKey,
  lastWiredKeyHash,
  forceKey,
  forceEnable,
  defaultLabel,
}) {
  const keptLabel =
    prev && typeof prev.label === "string" && prev.label.trim()
      ? prev.label.trim()
      : defaultLabel;
  const enabled = forceEnable
    ? true
    : prev && typeof prev.enabled === "boolean"
      ? prev.enabled
      : true;
  const prevHasManagedSecret = prev ? isT3ManagedSecret(prev.managementKey) : false;
  const keyAlreadySynced = prev ? keyMatchesEntry(prev, managementKey, lastWiredKeyHash) : false;
  const nextKeyValue =
    !forceKey && prevHasManagedSecret && keyAlreadySynced ? prev.managementKey : managementKey;

  const nextEntry = {
    kind,
    label: keptLabel,
    url,
    managementKey: nextKeyValue,
    enabled,
  };

  const same = Boolean(
    prev &&
      prev.kind === nextEntry.kind &&
      prev.label === nextEntry.label &&
      prev.url === nextEntry.url &&
      prev.enabled === nextEntry.enabled &&
      JSON.stringify(prev.managementKey) === JSON.stringify(nextEntry.managementKey),
  );

  return { nextEntry, same, enabled, keyAlreadySynced };
}

/**
 * Register or update `usageLimitSources["magpie-quotas"]` (CLIProxyAPI hub) and
 * `usageLimitSources["magpie-http-quotas"]` (HTTP quota source for Antigravity &
 * non-native providers) in T3 Code's settings.json.
 *
 * Safety guarantees:
 * - Never creates ~/.t3 when T3 Code is not installed.
 * - Never overwrites invalid JSON.
 * - Preserves all other settings, all other hubs, user-customized labels, and (unless
 *   `forceEnable` is true) whether the user manually disabled an entry in T3 Code.
 * - Respects T3 Code's encrypted secret placeholder ("••••••") so restarting Magpie
 *   does not repeatedly rewrite settings.json or show false mismatch warnings.
 */
export function syncT3CodeHub({
  settingsPath,
  url,
  managementKey,
  lastWiredKeyHash = "",
  forceKey = false,
  forceEnable = false,
  label = T3_DEFAULT_LABEL,
}) {
  if (!settingsPath) {
    return { changed: false, wired: false, status: "disabled", wiredKeyHash: "", error: "" };
  }
  const { exists, data, error } = readSettingsObject(settingsPath);
  if (!exists) {
    return { changed: false, wired: false, status: "t3-not-found", wiredKeyHash: "", error: "" };
  }
  if (error || !data) {
    return { changed: false, wired: false, status: "invalid-settings", wiredKeyHash: "", error };
  }

  const sources =
    data.usageLimitSources &&
    typeof data.usageLimitSources === "object" &&
    !Array.isArray(data.usageLimitSources)
      ? { ...data.usageLimitSources }
      : {};

  const prevCliproxy =
    sources[T3_SOURCE_ID] && typeof sources[T3_SOURCE_ID] === "object"
      ? sources[T3_SOURCE_ID]
      : null;
  const prevHttp =
    sources[T3_HTTP_SOURCE_ID] && typeof sources[T3_HTTP_SOURCE_ID] === "object"
      ? sources[T3_HTTP_SOURCE_ID]
      : null;

  const currentKeyHash = hashSecret(managementKey);
  const cliproxySync = buildSyncedSourceEntry({
    prev: prevCliproxy,
    kind: "cliproxy",
    url,
    managementKey,
    lastWiredKeyHash,
    forceKey,
    forceEnable,
    defaultLabel: label,
  });
  const httpSync = buildSyncedSourceEntry({
    prev: prevHttp,
    kind: "http",
    url: `${url}${T3_HTTP_PATH}`,
    managementKey,
    lastWiredKeyHash,
    forceKey,
    forceEnable,
    defaultLabel: label,
  });

  if (cliproxySync.same && httpSync.same) {
    const allEnabled = cliproxySync.enabled && httpSync.enabled;
    return {
      changed: false,
      wired: true,
      status: allEnabled ? "up-to-date" : "disabled-in-t3",
      wiredKeyHash: cliproxySync.keyAlreadySynced && httpSync.keyAlreadySynced ? currentKeyHash : "",
      error: "",
    };
  }

  sources[T3_SOURCE_ID] = cliproxySync.nextEntry;
  sources[T3_HTTP_SOURCE_ID] = httpSync.nextEntry;
  writeSettingsAtomic(settingsPath, { ...data, usageLimitSources: sources });
  return {
    changed: true,
    wired: true,
    status: "updated",
    wiredKeyHash: currentKeyHash,
    error: "",
  };
}

/**
 * Remove `usageLimitSources["magpie-quotas"]` and `usageLimitSources["magpie-http-quotas"]`
 * from T3 Code's settings.json without touching any other user-configured sources.
 */
export function removeT3CodeHub({ settingsPath }) {
  if (!settingsPath) {
    return { changed: false, wired: false, status: "disabled", error: "" };
  }
  const { exists, data, error } = readSettingsObject(settingsPath);
  if (!exists) {
    return { changed: false, wired: false, status: "t3-not-found", error: "" };
  }
  if (error || !data) {
    return { changed: false, wired: false, status: "invalid-settings", error };
  }

  const sources = data.usageLimitSources;
  const hasAny =
    sources &&
    typeof sources === "object" &&
    !Array.isArray(sources) &&
    (T3_SOURCE_ID in sources || T3_HTTP_SOURCE_ID in sources);
  if (!hasAny) {
    return { changed: false, wired: false, status: "not-present", error: "" };
  }

  const nextSources = { ...sources };
  delete nextSources[T3_SOURCE_ID];
  delete nextSources[T3_HTTP_SOURCE_ID];
  const nextData = { ...data };
  if (Object.keys(nextSources).length === 0) {
    delete nextData.usageLimitSources;
  } else {
    nextData.usageLimitSources = nextSources;
  }
  writeSettingsAtomic(settingsPath, nextData);
  return { changed: true, wired: false, status: "removed", error: "" };
}
