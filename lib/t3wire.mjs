import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashSecret } from "./config.mjs";

export const T3_SOURCE_ID = "magpie-quotas";
export const T3_ANTIGRAVITY_HTTP_SOURCE_ID = "magpie-antigravity-quotas";
export const T3_ANTIGRAVITY_HTTP_PATH = "/v1/t3/antigravity-quotas";
export const T3_ANTIGRAVITY_LABEL = "Antigravity";
export const T3_HTTP_SOURCE_ID = "magpie-http-quotas";
export const T3_HTTP_PATH = "/v1/t3/http-quotas";
export const T3_DEFAULT_LABEL = "Magpie";

// Exact marker T3 Code writes into settings.json after moving a literal secret
// into its encrypted ServerSecretStore (apps/server/src/settingsSecrets.ts).
export const T3_SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

const GENERIC_INSTANCE_TOKENS = new Set([
  "antigravity",
  "agy",
  "bridge",
  "cli",
  "google",
  "account",
  "accounts",
  "default",
  "from",
  "ram",
  "pro",
  "ultra",
  "plus",
  "max",
  "team",
  "free",
  "gmail",
  "com",
  "net",
  "org",
  "cn",
  "io",
]);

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
 * List all Antigravity `providerInstances` configured in T3 Code's settings.json,
 * with enabled instances sorted first.
 */
export function listAntigravityInstances({ settingsPath } = {}) {
  if (!settingsPath) return [];
  const { exists, data } = readSettingsObject(settingsPath);
  if (!exists || !data || !data.providerInstances || typeof data.providerInstances !== "object") {
    return [];
  }
  const enabled = [];
  const disabled = [];
  for (const [id, inst] of Object.entries(data.providerInstances)) {
    if (!inst || typeof inst !== "object" || inst.driver !== "antigravity") continue;
    const entry = {
      id,
      displayName: typeof inst.displayName === "string" && inst.displayName.trim() ? inst.displayName.trim() : id,
      enabled: inst.enabled !== false,
    };
    if (entry.enabled) enabled.push(entry);
    else disabled.push(entry);
  }
  return [...enabled, ...disabled];
}

function extractTokens(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !GENERIC_INSTANCE_TOKENS.has(t) && !/^\d+$/.test(t));
}

function extractAccountMatchTokens(item) {
  const primary = [];
  const secondary = [];
  const pushFrom = (raw) => {
    const s = String(raw || "").trim();
    if (!s) return;
    const at = s.indexOf("@");
    if (at > 0) {
      primary.push(...extractTokens(s.slice(0, at)));
      secondary.push(...extractTokens(s.slice(at + 1)));
    } else {
      primary.push(...extractTokens(s));
    }
  };
  pushFrom(item?.quota?.user);
  pushFrom(item?.quota?.alias);
  pushFrom(item?.displayLabel);
  return {
    primary: [...new Set(primary)],
    secondary: [...new Set(secondary)],
  };
}

function instanceMatchesToken(inst, token) {
  // Prefer custom displayName alone when set: T3 Code keeps the initial `instanceId`
  // slug forever even after the user renames the instance or logs into a different account.
  const customName =
    typeof inst.displayName === "string" && inst.displayName.trim() && inst.displayName !== inst.id
      ? inst.displayName.trim()
      : inst.id;
  const haystack = String(customName || "").toLowerCase();
  const parts = haystack.split(/[^a-z0-9]+/).filter(Boolean);
  if (parts.includes(token)) return true;
  if (token.length >= 4 && haystack.includes(token)) return true;
  return false;
}

