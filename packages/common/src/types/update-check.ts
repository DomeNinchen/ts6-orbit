// Update-check types — shared between backend (produces these) and frontend
// (consumes them, plus knows its own current version at build time via
// vite.config.ts's __APP_VERSION__ define, since the backend has no way to
// ask the frontend what it's currently serving).

export interface ComponentVersionStatus {
  current: string | null;
  latest: string | null;
  updateAvailable: boolean;
}

/** Why a check itself could not run, in the shape of an error answer of the API, so the interface words both the same way. */
export interface CheckFailure {
  error: string;
  details?: string;
  code?: string;
}

export interface UpdateCheckResult {
  backend: ComponentVersionStatus;
  sidecar: ComponentVersionStatus;
  frontendLatest: string | null;
  /** When GitHub was last read; a failed check leaves it and the `latest` versions as they were. */
  checkedAt: string | null;
  /** Set while the last check did not work. */
  failure: CheckFailure | null;
}
