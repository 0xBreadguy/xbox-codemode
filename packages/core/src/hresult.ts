import type { HResultInfo } from "./types.js";

interface BuiltinHResult {
  name: string;
  facility: string;
  message: string;
}

// Curated public GDK, Xbox Live (XSAPI), XStore, XUser, XAsync, GameSave, and Win32 HRESULTs.
const BUILTIN_HRESULTS: Record<string, BuiltinHResult> = {
  "0x00000000": { name: "S_OK", facility: "Win32", message: "Operation succeeded." },
  "0x80004001": { name: "E_NOTIMPL", facility: "COM", message: "Not implemented." },
  "0x80004002": { name: "E_NOINTERFACE", facility: "COM", message: "No such interface supported." },
  "0x80004003": { name: "E_POINTER", facility: "COM", message: "Invalid pointer." },
  "0x80004004": { name: "E_ABORT", facility: "COM", message: "Operation aborted." },
  "0x80004005": { name: "E_FAIL", facility: "COM", message: "Unspecified failure." },
  "0x8000FFFF": { name: "E_UNEXPECTED", facility: "COM", message: "Catastrophic / unexpected failure." },
  "0x80070005": { name: "E_ACCESSDENIED", facility: "Win32", message: "Access denied." },
  "0x8007000E": { name: "E_OUTOFMEMORY", facility: "Win32", message: "Ran out of memory." },
  "0x80070057": { name: "E_INVALIDARG", facility: "Win32", message: "One or more arguments are invalid." },
  "0x8007007A": { name: "ERROR_INSUFFICIENT_BUFFER", facility: "Win32", message: "The data area passed to a system call is too small." },
  "0x80070490": { name: "E_NOTFOUND", facility: "Win32", message: "Element not found." },
  "0x800704C7": { name: "ERROR_CANCELLED", facility: "Win32", message: "The operation was canceled by the user." },
  "0x800705B4": { name: "ERROR_TIMEOUT", facility: "Win32", message: "This operation returned because the timeout period expired." },
  "0x8000000A": { name: "E_PENDING", facility: "COM", message: "The data necessary to complete this operation is not yet available." },

  // GDK GameRuntime / XAsync / XGameRuntime
  "0x89240100": { name: "E_GAMERUNTIME_NOT_INITIALIZED", facility: "GDK", message: "XGameRuntimeInitialize has not been called." },
  "0x89240101": { name: "E_GAMERUNTIME_DLL_NOT_FOUND", facility: "GDK", message: "The Gaming Runtime DLL (xgameruntime.dll) was not found." },
  "0x89240102": { name: "E_GAMERUNTIME_VERSION_MISMATCH", facility: "GDK", message: "Gaming Runtime version mismatch with installed GDK." },
  "0x89240103": { name: "E_GAMERUNTIME_WINDOW_NOT_FOREGROUND", facility: "GDK", message: "Operation requires the game window to be in the foreground." },
  "0x89240104": { name: "E_GAMERUNTIME_SUSPENDED", facility: "GDK", message: "Game runtime is currently suspended." },
  "0x89240105": { name: "E_GAMERUNTIME_UNINITIALIZE_LEAF_OBJECT_LEAK", facility: "GDK", message: "GDK object handles were leaked before XGameRuntimeUninitialize." },
  "0x89240106": { name: "E_GAMERUNTIME_OPTIONS_MISMATCH", facility: "GDK", message: "XGameRuntimeInitOptions mismatch." },
  "0x89240107": { name: "E_GAMERUNTIME_OPTIONS_NOT_SUPPORTED", facility: "GDK", message: "Requested XGameRuntimeInitOptions are not supported on this platform." },
  "0x89240108": { name: "E_GAMERUNTIME_GAMECONFIG_REQUIRED", facility: "GDK", message: "MicrosoftGame.config is required for this API." },
  "0x89240109": { name: "E_GAMERUNTIME_NO_TITLE_ID", facility: "GDK", message: "No TitleId configured in MicrosoftGame.config." },
  "0x8924010A": { name: "E_GAMERUNTIME_NO_DEFAULT_USER", facility: "GDK", message: "No default Xbox user is signed in." },
  "0x89245100": { name: "E_GAMEUSER_MAX_USERS_ADDED", facility: "XUser", message: "Maximum number of users already added." },
  "0x89245101": { name: "E_GAMEUSER_SIGNED_OUT", facility: "XUser", message: "User signed out." },
  "0x89245102": { name: "E_GAMEUSER_RESOLVE_USER_ISSUE_REQUIRED", facility: "XUser", message: "Call XUserResolveIssueWithUiAsync to resolve user state before retrying." },
  "0x89245103": { name: "E_GAMEUSER_DEFERRAL_NOT_AVAILABLE", facility: "XUser", message: "User change deferral is not available." },
  "0x89245104": { name: "E_GAMEUSER_USER_NOT_FOUND", facility: "XUser", message: "Requested Xbox user was not found." },
  "0x89245105": { name: "E_GAMEUSER_NO_TOKEN_REQUIRED", facility: "XUser", message: "No token is required for the requested URL." },
  "0x89245106": { name: "E_GAMEUSER_NO_DEFAULT_USER", facility: "XUser", message: "No default user is currently available; retry with UI or explicit sign-in." },
  "0x89245107": { name: "E_GAMEUSER_FAILED_TO_RESOLVE", facility: "XUser", message: "Failed to resolve user issue." },
  "0x89245108": { name: "E_GAMEUSER_NO_TITLE_ID", facility: "XUser", message: "MicrosoftGame.config is missing a valid TitleId." },
  "0x89245109": { name: "E_GAMEUSER_UNKNOWN_GAME_IDENTITY", facility: "XUser", message: "Unknown game identity; check StoreId / MSAAppId / TitleId in MicrosoftGame.config." },
  "0x89245110": { name: "E_GAMEUSER_NO_PACKAGE_IDENTITY", facility: "XUser", message: "Process has no package identity; ensure MicrosoftGame.config and Gaming Services are configured." },
  "0x89245111": { name: "E_GAMEUSER_FAILED_TO_GET_TOKEN", facility: "XUser", message: "Failed to acquire Xbox Live token for user." },
  "0x89245112": { name: "E_GAMEUSER_INVALID_APP_CONFIGURATION", facility: "XUser", message: "Invalid app configuration for Xbox user authentication." },
  "0x89245113": { name: "E_GAMEUSER_MALFORMED_MSAAPPID", facility: "XUser", message: "MSAAppId in MicrosoftGame.config is malformed." },
  "0x89245114": { name: "E_GAMEUSER_INCONSISTENT_MSAAPPID_AND_TITLEID", facility: "XUser", message: "MSAAppId and TitleId in MicrosoftGame.config do not match Partner Center." },
  "0x89245115": { name: "E_GAMEUSER_NO_MSAAPPID", facility: "XUser", message: "MSAAppId is missing from MicrosoftGame.config." },

  // GameSave
  "0x80830001": { name: "E_GS_USER_CANCELED", facility: "XGameSave", message: "User canceled the GameSave sync dialog." },
  "0x80830002": { name: "E_GS_USER_NOT_REGISTERED_IN_SERVICE", facility: "XGameSave", message: "User is not registered in Connected Storage." },
  "0x80830003": { name: "E_GS_UPDATE_TOO_BIG", facility: "XGameSave", message: "GameSave update exceeds the 16 MB per-update size limit." },
  "0x80830004": { name: "E_GS_QUOTA_EXCEEDED", facility: "XGameSave", message: "GameSave storage quota exceeded." },
  "0x80830005": { name: "E_GS_OUT_OF_LOCAL_STORAGE", facility: "XGameSave", message: "Out of local storage for GameSave." },
  "0x80830006": { name: "E_GS_INVALID_CONTAINER_NAME", facility: "XGameSave", message: "GameSave container name is invalid." },
  "0x80830007": { name: "E_GS_NO_ACCESS", facility: "XGameSave", message: "No access to GameSave (check SCID / sandbox / user sign-in)." },
  "0x80830008": { name: "E_GS_CONTAINER_NOT_IN_SYNC", facility: "XGameSave", message: "GameSave container is not synced." },
  "0x80830009": { name: "E_GS_CONTAINER_SYNC_FAILED", facility: "XGameSave", message: "GameSave container failed to sync." },
  "0x8083000B": { name: "E_GS_BLOB_NOT_FOUND", facility: "XGameSave", message: "Requested GameSave blob does not exist." },
  "0x8083000C": { name: "E_GS_NO_SERVICE_CONFIGURATION", facility: "XGameSave", message: "No SCID / service configuration found for GameSave." },

  // Xbox Live Auth / XAL / Sandbox / Service errors
  "0x8015DC00": { name: "XO_E_DEVMODE_NOT_AUTHORIZED", facility: "XboxLive", message: "Dev mode is not authorized for this account/console." },
  "0x8015DC0B": { name: "XO_E_CONTENT_ISOLATION", facility: "XboxLive", message: "Content isolation error — check sandbox ID and test account authorization." },
  "0x8015DC0C": { name: "XO_E_ACCOUNT_CREATION_FAILURE", facility: "XboxLive", message: "Xbox Live account creation failure." },
  "0x8015DC12": { name: "XO_E_NO_ACCESS_TO_SANDBOX", facility: "XboxLive", message: "User does not have access to the active Xbox sandbox (verify test account / sandbox configuration)." },
  "0x8015DC16": { name: "XO_E_ENFORCEMENT_BAN", facility: "XboxLive", message: "Account has an active enforcement ban." },
  "0x8015DC17": { name: "XO_E_CHILD_ACCOUNT_CONSENT", facility: "XboxLive", message: "Child account requires parental consent." },
  "0x87DD0003": { name: "AM_E_XASD_UNEXPECTED", facility: "XboxAuth", message: "Unexpected error from Xbox Authentication Service (XASD)." },
  "0x87DD0005": { name: "AM_E_XAST_UNEXPECTED", facility: "XboxAuth", message: "Unexpected error from Xbox Title Authentication Service (XAST)." },
  "0x87DD0006": { name: "AM_E_XASU_UNEXPECTED", facility: "XboxAuth", message: "Unexpected error from Xbox User Authentication Service (XASU)." },
  "0x87DD000F": { name: "AM_E_NO_NETWORK", facility: "XboxAuth", message: "No network connection available for Xbox authentication." },
  "0x87DD0013": { name: "AM_E_USER_NOT_SIGNED_IN", facility: "XboxAuth", message: "Xbox user is not signed in." },
  "0x87DD0017": { name: "AM_E_INVALID_SANDBOX", facility: "XboxAuth", message: "Invalid Xbox sandbox configured on device/PC." },
  "0x80190190": { name: "HTTP_E_STATUS_BAD_REQUEST", facility: "HTTP", message: "HTTP 400 Bad Request." },
  "0x80190191": { name: "HTTP_E_STATUS_DENIED", facility: "HTTP", message: "HTTP 401 Unauthorized." },
  "0x80190193": { name: "HTTP_E_STATUS_FORBIDDEN", facility: "HTTP", message: "HTTP 403 Forbidden." },
  "0x80190194": { name: "HTTP_E_STATUS_NOT_FOUND", facility: "HTTP", message: "HTTP 404 Not Found." },
  "0x801901AD": { name: "HTTP_E_STATUS_TOO_MANY_REQUESTS", facility: "HTTP", message: "HTTP 429 Too Many Requests (rate limited)." },
  "0x801901F4": { name: "HTTP_E_STATUS_SERVER_ERROR", facility: "HTTP", message: "HTTP 500 Internal Server Error." },
  "0x801901F7": { name: "HTTP_E_STATUS_SERVICE_UNAVAIL", facility: "HTTP", message: "HTTP 503 Service Unavailable." },

  // XStore / Licensing
  "0x803F6107": { name: "E_XSTORE_NO_LICENSE", facility: "XStore", message: "No valid license found for this title/product in the current sandbox." },
  "0x803F6108": { name: "E_XSTORE_TRIAL_EXPIRED", facility: "XStore", message: "Trial license has expired." },
  "0x803F8001": { name: "E_XSTORE_UNLICENSED_TITLE", facility: "XStore", message: "The user does not own a license for this title." },
  "0x803F9006": { name: "E_XSTORE_USER_NOT_SIGNED_IN", facility: "XStore", message: "Store operation requires a signed-in user." },
  "0x87E5000A": { name: "E_GAMEPACKAGE_UNPACKAGED", facility: "XPackage", message: "Process is not running from an installed MSIXVC package." },
  "0x87E50015": { name: "E_GAMEPACKAGE_NOT_FOUND", facility: "XPackage", message: "Requested package or DLC was not found." },
};

