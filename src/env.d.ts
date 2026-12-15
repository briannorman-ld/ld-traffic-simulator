/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Client-side ID of the traffic-simulator LD project, for the app's own observability. */
  readonly VITE_LD_CLIENT_SIDE_ID?: string;
}

/** Commit SHA in CI builds, "dev" locally. Set in vite.config.ts. */
declare const __APP_VERSION__: string;