/**
 * Resolve which T3 Code `providerInstanceId` a specific Antigravity quota account should bind to
 * for Thread Details sidebar bars:
 * 1. Explicit per-account override in `instanceMap` (`"none"` unbinds; `<instanceId>` binds).
 * 2. Explicit global `configuredInstanceId` (`"none"` unbinds; `<instanceId>` binds).
 * 3. `"auto"`:
 *    - When T3 Code has exactly 1 enabled Antigravity instance, bind to it automatically.
 *    - When T3 Code has 2+ enabled Antigravity instances, match account tokens against each
 *      enabled instance's `id` and `displayName` (e.g. `outlook` -> `antigravity_agy_outlook`),
 *      leaving ambiguous accounts unbound instead of lumping all accounts onto one instance.
 */
export function resolveAccountAntigravityInstanceId({
  item,
  instances = [],
  configuredInstanceId = "auto",
  instanceMap = {},
} = {}) {
  const map = instanceMap && typeof instanceMap === "object" ? instanceMap : {};
  const candidateKeys = [
    ...(item?.key ? [item.key] : []),
    ...(Array.isArray(item?.memberKeys) ? item.memberKeys : []),
  ];
  const explicitChoices = [];
  for (const k of candidateKeys) {
    const v = typeof map[k] === "string" ? map[k].trim() : "";
    if (!v || v.toLowerCase() === "auto") continue;
    explicitChoices.push(v);
  }
  if (explicitChoices.length > 0) {
    const unique = [...new Set(explicitChoices)];
    if (unique.length === 1) {
      const chosen = unique[0];
      return chosen.toLowerCase() === "none" || chosen === "-" ? "" : chosen;
    }
    return "";
  }

  const rawGlobal = String(configuredInstanceId ?? "auto").trim();
  const lowerGlobal = rawGlobal.toLowerCase();
  if (lowerGlobal === "none" || rawGlobal === "-") return "";
  if (rawGlobal && lowerGlobal !== "auto") return rawGlobal;

  const list = Array.isArray(instances) ? instances : [];
  const enabled = list.filter((i) => i && i.enabled !== false);
  const pool = enabled.length > 0 ? enabled : list;
  if (pool.length === 0) return "";
  if (pool.length === 1) return pool[0].id;

  const { primary, secondary } = extractAccountMatchTokens(item);
  for (const tokens of [primary, secondary]) {
    if (tokens.length === 0) continue;
    const matched = pool.filter((inst) => tokens.some((tok) => instanceMatchesToken(inst, tok)));
    if (matched.length === 1) {
      return matched[0].id;
    }
  }
  return "";
}

/**
 * Legacy helper returning the primary/default Antigravity `providerInstanceId`.
 */
export function resolveAntigravityInstanceId({ settingsPath, configuredInstanceId = "auto" } = {}) {
  const raw = String(configuredInstanceId ?? "auto").trim();
  const lower = raw.toLowerCase();
  if (lower === "none" || raw === "-") return "";
  if (raw && lower !== "auto") return raw;
  const instances = listAntigravityInstances({ settingsPath });
  return instances[0]?.id || "";
}

/**
 * Inspect whether T3 Code's settings.json contains this plugin's hub, dedicated Antigravity HTTP
 * source, and non-native HTTP quota source, and distinguish: connected, disabled, URL/key drift, or absent.
 */
