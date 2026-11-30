import type {
  RemoteAntigravityHealth,
  RemoteAntigravityStorageHealth,
} from './types';

export declare const RECOMMENDED_ANTIGRAVITY_VERSION: string;
export declare const DEFAULT_REMOTE_STORAGE_WARNING_BYTES: number;
export declare const REMOTE_ANTIGRAVITY_MIN_FEATURES: string[];

export type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  normalized: string;
};

export type AntigravityVersionLagEvaluation = {
  lagging: boolean;
  remoteVersion: string | null;
  recommendedVersion: string;
  comparedAgainst: 'minimum' | 'local';
  affectedFeatures: string[];
  summary: string | null;
};

export declare function extractSemverVersion(value: string | null | undefined): string | null;
export declare function parseSemver(value: string | null | undefined): ParsedSemver | null;
export declare function compareSemver(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null;
export declare function maxSemver(a: string | null | undefined, b: string | null | undefined): string | null;
export declare function getRecommendedAntigravityVersion(
  localVersion?: string | null,
  minVersion?: string
): string;
export declare function evaluateAntigravityVersionLag(
  remoteVersion: string | null | undefined,
  options?: { localVersion?: string | null; minVersion?: string }
): AntigravityVersionLagEvaluation;
export declare function resolveRemoteAntigravityStorageThresholdBytes(
  storage: RemoteAntigravityStorageHealth | null | undefined,
  localThresholdBytes?: number | null
): number;
export declare function getRemoteAntigravityCombinedStorageBytes(
  storage: RemoteAntigravityStorageHealth | null | undefined
): number;
export declare function sanitizeRemoteAntigravityHealth(raw: unknown): RemoteAntigravityHealth | null;
export declare function isRemoteAntigravityStorageWarning(
  storage: RemoteAntigravityStorageHealth | null | undefined,
  localThresholdBytes?: number | null
): boolean;
export declare function formatRemoteAntigravityStorageSummary(
  storage: RemoteAntigravityStorageHealth | null | undefined
): string | null;
export declare function formatRemoteAntigravityBackupDetail(
  storage: RemoteAntigravityStorageHealth | null | undefined
): string | null;
