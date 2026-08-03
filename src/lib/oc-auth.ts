// OC native auth wiring (permanent, Option B).
//
// The token comes entirely from Rust (`oc_auth.rs`): a Keychain-backed Supabase
// session, auto-refreshed. The frontend never sees a password. On first use, if
// not signed in yet, we trigger the native system-browser sign-in (`oc_login`,
// which opens {OC_ORIGIN}/auth/desktop and waits for the loopback handoff), then
// read the access token. Subsequent calls hit the cached Keychain session.

import { invoke } from "@tauri-apps/api/core";
import { setGatewayTokenProvider } from "./gateway/hermes-bindings";

async function getToken(): Promise<string> {
  try {
    return await invoke<string>("oc_access_token");
  } catch {
    // Not signed in — open the browser sign-in, then read the fresh token.
    await invoke("oc_login");
    return await invoke<string>("oc_access_token");
  }
}

/** Point the gateway adapter at the native Keychain-backed token. Call at startup. */
export function initOcAuth(): void {
  setGatewayTokenProvider(getToken);
}