export function inspectT3CodeHub({
  settingsPath,
  url,
  managementKey,
  lastWiredKeyHash = "",
  enableAntigravityHttp = true,
  enableOtherHttp = true,
}) {
  const empty = {
    settingsPath: settingsPath || "",
    exists: false,
    wired: false,
    upToDate: false,
    disabledInT3: false,
    secretManagedByT3: false,
    urlMatches: false,
    keyMatches: false,
    agyHttpWired: false,
    agyHttpUpToDate: false,
    agyHttpDisabledInT3: false,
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
  const agyEntry = hasSources ? sources[T3_ANTIGRAVITY_HTTP_SOURCE_ID] : null;
  const httpEntry = hasSources ? sources[T3_HTTP_SOURCE_ID] : null;
  const agyUrl = `${url}${T3_ANTIGRAVITY_HTTP_PATH}`;
  const httpUrl = `${url}${T3_HTTP_PATH}`;

  const wired = Boolean(entry && typeof entry === "object");
  const agyHttpWired = Boolean(agyEntry && typeof agyEntry === "object");
  const httpWired = Boolean(httpEntry && typeof httpEntry === "object");

  if (!wired && !agyHttpWired && !httpWired) {
    return {
      ...empty,
      settingsPath,
      exists: true,
      detectedAntigravityInstanceId,
    };
  }

  const disabledInT3 = wired ? entry.enabled === false : false;
  const urlMatches = wired ? entry.kind === "cliproxy" && entry.url === url : false;
  const keyMatches = wired ? keyMatchesEntry(entry, managementKey, lastWiredKeyHash) : false;
  const cliproxyOk = wired && urlMatches && keyMatches && !disabledInT3;

  const agyDisabled = agyHttpWired ? agyEntry.enabled === false : false;
  const agyUrlMatches = agyHttpWired ? agyEntry.kind === "http" && agyEntry.url === agyUrl : false;
  const agyKeyMatches = agyHttpWired
    ? keyMatchesEntry(agyEntry, managementKey, lastWiredKeyHash)
    : false;
  const agyHttpUpToDate = enableAntigravityHttp
    ? agyHttpWired && agyUrlMatches && agyKeyMatches && !agyDisabled
    : !agyHttpWired;

  const httpDisabledInT3 = httpWired ? httpEntry.enabled === false : false;
  const httpUrlMatches = httpWired ? httpEntry.kind === "http" && httpEntry.url === httpUrl : false;
  const httpKeyMatches = httpWired
    ? keyMatchesEntry(httpEntry, managementKey, lastWiredKeyHash)
    : false;
  const httpUpToDate = enableOtherHttp
    ? httpWired && httpUrlMatches && httpKeyMatches && !httpDisabledInT3
    : !httpWired;

  const secretManagedByT3 =
    (wired && isT3ManagedSecret(entry.managementKey)) ||
    (agyHttpWired && isT3ManagedSecret(agyEntry.managementKey)) ||
    (httpWired && isT3ManagedSecret(httpEntry.managementKey));

  const allUrlsMatch =
    urlMatches &&
    (!enableAntigravityHttp || agyUrlMatches) &&
    (!enableOtherHttp || httpUrlMatches);
  const allKeysMatch =
    keyMatches &&
    (!enableAntigravityHttp || agyKeyMatches) &&
    (!enableOtherHttp || httpKeyMatches);
  const anyDisabled =
    disabledInT3 ||
    (enableAntigravityHttp && agyDisabled) ||
    (enableOtherHttp && httpDisabledInT3);
  const orderMatches =
    !enableAntigravityHttp ||
    !enableOtherHttp ||
    !agyHttpWired ||
    !httpWired ||
    Object.keys(sources).indexOf(T3_ANTIGRAVITY_HTTP_SOURCE_ID) <
      Object.keys(sources).indexOf(T3_HTTP_SOURCE_ID);

  return {
    settingsPath,
    exists: true,
    wired: wired || agyHttpWired || httpWired,
    upToDate: cliproxyOk && agyHttpUpToDate && httpUpToDate && orderMatches,
    disabledInT3: anyDisabled,
    secretManagedByT3,
    urlMatches: allUrlsMatch,
    keyMatches: allKeysMatch,
    agyHttpWired,
    agyHttpUpToDate,
    agyHttpDisabledInT3: agyDisabled,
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
 * Register or update in T3 Code's settings.json:
 * - `usageLimitSources["magpie-quotas"]`: CLIProxyAPI hub (`Codex` / `Claude` / `Grok`)
 * - `usageLimitSources["magpie-antigravity-quotas"]`: dedicated `Antigravity` HTTP quota card
 * - `usageLimitSources["magpie-http-quotas"]`: dedicated `Magpie` HTTP quota card for other providers
 */
export function syncT3CodeHub({
  settingsPath,
  url,
  managementKey,
  lastWiredKeyHash = "",
  forceKey = false,
  forceEnable = false,
  label = T3_DEFAULT_LABEL,
  antigravityLabel = T3_ANTIGRAVITY_LABEL,
  enableAntigravityHttp = true,
  enableOtherHttp = true,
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
  const prevAgyHttp =
    sources[T3_ANTIGRAVITY_HTTP_SOURCE_ID] &&
    typeof sources[T3_ANTIGRAVITY_HTTP_SOURCE_ID] === "object"
      ? sources[T3_ANTIGRAVITY_HTTP_SOURCE_ID]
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

  const agySync = enableAntigravityHttp
    ? buildSyncedSourceEntry({
        prev: prevAgyHttp,
        kind: "http",
        url: `${url}${T3_ANTIGRAVITY_HTTP_PATH}`,
        managementKey,
        lastWiredKeyHash,
        forceKey,
        forceEnable,
        defaultLabel: antigravityLabel,
      })
    : { same: prevAgyHttp === null, enabled: true, keyAlreadySynced: true, nextEntry: null };

  const httpSync = enableOtherHttp
    ? buildSyncedSourceEntry({
        prev: prevHttp,
        kind: "http",
        url: `${url}${T3_HTTP_PATH}`,
        managementKey,
        lastWiredKeyHash,
        forceKey,
        forceEnable,
        defaultLabel: label,
      })
    : { same: prevHttp === null, enabled: true, keyAlreadySynced: true, nextEntry: null };

  const orderMatches =
    !enableAntigravityHttp ||
    !enableOtherHttp ||
    !prevAgyHttp ||
    !prevHttp ||
    Object.keys(sources).indexOf(T3_ANTIGRAVITY_HTTP_SOURCE_ID) <
      Object.keys(sources).indexOf(T3_HTTP_SOURCE_ID);

  if (cliproxySync.same && agySync.same && httpSync.same && orderMatches) {
    const allEnabled = cliproxySync.enabled && agySync.enabled && httpSync.enabled;
    const allSynced =
      cliproxySync.keyAlreadySynced && agySync.keyAlreadySynced && httpSync.keyAlreadySynced;
    return {
      changed: false,
      wired: true,
      status: allEnabled ? "up-to-date" : "disabled-in-t3",
      wiredKeyHash: allSynced ? currentKeyHash : "",
      error: "",
    };
  }

  // Build in deterministic order so T3 Code renders Antigravity above Magpie (other providers).
  const managedIds = new Set([T3_SOURCE_ID, T3_ANTIGRAVITY_HTTP_SOURCE_ID, T3_HTTP_SOURCE_ID]);
  const nextSources = {};
  for (const [k, v] of Object.entries(sources)) {
    if (!managedIds.has(k)) nextSources[k] = v;
  }
  nextSources[T3_SOURCE_ID] = cliproxySync.nextEntry;
  if (enableAntigravityHttp) {
    nextSources[T3_ANTIGRAVITY_HTTP_SOURCE_ID] = agySync.nextEntry;
  }
  if (enableOtherHttp) {
    nextSources[T3_HTTP_SOURCE_ID] = httpSync.nextEntry;
  }

  writeSettingsAtomic(settingsPath, { ...data, usageLimitSources: nextSources });
  return {
    changed: true,
    wired: true,
    status: "updated",
    wiredKeyHash: currentKeyHash,
    error: "",
  };
}

/**
 * Remove this plugin's managed `usageLimitSources` entries from T3 Code's settings.json
 * without touching any other user-configured sources.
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
    (T3_SOURCE_ID in sources ||
      T3_ANTIGRAVITY_HTTP_SOURCE_ID in sources ||
      T3_HTTP_SOURCE_ID in sources);
  if (!hasAny) {
    return { changed: false, wired: false, status: "not-present", error: "" };
  }

  const nextSources = { ...sources };
  delete nextSources[T3_SOURCE_ID];
  delete nextSources[T3_ANTIGRAVITY_HTTP_SOURCE_ID];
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
