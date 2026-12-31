import type {
  AssetCatalog,
  AuthCapabilities,
  AuthMode,
  AuthUser,
  ByokVaultStatus,
  DesignSystemSubscriptionRecord,
  ProjectRecord,
  UsageSummaryRecord,
  WorkspaceBrandKitRecord,
  WorkspaceResourceRecord,
  WorkspaceSummary,
} from '@hidesign/shared';

export interface ProjectWorkspaceBootstrap {
  hydrated: true;
  user: AuthUser | null;
  workspaces: WorkspaceSummary[];
  authMode: AuthMode;
  authRequired: boolean;
  authCapabilities: AuthCapabilities;
  vaultStatus: ByokVaultStatus;
  usage: UsageSummaryRecord | null;
  catalog: AssetCatalog | null;
  initialSubscriptions?: DesignSystemSubscriptionRecord[] | null;
  initialResources?: WorkspaceResourceRecord[];
  initialBrandKits?: WorkspaceBrandKitRecord[];
  activeProject: ProjectRecord | null;
  initialProjects?: ProjectRecord[];
  initialTrashedProjects?: ProjectRecord[];
  initialTrashedCount?: number;
  designBundle: { designMd: string; tokensCss: string } | null;
  projectNotFound: boolean;
}