export function normalizeHResult(input: string | number): { hex: string; decimal: number } | null {
  let num: number;
  if (typeof input === "number") {
    if (!Number.isFinite(input) || !Number.isInteger(input)) return null;
    num = input >>> 0;
  } else {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (/^0x[0-9a-fA-F]{1,8}$/.test(trimmed)) {
      num = parseInt(trimmed, 16) >>> 0;
    } else if (/^-?\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed)) return null;
      num = parsed >>> 0;
    } else if (/^[0-9a-fA-F]{8}$/.test(trimmed)) {
      num = parseInt(trimmed, 16) >>> 0;
    } else {
      return null;
    }
  }
  const hex = `0x${num.toString(16).toUpperCase().padStart(8, "0")}`;
  const signed = num > 0x7fffffff ? num - 0x100000000 : num;
  return { hex, decimal: signed };
}

export function lookupBuiltinHResult(input: string | number): HResultInfo | null {
  const norm = normalizeHResult(input);
  if (!norm) return null;
  const hit = BUILTIN_HRESULTS[norm.hex];
  if (hit) {
    return {
      hex: norm.hex,
      decimal: norm.decimal,
      name: hit.name,
      facility: hit.facility,
      message: hit.message,
      source: "builtin",
    };
  }
  return {
    hex: norm.hex,
    decimal: norm.decimal,
    name: "UNKNOWN_HRESULT",
    facility: deriveFacility(norm.hex),
    message: "Unknown HRESULT in built-in public table. Run `%GameDK%bin\\xberror.exe <hex>` on a GDK machine for full symbol decoding.",
    source: "unknown",
  };
}

function deriveFacility(hex: string): string {
  const value = parseInt(hex, 16) >>> 0;
  const facilityCode = (value >>> 16) & 0x1fff;
  switch (facilityCode) {
    case 0: return "NULL/COM";
    case 7: return "Win32";
    case 0x15: return "XboxLive";
    case 0x19: return "HTTP";
    case 0x3f: return "XStore";
    case 0x83: return "XGameSave";
    case 0x7dd: return "XboxAuth";
    case 0x7e5: return "XPackage";
    case 0x924: return "GDK";
    default: return `Facility(0x${facilityCode.toString(16).toUpperCase()})`;
  }
}

export function extractFirstHResultFromText(text: string): HResultInfo | undefined {
  const m = text.match(/\b0x8[0-9a-fA-F]{7}\b/);
  if (!m?.[0]) return undefined;
  const info = lookupBuiltinHResult(m[0]);
  return info ?? undefined;
}
