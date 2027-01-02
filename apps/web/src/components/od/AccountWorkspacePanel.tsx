'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard';
import {
  AlertCircle,
  ArrowRightLeft,
  Building2,
  Check,
  Copy,
  Crown,
  KeyRound,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  Ticket,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  canAssignWorkspaceRole,
  canModifyWorkspaceMember,
  formatCollaboratorDisplayName,
  formatSystemWorkspaceDisplayName,
  getWorkspaceRoleDescription,
  getWorkspaceRoleLabel,
  hasWorkspacePermission,
  WORKSPACE_ROLE_DESCRIPTIONS,
  type AuthUser,
  type ByokVaultStatus,
  type PersonalAccessTokenSummary,
  type UsageSummaryRecord,
  type UserSessionInfo,
  type WorkspaceInviteInfo,
  type WorkspaceMemberInfo,
  type WorkspaceRole,
  type WorkspaceSummary,
  type UiLocale,
} from '@hidesign/shared';
import { InfoTip } from './InfoTip';
import { StudioSelect } from './StudioSelect';
import { RawText, useI18n } from '../../lib/i18n';

export interface WorkspaceStateSyncPayload {
  user?: AuthUser;
  workspaces?: WorkspaceSummary[];
  vault?: ByokVaultStatus;
  usage?: UsageSummaryRecord;
  workspaceSwitched?: boolean;
  notice?: string;
}

interface AccountWorkspacePanelProps {
  open: boolean;
  user: AuthUser;
  workspaces: WorkspaceSummary[];
  membersRefreshSeq?: number;
  onWorkspaceSync: (payload: WorkspaceStateSyncPayload) => void;
  onProfileUpdated: (user: AuthUser) => void;
  onLogout: () => Promise<void>;
  onAccountDeleted: () => Promise<void>;
  onUnauthorized?: () => void;
  initialTab?: PanelTab;
  onTabChange?: (tab: PanelTab) => void;
}

type PanelTab = 'workspaces' | 'members' | 'account';

function formatShortDate(iso: string | null | undefined, locale: UiLocale = 'zh'): string {
  if (!iso) return locale === 'en' ? 'Never expires' : '永久有效';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (locale === 'en') {
    return d.toLocaleString('en-US', {
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const AccountWorkspacePanel: React.FC<AccountWorkspacePanelProps> = ({
  open,
  user,
  workspaces,
  membersRefreshSeq = 0,
  onWorkspaceSync,
  onProfileUpdated,
  onLogout,
  onAccountDeleted,
  onUnauthorized,
  initialTab = 'workspaces',
  onTabChange,
}) => {
  const { locale, isEn, t, tx, localizeNode } = useI18n();
  const isProxySso = user.authSource === 'proxy';
  const [tab, setTab] = useState<PanelTab>(initialTab);
  const prevInitialTabRef = useRef<PanelTab>(initialTab);
  useEffect(() => {
    if (prevInitialTabRef.current === initialTab) return;
    prevInitialTabRef.current = initialTab;
    setTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    if (!open || isProxySso) return;
    onTabChange?.(tab);
  }, [open, isProxySso, tab, onTabChange]);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Workspaces tab state
  const [localWorkspaces, setLocalWorkspaces] = useState<WorkspaceSummary[]>(workspaces);
  const [wsLoading, setWsLoading] = useState(false);
  const [newWsName, setNewWsName] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [wsBusyId, setWsBusyId] = useState<string | null>(null);
  const [renamingWsId, setRenamingWsId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deletingWsId, setDeletingWsId] = useState<string | null>(null);
  const [deleteConfirmName, setDeleteConfirmName] = useState('');
  const [leavingWsId, setLeavingWsId] = useState<string | null>(null);

  // Members & Invites tab state
  const [selectedWsId, setSelectedWsId] = useState<string>(user.workspaceId);
  const [members, setMembers] = useState<WorkspaceMemberInfo[]>([]);
  const [invites, setInvites] = useState<WorkspaceInviteInfo[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [addMemberEmail, setAddMemberEmail] = useState('');
  const [addMemberRole, setAddMemberRole] = useState<WorkspaceRole>('editor');
  const [memberBusy, setMemberBusy] = useState(false);
  const [confirmRemoveUserId, setConfirmRemoveUserId] = useState<string | null>(null);
  const [confirmTransferUserId, setConfirmTransferUserId] = useState<string | null>(null);

  // Invite creator state
  const [inviteRole, setInviteRole] = useState<WorkspaceRole>('editor');
  const [inviteMaxUses, setInviteMaxUses] = useState<string>('5');
  const [inviteExpiryHours, setInviteExpiryHours] = useState<string>('168');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  // Account & Security tab state
  const [profileName, setProfileName] = useState(user.name);
  const [profileAvatarUrl, setProfileAvatarUrl] = useState(user.avatarUrl || '');
  const [profileBusy, setProfileBusy] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [sessions, setSessions] = useState<UserSessionInfo[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsBusy, setSessionsBusy] = useState(false);
  const [pats, setPats] = useState<PersonalAccessTokenSummary[]>([]);
  const [patsLoading, setPatsLoading] = useState(false);
  const [patNameDraft, setPatNameDraft] = useState('');
  const [patScopeDraft, setPatScopeDraft] = useState<'read' | 'write'>('write');
  const [patExpiryDaysDraft, setPatExpiryDaysDraft] = useState<string>('90');
  const [patBusy, setPatBusy] = useState(false);
  const [newlyCreatedPat, setNewlyCreatedPat] = useState<string | null>(null);
  const [copiedPat, setCopiedPat] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [showDeleteAccount, setShowDeleteAccount] = useState(false);
  const [deleteAccountPassword, setDeleteAccountPassword] = useState('');
  const [deleteAccountBusy, setDeleteAccountBusy] = useState(false);

  useEffect(() => {
    setLocalWorkspaces(workspaces);
  }, [workspaces]);

  useEffect(() => {
    setProfileName(user.name);
    setProfileAvatarUrl(user.avatarUrl || '');
  }, [user.name, user.avatarUrl]);

  useEffect(() => {
    if (!localWorkspaces.some((w) => w.id === selectedWsId)) {
      setSelectedWsId(user.workspaceId);
    }
  }, [localWorkspaces, selectedWsId, user.workspaceId]);

  const clearFeedback = () => {
    setBannerError(null);
    setBannerSuccess(null);
  };

  const selectedWorkspace = useMemo(
    () => localWorkspaces.find((w) => w.id === selectedWsId) || localWorkspaces[0] || null,
    [localWorkspaces, selectedWsId]
  );

  const canManageSelectedMembers = Boolean(
    selectedWorkspace &&
      hasWorkspacePermission(selectedWorkspace.role, 'workspace:manage_members', {
        isWorkspaceOwner: selectedWorkspace.isOwner,
      })
  );

  const canTransferSelectedOwnership = Boolean(
    selectedWorkspace &&
      hasWorkspacePermission(selectedWorkspace.role, 'workspace:transfer_ownership', {
        isWorkspaceOwner: selectedWorkspace.isOwner,
      })
  );

  const assignableRolesForSelected = useMemo<WorkspaceRole[]>(() => {
    if (!selectedWorkspace) return [];
    const roles: WorkspaceRole[] = ['editor', 'viewer'];
    if (
      canAssignWorkspaceRole(selectedWorkspace.role, 'admin', {
        actorIsWorkspaceOwner: selectedWorkspace.isOwner,
      })
    ) {
      roles.unshift('admin');
    }
    return roles;
  }, [selectedWorkspace]);

  useEffect(() => {
    if (assignableRolesForSelected.length > 0 && !assignableRolesForSelected.includes(addMemberRole)) {
      setAddMemberRole('editor');
    }
    if (assignableRolesForSelected.length > 0 && !assignableRolesForSelected.includes(inviteRole)) {
      setInviteRole('editor');
    }
  }, [assignableRolesForSelected, addMemberRole, inviteRole]);

  const onWorkspaceSyncRef = useRef(onWorkspaceSync);
  onWorkspaceSyncRef.current = onWorkspaceSync;
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  const fetchWorkspaces = useCallback(async () => {
    setWsLoading(true);
    try {
      const res = await fetch('/api/workspaces', { cache: 'no-store' });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        workspaces?: WorkspaceSummary[];
      };
      if (res.ok && Array.isArray(json.workspaces)) {
        setLocalWorkspaces(json.workspaces);
        onWorkspaceSyncRef.current({ workspaces: json.workspaces });
      }
    } finally {
      setWsLoading(false);
    }
  }, []);

  const membersFetchSeqRef = useRef(0);
  const lastFetchedMembersWsRef = useRef<string | null>(null);

  const fetchMembersAndInvites = useCallback(
    async (wsId: string, loadInvites: boolean, opts?: { silent?: boolean }) => {
      if (!wsId) return;
      const reqSeq = ++membersFetchSeqRef.current;
      const silent = Boolean(opts?.silent && lastFetchedMembersWsRef.current === wsId);
      if (!silent) {
        setMembersLoading(true);
        setMembers([]);
        setInvites([]);
      }
      try {
        const [mRes, iRes] = await Promise.all([
          fetch(`/api/workspaces/${encodeURIComponent(wsId)}/members`, { cache: 'no-store' }),
          loadInvites
            ? fetch(`/api/workspaces/${encodeURIComponent(wsId)}/invites`, { cache: 'no-store' })
            : Promise.resolve(null),
        ]);
        if (reqSeq !== membersFetchSeqRef.current) return;
        if (mRes.status === 401 || iRes?.status === 401) {
          onUnauthorizedRef.current?.();
          return;
        }
        const mJson = (await mRes.json().catch(() => ({}))) as {
          members?: WorkspaceMemberInfo[];
          error?: string;
        };
        if (reqSeq !== membersFetchSeqRef.current) return;
        if (mRes.ok && Array.isArray(mJson.members)) {
          lastFetchedMembersWsRef.current = wsId;
          setMembers(mJson.members);
        } else if (!silent) {
          setMembers([]);
          setBannerError(mJson.error || '加载空间成员失败');
        }
        if (iRes) {
          const iJson = (await iRes.json().catch(() => ({}))) as {
            invites?: WorkspaceInviteInfo[];
            error?: string;
          };
          if (reqSeq !== membersFetchSeqRef.current) return;
          if (iRes.ok && Array.isArray(iJson.invites)) {
            setInvites(iJson.invites);
          } else if (!silent) {
            setInvites([]);
          }
        } else {
          setInvites([]);
        }
      } finally {
        if (reqSeq === membersFetchSeqRef.current && !silent) {
          setMembersLoading(false);
        }
      }
    },
    []
  );

  const fetchSessions = useCallback(async () => {
    if (isProxySso) return;
    setSessionsLoading(true);
    try {
      const res = await fetch('/api/auth/sessions', { cache: 'no-store' });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => ({}))) as { sessions?: UserSessionInfo[] };
        if (Array.isArray(json.sessions)) setSessions(json.sessions);
      }
    } finally {
      setSessionsLoading(false);
    }
  }, [isProxySso]);

  const canWriteCurrentWorkspace = hasWorkspacePermission(user.role, 'project:write', {
    isWorkspaceOwner: user.isWorkspaceOwner,
  });

  useEffect(() => {
    setNewlyCreatedPat(null);
    setCopiedPat(false);
  }, [user.workspaceId]);

  const fetchPersonalAccessTokens = useCallback(async () => {
    setPatsLoading(true);
    try {
      const res = await fetch('/api/settings/pats', { cache: 'no-store' });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => ({}))) as {
          tokens?: PersonalAccessTokenSummary[];
        };
        if (Array.isArray(json.tokens)) setPats(json.tokens);
      }
    } finally {
      setPatsLoading(false);
    }
  }, []);

  const handleCreatePat = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = patNameDraft.trim();
    if (!cleanName) return;
    clearFeedback();
    setPatBusy(true);
    try {
      const canWriteCurrentWs = hasWorkspacePermission(user.role, 'project:write', {
        isWorkspaceOwner: user.isWorkspaceOwner,
      });
      const scopes = patScopeDraft === 'write' && canWriteCurrentWs ? ['read', 'write'] : ['read'];
      const expiresInDays =
        patExpiryDaysDraft === 'never' ? null : Number(patExpiryDaysDraft) || 90;
      const res = await fetch('/api/settings/pats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: cleanName,
          scopes,
          expiresInDays,
        }),
      });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        token?: string;
        summary?: PersonalAccessTokenSummary;
        error?: string;
      };
      if (!res.ok || !json.token || !json.summary) {
        setBannerError(json.error || '生成个人访问令牌失败');
        return;
      }
      setNewlyCreatedPat(json.token);
      setPatNameDraft('');
      setPats((prev) => [json.summary!, ...prev.filter((p) => p.id !== json.summary!.id)]);
    } finally {
      setPatBusy(false);
    }
  };

  const handleRevokePat = async (patId: string) => {
    clearFeedback();
    setPatBusy(true);
    try {
      const res = await fetch(`/api/settings/pats/${encodeURIComponent(patId)}`, {
        method: 'DELETE',
      });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setBannerError(json.error || '撤销个人访问令牌失败');
        return;
      }
      setPats((prev) =>
        prev.map((p) => (p.id === patId ? { ...p, revokedAt: new Date().toISOString() } : p))
      );
    } finally {
      setPatBusy(false);
    }
  };

  useEffect(() => {
    if (!open) {
      lastFetchedMembersWsRef.current = null;
      setRenamingWsId(null);
      setDeletingWsId(null);
      setDeleteConfirmName('');
      setLeavingWsId(null);
      setConfirmRemoveUserId(null);
      setConfirmTransferUserId(null);
      setShowDeleteAccount(false);
      setDeleteAccountPassword('');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setNewlyCreatedPat(null);
      return;
    }
    clearFeedback();
    if (!isProxySso) {
      void fetchWorkspaces();
    }
  }, [open, isProxySso, fetchWorkspaces]);

  useEffect(() => {
    if (!open) return;
    if (isProxySso) {
      if (user.workspaceId) {
        void fetchMembersAndInvites(user.workspaceId, false, {
          silent: lastFetchedMembersWsRef.current === user.workspaceId,
        });
      }
      return;
    }
    if (tab === 'members' && selectedWsId) {
      void fetchMembersAndInvites(selectedWsId, canManageSelectedMembers, {
        silent: lastFetchedMembersWsRef.current === selectedWsId,
      });
    } else if (tab === 'account') {
      void fetchSessions();
      void fetchPersonalAccessTokens();
    }
  }, [
    open,
    isProxySso,
    user.workspaceId,
    tab,
    selectedWsId,
    canManageSelectedMembers,
    selectedWorkspace?.role,
    selectedWorkspace?.isOwner,
    membersRefreshSeq,
    fetchMembersAndInvites,
    fetchSessions,
    fetchPersonalAccessTokens,
  ]);

  // ---------- Workspace Actions ----------
  const handleCreateWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newWsName.trim();
    if (!trimmed) return;
    clearFeedback();
    setWsBusyId('__create__');
    try {
      const res = await fetch('/api/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed, switchToNew: true }),
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as WorkspaceStateSyncPayload & {
        error?: string;
        workspace?: WorkspaceSummary;
      };
      if (!res.ok) {
        setBannerError(json.error || '创建空间失败');
        return;
      }
      setNewWsName('');
      if (json.workspaces) setLocalWorkspaces(json.workspaces);
      if (json.workspace) setSelectedWsId(json.workspace.id);
      setBannerSuccess(`已创建并切换至空间「${json.workspace?.name || trimmed}」`);
      onWorkspaceSync({
        ...json,
        workspaceSwitched: true,
        notice: `已创建并切换至「${json.workspace?.name || trimmed}」`,
      });
    } finally {
      setWsBusyId(null);
    }
  };

  const handleJoinWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = joinCode.trim();
    if (!code) return;
    clearFeedback();
    setWsBusyId('__join__');
    try {
      const res = await fetch('/api/workspaces/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inviteCode: code, switchToJoined: true }),
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as WorkspaceStateSyncPayload & {
        error?: string;
        workspace?: WorkspaceSummary;
      };
      if (!res.ok) {
        setBannerError(json.error || '加入空间失败');
        return;
      }
      setJoinCode('');
      if (json.workspaces) setLocalWorkspaces(json.workspaces);
      if (json.workspace) setSelectedWsId(json.workspace.id);
      setBannerSuccess(`已加入并切换至空间「${json.workspace?.name || ''}」`);
      onWorkspaceSync({
        ...json,
        workspaceSwitched: true,
        notice: `已加入「${json.workspace?.name || '目标空间'}」`,
      });
    } finally {
      setWsBusyId(null);
    }
  };

  const handleSwitchWorkspace = async (ws: WorkspaceSummary) => {
    if (ws.isCurrent) return;
    clearFeedback();
    setWsBusyId(ws.id);
    try {
      const res = await fetch(`/api/workspaces/${encodeURIComponent(ws.id)}/switch`, {
        method: 'POST',
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as WorkspaceStateSyncPayload & {
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '切换空间失败');
        return;
      }
      if (json.workspaces) setLocalWorkspaces(json.workspaces);
      setSelectedWsId(ws.id);
      setBannerSuccess(`已切换至空间「${ws.name}」`);
      onWorkspaceSync({
        ...json,
        workspaceSwitched: true,
        notice: `已切换至空间「${ws.name}」`,
      });
    } finally {
      setWsBusyId(null);
    }
  };

  const handleRenameWorkspace = async (wsId: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setBannerError('空间名称不能为空');
      return;
    }
    clearFeedback();
    setWsBusyId(wsId);
    try {
      const res = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as WorkspaceStateSyncPayload & {
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '重命名空间失败');
        return;
      }
      setRenamingWsId(null);
      if (json.workspaces) setLocalWorkspaces(json.workspaces);
      setBannerSuccess('已更新空间名称');
      onWorkspaceSync({
        user: json.user,
        workspaces: json.workspaces,
        workspaceSwitched: false,
        notice: `空间已重命名为「${trimmed}」`,
      });
    } finally {
      setWsBusyId(null);
    }
  };

  const handleDeleteWorkspace = async (ws: WorkspaceSummary) => {
    clearFeedback();
    if (deleteConfirmName.trim() !== ws.name.trim()) {
      setBannerError(`请输入完整空间名称「${ws.name}」以确认删除`);
      return;
    }
    setWsBusyId(ws.id);
    try {
      const res = await fetch(`/api/workspaces/${encodeURIComponent(ws.id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmName: deleteConfirmName.trim() }),
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as WorkspaceStateSyncPayload & {
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '删除空间失败');
        return;
      }
      setDeletingWsId(null);
      setDeleteConfirmName('');
      if (json.workspaces) setLocalWorkspaces(json.workspaces);
      setBannerSuccess(`已永久删除空间「${ws.name}」`);
      onWorkspaceSync({
        ...json,
        workspaceSwitched: ws.isCurrent,
        notice: `已删除空间「${ws.name}」`,
      });
    } finally {
      setWsBusyId(null);
    }
  };

  const handleLeaveWorkspace = async (ws: WorkspaceSummary) => {
    clearFeedback();
    setWsBusyId(ws.id);
    try {
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(ws.id)}/members/${encodeURIComponent(user.id)}`,
        { method: 'DELETE' }
      );
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as WorkspaceStateSyncPayload & {
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '退出空间失败');
        return;
      }
      setLeavingWsId(null);
      if (json.workspaces) setLocalWorkspaces(json.workspaces);
      setBannerSuccess(`已退出空间「${ws.name}」`);
      onWorkspaceSync({
        ...json,
        workspaceSwitched: ws.isCurrent,
        notice: `已退出空间「${ws.name}」`,
      });
    } finally {
      setWsBusyId(null);
    }
  };

  // ---------- Member & Invite Actions ----------
  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWorkspace || !addMemberEmail.trim()) return;
    clearFeedback();
    setMemberBusy(true);
    try {
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(selectedWorkspace.id)}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: addMemberEmail.trim(), role: addMemberRole }),
        }
      );
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        members?: WorkspaceMemberInfo[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '添加成员失败');
        return;
      }
      setAddMemberEmail('');
      if (Array.isArray(json.members)) setMembers(json.members);
      setBannerSuccess('已添加成员至该空间');
      void fetchWorkspaces();
    } finally {
      setMemberBusy(false);
    }
  };

  const handleUpdateMemberRole = async (targetUserId: string, nextRole: WorkspaceRole) => {
    const targetWsId = selectedWorkspace?.id || (isProxySso ? user.workspaceId : '');
    if (!targetWsId) return;
    clearFeedback();
    setMemberBusy(true);
    try {
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(targetWsId)}/members/${encodeURIComponent(targetUserId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: nextRole }),
        }
      );
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        members?: WorkspaceMemberInfo[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '修改成员角色失败');
        return;
      }
      if (Array.isArray(json.members)) setMembers(json.members);
      setBannerSuccess(`成员角色已更新为「${getWorkspaceRoleLabel(nextRole, undefined, locale)}」`);
      onWorkspaceSyncRef.current({ workspaceSwitched: false });
    } finally {
      setMemberBusy(false);
    }
  };

  const handleTransferOwnership = async (targetUserId: string) => {
    if (!selectedWorkspace) return;
    clearFeedback();
    setMemberBusy(true);
    try {
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(selectedWorkspace.id)}/members/${encodeURIComponent(targetUserId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'transfer-ownership' }),
        }
      );
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as WorkspaceStateSyncPayload & {
        members?: WorkspaceMemberInfo[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '转让所有权失败');
        return;
      }
      setConfirmTransferUserId(null);
      if (Array.isArray(json.members)) setMembers(json.members);
      if (json.workspaces) setLocalWorkspaces(json.workspaces);
      setBannerSuccess('已转让空间所有权，您当前身份已变更为管理员');
      onWorkspaceSync({ user: json.user, workspaces: json.workspaces, workspaceSwitched: false });
    } finally {
      setMemberBusy(false);
    }
  };

  const handleRemoveMember = async (targetUserId: string) => {
    if (!selectedWorkspace) return;
    clearFeedback();
    setMemberBusy(true);
    try {
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(selectedWorkspace.id)}/members/${encodeURIComponent(targetUserId)}`,
        { method: 'DELETE' }
      );
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        members?: WorkspaceMemberInfo[];
        workspaces?: WorkspaceSummary[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '移除成员失败');
        return;
      }
      setConfirmRemoveUserId(null);
      if (Array.isArray(json.members)) setMembers(json.members);
      if (json.workspaces) {
        setLocalWorkspaces(json.workspaces);
        onWorkspaceSync({ workspaces: json.workspaces });
      }
      setBannerSuccess('已移除该成员，其对该空间的访问权限已即时回收');
    } finally {
      setMemberBusy(false);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWorkspace) return;
    clearFeedback();
    setInviteBusy(true);
    try {
      const maxUsesVal = inviteMaxUses === 'unlimited' ? null : Number(inviteMaxUses);
      const expiryVal = inviteExpiryHours === 'never' ? null : Number(inviteExpiryHours);
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(selectedWorkspace.id)}/invites`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            role: inviteRole,
            maxUses: maxUsesVal,
            expiresInHours: expiryVal,
          }),
        }
      );
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        invite?: WorkspaceInviteInfo;
        invites?: WorkspaceInviteInfo[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '生成邀请码失败');
        return;
      }
      if (Array.isArray(json.invites)) setInvites(json.invites);
      if (json.invite?.code) {
        void copyTextToClipboard(json.invite.code);
        setCopiedCode(json.invite.code);
        setTimeout(() => setCopiedCode(null), 2000);
      }
      setBannerSuccess('已生成并复制空间邀请码');
    } finally {
      setInviteBusy(false);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    if (!selectedWorkspace) return;
    clearFeedback();
    setInviteBusy(true);
    try {
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(selectedWorkspace.id)}/invites?inviteId=${encodeURIComponent(inviteId)}`,
        { method: 'DELETE' }
      );
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        invites?: WorkspaceInviteInfo[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '撤销邀请码失败');
        return;
      }
      if (Array.isArray(json.invites)) setInvites(json.invites);
      setBannerSuccess('邀请码已撤销');
    } finally {
      setInviteBusy(false);
    }
  };

  // ---------- Account & Security Actions ----------
  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = profileName.trim();
    const trimmedAvatar = profileAvatarUrl.trim();
    if (!trimmed) {
      setBannerError('姓名 / 昵称不能为空');
      return;
    }
    clearFeedback();
    setProfileBusy(true);
    try {
      const res = await fetch('/api/auth/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmed,
          avatarUrl: trimmedAvatar || null,
        }),
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as { user?: AuthUser; error?: string };
      if (!res.ok || !json.user) {
        setBannerError(json.error || '更新资料失败');
        return;
      }
      onProfileUpdated(json.user);
      setBannerSuccess('个人资料已更新');
    } finally {
      setProfileBusy(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();
    if (newPassword.length < 6) {
      setBannerError('新密码至少需要 6 个字符');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setBannerError('两次输入的新密码不一致');
      return;
    }
    setPasswordBusy(true);
    try {
      const res = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        revokedOtherSessions?: number;
        error?: string;
        code?: string;
      };
      if (res.status === 401 && json.code !== 'INVALID_PASSWORD') {
        onUnauthorized?.();
        return;
      }
      if (!res.ok) {
        setBannerError(json.error || '修改密码失败');
        return;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      const revoked = json.revokedOtherSessions || 0;
      setBannerSuccess(
        revoked > 0 ? `密码已修改，并已强制退出其他 ${revoked} 台设备` : '密码已成功修改'
      );
      void fetchSessions();
    } finally {
      setPasswordBusy(false);
    }
  };

  const handleRevokeSession = async (sessionId?: string) => {
    clearFeedback();
    setSessionsBusy(true);
    try {
      const url = sessionId
        ? `/api/auth/sessions?sessionId=${encodeURIComponent(sessionId)}`
        : '/api/auth/sessions?scope=others';
      const res = await fetch(url, { method: 'DELETE' });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        sessions?: UserSessionInfo[];
        revokedCount?: number;
        revokedCurrent?: boolean;
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || '注销会话失败');
        return;
      }
      if (json.revokedCurrent) {
        onUnauthorized?.();
        return;
      }
      if (Array.isArray(json.sessions)) setSessions(json.sessions);
      setBannerSuccess(
        sessionId ? '已注销该登录会话' : `已退出其他 ${json.revokedCount || 0} 个登录会话`
      );
    } finally {
      setSessionsBusy(false);
    }
  };

  const handleDeleteAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();
    if (!deleteAccountPassword) {
      setBannerError('请输入登录密码以确认注销');
      return;
    }
    setDeleteAccountBusy(true);
    try {
      const res = await fetch('/api/auth/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: deleteAccountPassword }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      if (res.status === 401 && json.code !== 'INVALID_PASSWORD') {
        onUnauthorized?.();
        return;
      }
      if (!res.ok) {
        setBannerError(json.error || '注销账号失败');
        return;
      }
      setDeleteAccountPassword('');
      await onAccountDeleted();
    } finally {
      setDeleteAccountBusy(false);
    }
  };

  const handleLogoutAction = async () => {
    clearFeedback();
    setLogoutBusy(true);
    try {
      await onLogout();
    } catch (e2) {
      setBannerError(e2 instanceof Error ? e2.message : '退出失败');
    } finally {
      setLogoutBusy(false);
    }
  };

  // Reverse-proxy SSO accounts preserve exact SSO notice contract without logout button,
  // while exposing JIT-provisioned team members & role controls for workspace owners/admins.
  if (isProxySso) {
    const canManageProxyMembers = hasWorkspacePermission(user.role, 'workspace:manage_members', {
      isWorkspaceOwner: user.isWorkspaceOwner,
    });
    const proxyAssignableRoles: WorkspaceRole[] = canAssignWorkspaceRole(user.role, 'admin', {
      actorIsWorkspaceOwner: user.isWorkspaceOwner,
    })
      ? ['admin', 'editor', 'viewer']
      : ['editor', 'viewer'];
    return localizeNode(
      <div className="mt-4 space-y-3.5 text-[12.5px]">
        <div className="rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="font-medium text-[#181715]"><RawText>{formatCollaboratorDisplayName(user.name, locale)}</RawText></div>
            <span className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-[#57554e]">
              {getWorkspaceRoleLabel(user.role, { isWorkspaceOwner: user.isWorkspaceOwner }, locale)}
            </span>
          </div>
          <div className="mt-0.5 text-[11.5px] text-[#68665f]"><RawText>{user.email}</RawText></div>
          <div className="mt-2 flex items-center justify-between border-t border-black/[0.06] pt-2 text-[11px] text-[#8a8880]">
            <span>{tx('空间：', 'Workspace: ')}<RawText>{formatSystemWorkspaceDisplayName(user.workspaceName, locale)}</RawText></span>
            <span className="font-mono uppercase tracking-[0.06em]">{user.role}</span>
          </div>
        </div>
        {members.length > 0 && (
          <div className="rounded-[9px] border border-black/[0.08] bg-white p-3">
            <div className="mb-2 flex items-center justify-between text-[11.5px] font-medium text-[#181715]">
              <span>空间成员（{members.length}）</span>
              {canManageProxyMembers && (
                <span className="text-[10.5px] font-normal text-[#8a8880]">可管理成员角色</span>
              )}
            </div>
            <div className="divide-y divide-black/[0.05]">
              {members.map((m) => {
                const canChangeRole =
                  canManageProxyMembers &&
                  !m.isSelf &&
                  canModifyWorkspaceMember(user.role, m.role, {
                    actorIsWorkspaceOwner: user.isWorkspaceOwner,
                    targetIsWorkspaceOwner: m.isOwner,
                  });
                return (
                  <div key={m.userId} className="flex items-center justify-between gap-2 py-1.5 text-[11.5px]">
                    <div className="min-w-0">
                      <div className="truncate font-medium text-[#181715]">
                        <RawText>{formatCollaboratorDisplayName(m.name, locale)}</RawText>
                        {m.isSelf && <span className="ml-1 text-[10px] font-normal text-[#8a8880]">(我)</span>}
                      </div>
                      <div className="truncate text-[10.5px] text-[#8a8880]"><RawText>{m.email}</RawText></div>
                    </div>
                    {canChangeRole ? (
                      <StudioSelect
                        size="sm"
                        disabled={memberBusy}
                        value={m.role}
                        onChange={(e) =>
                          void handleUpdateMemberRole(m.userId, e.target.value as WorkspaceRole)
                        }
                        wrapperClassName="w-[104px]"
                        className="rounded-[6px] border border-black/[0.11] bg-white px-2 py-0.5 text-[11px]"
                      >
                        {proxyAssignableRoles.map((r) => (
                          <option key={r} value={r}>
                            {getWorkspaceRoleLabel(r, undefined, locale)}
                          </option>
                        ))}
                      </StudioSelect>
                    ) : (
                      <span className="shrink-0 whitespace-nowrap rounded bg-black/[0.05] px-1.5 py-0.5 text-[10.5px] text-[#57554e]">
                        {getWorkspaceRoleLabel(m.role, { isWorkspaceOwner: m.isOwner }, locale)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {bannerError && <div className="text-[11.5px] text-red-600">{t(bannerError)}</div>}
        {bannerSuccess && <div className="text-[11.5px] text-emerald-700">{t(bannerSuccess)}</div>}
        <div className="rounded-[8px] border border-black/[0.08] bg-[#faf9f6] px-3 py-2 text-[11.5px] leading-relaxed text-[#57554e]">
          当前会话由反向代理 SSO 身份头认证，如需切换或登出请通过上游身份网关操作。
        </div>
      </div>
    );
  }

  return localizeNode(
    <div className="mt-3.5 space-y-3.5 text-[12px]">
      {/* Current identity summary card */}
      <div className="flex items-center justify-between gap-3 rounded-[9px] border border-black/[0.08] bg-[#faf9f6] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          {user.avatarUrl ? (
            <img
              src={user.avatarUrl}
              alt={user.name}
              data-i18n-raw="true"
              className="h-8 w-8 shrink-0 rounded-full border border-black/[0.08] object-cover"
            />
          ) : (
            <div className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[#181715] text-[12px] font-medium text-white">
              {(formatCollaboratorDisplayName(user.name, locale) || user.email || '?')
                .slice(0, 1)
                .toUpperCase()}
            </div>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-[13px] font-medium text-[#181715]"><RawText>{formatCollaboratorDisplayName(user.name, locale)}</RawText></span>
              <span className="shrink-0 whitespace-nowrap rounded bg-black/[0.06] px-1.5 py-0.5 text-[10.5px] font-medium text-[#57554e]">
                {getWorkspaceRoleLabel(user.role, { isWorkspaceOwner: user.isWorkspaceOwner }, locale)}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-[#68665f]">
              <span className="truncate"><RawText>{user.email}</RawText></span>
              <span>·</span>
              <span className="truncate">
                {tx('当前空间：', 'Current workspace: ')}
                <RawText>{formatSystemWorkspaceDisplayName(user.workspaceName, locale)}</RawText>
              </span>
            </div>
          </div>
        </div>
        <button
          type="button"
          disabled={logoutBusy}
          onClick={() => void handleLogoutAction()}
          className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.12] bg-white px-2.5 py-1.5 text-[11.5px] font-medium whitespace-nowrap text-[#3d3c37] transition hover:bg-[#f4f3ef] disabled:opacity-40"
        >
          <LogOut className="h-3 w-3" />
          <span>{logoutBusy ? '退出中...' : '退出登录'}</span>
        </button>
      </div>

      {/* Navigation tabs */}
      <div className="grid grid-cols-3 gap-0.5 rounded-[7px] bg-[#f4f3ef] p-[2px] text-[12px]">
        {(
          [
            { id: 'workspaces', label: '空间管理', icon: Building2 },
            { id: 'members', label: '成员与权限', icon: Users },
            { id: 'account', label: '账号与安全', icon: Shield },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              data-account-tab={item.id}
              onClick={() => {
                setTab(item.id);
                clearFeedback();
              }}
              className={`inline-flex items-center justify-center gap-1.5 rounded-[5px] py-1.5 transition ${
                active
                  ? 'bg-white font-medium text-[#181715] shadow-xs'
                  : 'text-[#68665f] hover:text-[#181715]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Feedback banners */}
      {bannerError && (
        <div className="flex items-start gap-2 rounded-[8px] border border-red-200 bg-red-50/80 px-3 py-2 text-[11.5px] text-red-700">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="flex-1">{t(bannerError)}</span>
          <button type="button" onClick={() => setBannerError(null)} className="text-red-500 hover:text-red-800">
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
      {bannerSuccess && (
        <div className="flex items-center justify-between gap-2 rounded-[8px] border border-emerald-200 bg-emerald-50/75 px-3 py-2 text-[11.5px] text-emerald-900">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
            {t(bannerSuccess)}
          </span>
          <button type="button" onClick={() => setBannerSuccess(null)} className="text-emerald-700 hover:text-emerald-950">
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* TAB 1: WORKSPACES */}
      {tab === 'workspaces' && (
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11.5px] text-[#68665f]">
              <div className="flex items-center gap-1.5 font-medium text-[#181715]">
                <span>我的工作空间 ({localWorkspaces.length})</span>
                <InfoTip
                  size="xs"
                  align="start"
                  label="工作空间说明"
                  content="每个工作空间拥有独立的项目列表、自定义设计规范、模型密钥保险箱与成员权限。"
                />
              </div>
              <button
                type="button"
                disabled={wsLoading}
                onClick={() => void fetchWorkspaces()}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]"
              >
                <RefreshCw className={`h-3 w-3 ${wsLoading ? 'animate-spin' : ''}`} />
                刷新
              </button>
            </div>

            <div className="thin-scroll -mx-1 max-h-[240px] space-y-2 overflow-y-auto p-1">
              {localWorkspaces.map((ws) => {
                const canRename = hasWorkspacePermission(ws.role, 'workspace:update', {
                  isWorkspaceOwner: ws.isOwner,
                });
                const canDelete =
                  hasWorkspacePermission(ws.role, 'workspace:delete', {
                    isWorkspaceOwner: ws.isOwner,
                  }) &&
                  localWorkspaces.length > 1 &&
                  !ws.isDefaultShared;
                const canLeave = !ws.isOwner && localWorkspaces.length > 1;
                const isRenaming = renamingWsId === ws.id;
                const isDeleting = deletingWsId === ws.id;
                const isLeaving = leavingWsId === ws.id;
                const busy = wsBusyId === ws.id;

                return (
                  <div
                    key={ws.id}
                    data-workspace-row={ws.id}
                    className={`rounded-[8px] border p-2.5 transition ${
                      ws.isCurrent
                        ? 'border-[#181715]/30 bg-[#faf9f6]'
                        : 'border-black/[0.08] bg-white hover:border-black/[0.18]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        {isRenaming ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              maxLength={64}
                              autoFocus
                              className="w-full rounded-[6px] border border-black/[0.18] bg-white px-2 py-1 text-[12px] outline-none focus:border-[#181715]"
                            />
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleRenameWorkspace(ws.id)}
                              className="shrink-0 rounded-[6px] border border-transparent bg-[#181715] px-2 py-1 text-[11px] font-medium text-white hover:bg-[#2e2c29]"
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              onClick={() => setRenamingWsId(null)}
                              className="shrink-0 rounded-[6px] border border-transparent px-1.5 py-1 text-[11px] text-[#68665f] hover:bg-black/[0.05]"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-medium text-[#181715]"><RawText>{formatSystemWorkspaceDisplayName(ws.name, locale)}</RawText></span>
                            {ws.isCurrent && (
                              <span className="rounded bg-[#181715] px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-white">
                                当前
                              </span>
                            )}
                            <span className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[10px] whitespace-nowrap text-[#57554e]">
                              {getWorkspaceRoleLabel(ws.role, { isWorkspaceOwner: ws.isOwner }, locale)}
                            </span>
                            {ws.isDefaultShared && (
                              <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] whitespace-nowrap text-emerald-800">
                                团队默认
                              </span>
                            )}
                          </div>
                        )}
                        <div className="mt-1 flex items-center gap-2 text-[11px] text-[#8a8880]">
                          <span>{ws.projectCount} 个项目</span>
                          <span>·</span>
                          <span>{ws.memberCount} 位成员</span>
                        </div>
                      </div>

                      {!isRenaming && (
                        <div className="flex shrink-0 items-center gap-1">
                          {!ws.isCurrent && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSwitchWorkspace(ws)}
                              className="inline-flex items-center gap-1 rounded-[6px] border border-black/[0.12] bg-white px-2 py-1 text-[11px] font-medium text-[#181715] hover:bg-[#f4f3ef] disabled:opacity-40"
                            >
                              <ArrowRightLeft className="h-3 w-3" />
                              切换
                            </button>
                          )}
                          {canRename && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setDeletingWsId(null);
                                setLeavingWsId(null);
                                setRenamingWsId(ws.id);
                                setRenameDraft(ws.name);
                              }}
                              className="rounded p-1.5 text-[#68665f] hover:bg-black/[0.05] hover:text-[#181715]"
                              title="重命名空间"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          )}
                          {canLeave && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setDeletingWsId(null);
                                setRenamingWsId(null);
                                setLeavingWsId(isLeaving ? null : ws.id);
                              }}
                              className="rounded px-1.5 py-1 text-[11px] text-[#68665f] hover:bg-red-50 hover:text-red-600"
                              title="退出该空间"
                            >
                              退出
                            </button>
                          )}
                          {canDelete && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setRenamingWsId(null);
                                setLeavingWsId(null);
                                setDeletingWsId(isDeleting ? null : ws.id);
                                setDeleteConfirmName('');
                              }}
                              className="rounded p-1.5 text-[#8a8880] hover:bg-red-50 hover:text-red-600"
                              title="删除空间"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {isLeaving && (
                      <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[7px] border border-amber-200 bg-amber-50/75 px-2.5 py-2 text-[11px] text-amber-950">
                        <span>
                          {isEn ? (
                            <>Leave &ldquo;<RawText>{formatSystemWorkspaceDisplayName(ws.name, 'en')}</RawText>&rdquo;? You will lose access to its projects.</>
                          ) : (
                            <>确认退出「<RawText>{ws.name}</RawText>」？退出后将无法访问该空间项目。</>
                          )}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleLeaveWorkspace(ws)}
                            className="rounded bg-red-600 px-2 py-1 text-[10.5px] font-medium whitespace-nowrap text-white hover:bg-red-700"
                          >
                            确认退出
                          </button>
                          <button
                            type="button"
                            onClick={() => setLeavingWsId(null)}
                            className="rounded px-1.5 py-1 text-[10.5px] whitespace-nowrap text-[#57554e] hover:bg-black/[0.05]"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}

                    {isDeleting && (
                      <div className="mt-2.5 space-y-2 rounded-[7px] border border-red-200 bg-red-50/70 p-2.5 text-[11px] text-red-900">
                        <div>
                          {isEn ? (
                            <>
                              Deleting this workspace permanently removes all its projects ({ws.projectCount}),
                              custom design systems, and vault keys. Type{' '}
                              <strong className="font-mono"><RawText>{ws.name}</RawText></strong> to confirm:
                            </>
                          ) : (
                            <>
                              删除空间将永久清除其全部项目（{ws.projectCount}）、自定义规范与密钥。请输入空间名称{' '}
                              <strong className="font-mono"><RawText>{ws.name}</RawText></strong> 确认：
                            </>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <input
                            value={deleteConfirmName}
                            onChange={(e) => setDeleteConfirmName(e.target.value)}
                            placeholder={ws.name}
                            data-i18n-raw="true"
                            className="flex-1 rounded-[6px] border border-red-200 bg-white px-2 py-1 text-[11.5px] text-[#181715] outline-none focus:border-red-500"
                          />
                          <button
                            type="button"
                            disabled={busy || deleteConfirmName.trim() !== ws.name.trim()}
                            onClick={() => void handleDeleteWorkspace(ws)}
                            className="shrink-0 rounded-[6px] border border-transparent bg-red-600 px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-white hover:bg-red-700 disabled:opacity-40"
                          >
                            永久删除
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDeletingWsId(null);
                              setDeleteConfirmName('');
                            }}
                            className="shrink-0 rounded-[6px] border border-transparent px-1.5 py-1 text-[11px] whitespace-nowrap text-[#57554e] hover:bg-black/[0.05]"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Create Workspace */}
          <form
            onSubmit={handleCreateWorkspace}
            className="rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3"
          >
            <div className="mb-1.5 font-medium text-[#181715]">新建工作空间</div>
            <div className="flex items-center gap-2">
              <input
                value={newWsName}
                onChange={(e) => setNewWsName(e.target.value)}
                maxLength={64}
                placeholder="输入新空间名称，例如：移动端改版项目组"
                className="flex-1 rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3]"
              />
              <button
                type="submit"
                disabled={wsBusyId === '__create__' || !newWsName.trim()}
                className="inline-flex shrink-0 items-center gap-1 rounded-[7px] border border-transparent bg-[#181715] px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                创建空间
              </button>
            </div>
          </form>

          {/* Join Workspace by Invite Code */}
          <form
            onSubmit={handleJoinWorkspace}
            className="rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3"
          >
            <div className="mb-1.5 font-medium text-[#181715]">通过空间邀请码加入</div>
            <div className="flex items-center gap-2">
              <input
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value)}
                placeholder="粘贴邀请码（如 WS-A1B2C3D4E5F6）"
                className="flex-1 rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 font-mono text-[11.5px] outline-none focus:border-black/[0.3]"
              />
              <button
                type="submit"
                disabled={wsBusyId === '__join__' || !joinCode.trim()}
                className="inline-flex shrink-0 items-center gap-1 rounded-[7px] border border-black/[0.14] bg-white px-3 py-1.5 text-[11.5px] font-medium text-[#181715] hover:bg-[#f4f3ef] disabled:opacity-40"
              >
                <Ticket className="h-3.5 w-3.5" />
                加入空间
              </button>
            </div>
          </form>
        </div>
      )}

      {/* TAB 2: MEMBERS & PERMISSIONS */}
      {tab === 'members' && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-[#181715]">
              <span>空间成员与角色</span>
              <InfoTip
                size="xs"
                align="start"
                label="空间角色权限说明"
                content={
                  isEn
                    ? `Owner: ${getWorkspaceRoleDescription('owner', { isWorkspaceOwner: true }, 'en')}; Admin: ${getWorkspaceRoleDescription('admin', undefined, 'en')}; Editor: ${getWorkspaceRoleDescription('editor', undefined, 'en')}; Viewer: ${getWorkspaceRoleDescription('viewer', undefined, 'en')}`
                    : `所有者：${WORKSPACE_ROLE_DESCRIPTIONS.owner}；管理员：${WORKSPACE_ROLE_DESCRIPTIONS.admin}；编辑者：${WORKSPACE_ROLE_DESCRIPTIONS.editor}；查看者：${WORKSPACE_ROLE_DESCRIPTIONS.viewer}`
                }
              />
            </div>

            {localWorkspaces.length > 1 && (
              <StudioSelect
                size="sm"
                aria-label="选择要管理成员的空间"
                value={selectedWsId}
                onChange={(e) => {
                  setSelectedWsId(e.target.value);
                  setConfirmRemoveUserId(null);
                  setConfirmTransferUserId(null);
                }}
                wrapperClassName="w-[196px]"
                className="rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1 text-[11.5px]"
              >
                {localWorkspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    <RawText>
                      {`${formatSystemWorkspaceDisplayName(ws.name, locale)} (${getWorkspaceRoleLabel(ws.role, { isWorkspaceOwner: ws.isOwner }, locale)})`}
                    </RawText>
                  </option>
                ))}
              </StudioSelect>
            )}
          </div>

          {selectedWorkspace && (
            <div className="rounded-[8px] border border-black/[0.07] bg-[#faf9f6] px-3 py-2 text-[11px] text-[#57554e]">
              {isEn ? (
                <>
                  Your role in &ldquo;<RawText>{formatSystemWorkspaceDisplayName(selectedWorkspace.name, 'en')}</RawText>&rdquo; is{' '}
                  <strong className="font-medium text-[#181715]">
                    {getWorkspaceRoleLabel(
                      selectedWorkspace.role,
                      { isWorkspaceOwner: selectedWorkspace.isOwner },
                      'en'
                    )}
                  </strong>
                  :{' '}
                  {getWorkspaceRoleDescription(
                    selectedWorkspace.role,
                    { isWorkspaceOwner: selectedWorkspace.isOwner },
                    'en'
                  )}
                </>
              ) : (
                <>
                  您在「<RawText>{selectedWorkspace.name}</RawText>」的当前角色为{' '}
                  <strong className="font-medium text-[#181715]">
                    {getWorkspaceRoleLabel(selectedWorkspace.role, {
                      isWorkspaceOwner: selectedWorkspace.isOwner,
                    })}
                  </strong>
                  ：
                  {getWorkspaceRoleDescription(selectedWorkspace.role, {
                    isWorkspaceOwner: selectedWorkspace.isOwner,
                  })}
                </>
              )}
            </div>
          )}

          {/* Member Roster */}
          <div className="thin-scroll -mx-1 max-h-[210px] space-y-1.5 overflow-y-auto p-1">
            {membersLoading ? (
              <div className="py-5 text-center text-[11.5px] text-[#8a8880]">加载成员列表中...</div>
            ) : members.length === 0 ? (
              <div className="py-5 text-center text-[11.5px] text-[#8a8880]">暂无成员信息</div>
            ) : (
              members.map((m) => {
                const canEditThisMember =
                  Boolean(selectedWorkspace) &&
                  !m.isSelf &&
                  canManageSelectedMembers &&
                  canModifyWorkspaceMember(selectedWorkspace!.role, m.role, {
                    actorIsWorkspaceOwner: selectedWorkspace!.isOwner,
                    targetIsWorkspaceOwner: m.isOwner,
                  });
                const isRemoving = confirmRemoveUserId === m.userId;
                const isTransferring = confirmTransferUserId === m.userId;

                return (
                  <div
                    key={m.userId}
                    className="rounded-[8px] border border-black/[0.08] bg-white px-3 py-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-[#181715]"><RawText>{formatCollaboratorDisplayName(m.name, locale)}</RawText></span>
                          {m.isSelf && (
                            <span className="rounded bg-black/[0.06] px-1 py-0.5 text-[10px] text-[#57554e]">
                              我
                            </span>
                          )}
                          {m.isOwner && (
                            <Crown className="h-3 w-3 shrink-0 text-amber-600" aria-label="空间所有者" />
                          )}
                        </div>
                        <div className="truncate text-[11px] text-[#8a8880]"><RawText>{m.email}</RawText></div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {canEditThisMember ? (
                          <StudioSelect
                            size="sm"
                            aria-label={`修改 ${m.name} 的角色`}
                            disabled={memberBusy}
                            value={m.role}
                            onChange={(e) =>
                              void handleUpdateMemberRole(m.userId, e.target.value as WorkspaceRole)
                            }
                            wrapperClassName="w-[104px]"
                            className="rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2 py-1 text-[11px]"
                          >
                            {assignableRolesForSelected.map((r) => (
                              <option key={r} value={r}>
                                {getWorkspaceRoleLabel(r, undefined, locale)}
                              </option>
                            ))}
                          </StudioSelect>
                        ) : (
                          <span className="rounded bg-[#f4f3ef] px-2 py-0.5 text-[11px] whitespace-nowrap text-[#57554e]">
                            {getWorkspaceRoleLabel(m.role, { isWorkspaceOwner: m.isOwner }, locale)}
                          </span>
                        )}

                        {canTransferSelectedOwnership && !m.isSelf && !m.isOwner && (
                          <button
                            type="button"
                            disabled={memberBusy}
                            onClick={() => {
                              setConfirmRemoveUserId(null);
                              setConfirmTransferUserId(isTransferring ? null : m.userId);
                            }}
                            className="rounded p-1 text-[#8a8880] hover:bg-amber-50 hover:text-amber-700"
                            title="转让空间所有权"
                          >
                            <Crown className="h-3.5 w-3.5" />
                          </button>
                        )}

                        {canEditThisMember && (
                          <button
                            type="button"
                            disabled={memberBusy}
                            onClick={() => {
                              setConfirmTransferUserId(null);
                              setConfirmRemoveUserId(isRemoving ? null : m.userId);
                            }}
                            className="rounded p-1 text-[#8a8880] hover:bg-red-50 hover:text-red-600"
                            title="移除成员"
                          >
                            <UserMinus className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {isTransferring && (
                      <div className="mt-2 flex items-center justify-between gap-2 rounded-[6px] border border-amber-200 bg-amber-50/75 px-2.5 py-1.5 text-[11px] text-amber-950">
                        <span>
                          {isEn ? (
                            <>Transfer ownership to <RawText>{m.name}</RawText>? You will become an Admin.</>
                          ) : (
                            <>确认将所有权转让给 <RawText>{m.name}</RawText>？转让后您将成为管理员。</>
                          )}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={memberBusy}
                            onClick={() => void handleTransferOwnership(m.userId)}
                            className="rounded bg-[#181715] px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-white"
                          >
                            确认转让
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmTransferUserId(null)}
                            className="rounded px-1.5 py-0.5 text-[10.5px] whitespace-nowrap text-[#57554e] hover:bg-black/[0.05]"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}

                    {isRemoving && (
                      <div className="mt-2 flex items-center justify-between gap-2 rounded-[6px] border border-red-200 bg-red-50/75 px-2.5 py-1.5 text-[11px] text-red-900">
                        <span>
                          {isEn ? (
                            <>Remove <RawText>{m.name}</RawText>? Their workspace access will be revoked immediately.</>
                          ) : (
                            <>确认移除 <RawText>{m.name}</RawText>？对方将立即失去该空间访问权。</>
                          )}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={memberBusy}
                            onClick={() => void handleRemoveMember(m.userId)}
                            className="rounded bg-red-600 px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-white"
                          >
                            移除
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRemoveUserId(null)}
                            className="rounded px-1.5 py-0.5 text-[10.5px] whitespace-nowrap text-[#57554e] hover:bg-black/[0.05]"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Add Existing Account + Workspace Invites (Owner / Admin only) */}
          {canManageSelectedMembers && (
            <>
              <form
                onSubmit={handleAddMember}
                className="rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3"
              >
                <div className="mb-1.5 font-medium text-[#181715]">直接添加已注册成员</div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="email"
                    required
                    value={addMemberEmail}
                    onChange={(e) => setAddMemberEmail(e.target.value)}
                    placeholder="成员邮箱 name@company.com"
                    className="min-w-[160px] flex-1 rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3]"
                  />
                  <StudioSelect
                    size="sm"
                    aria-label="选择新成员角色"
                    value={addMemberRole}
                    onChange={(e) => setAddMemberRole(e.target.value as WorkspaceRole)}
                    wrapperClassName="w-[104px]"
                    className="rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[11.5px]"
                  >
                    {assignableRolesForSelected.map((r) => (
                      <option key={r} value={r}>
                        {getWorkspaceRoleLabel(r, undefined, locale)}
                      </option>
                    ))}
                  </StudioSelect>
                  <button
                    type="submit"
                    disabled={memberBusy || !addMemberEmail.trim()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-[7px] border border-transparent bg-[#181715] px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    添加
                  </button>
                </div>
              </form>

              <div className="space-y-2.5 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[#181715]">空间邀请码（支持新成员注册或直接加入）</span>
                </div>
                <form onSubmit={handleCreateInvite} className="flex flex-wrap items-center gap-2">
                  <StudioSelect
                    size="sm"
                    aria-label="邀请码默认角色"
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as WorkspaceRole)}
                    wrapperClassName="w-[104px]"
                    className="rounded-[7px] border border-black/[0.1] bg-white px-2 py-1.5 text-[11.5px]"
                  >
                    {assignableRolesForSelected.map((r) => (
                      <option key={r} value={r}>
                        {getWorkspaceRoleLabel(r, undefined, locale)}
                      </option>
                    ))}
                  </StudioSelect>
                  <StudioSelect
                    size="sm"
                    aria-label="邀请码最大使用次数"
                    value={inviteMaxUses}
                    onChange={(e) => setInviteMaxUses(e.target.value)}
                    wrapperClassName="min-w-[126px] w-auto"
                    className="rounded-[7px] border border-black/[0.1] bg-white px-2 py-1.5 text-[11.5px]"
                  >
                    <option value="1">限用 1 次</option>
                    <option value="5">限用 5 次</option>
                    <option value="20">限用 20 次</option>
                    <option value="unlimited">不限次数</option>
                  </StudioSelect>
                  <StudioSelect
                    size="sm"
                    aria-label="邀请码有效期"
                    value={inviteExpiryHours}
                    onChange={(e) => setInviteExpiryHours(e.target.value)}
                    wrapperClassName="min-w-[126px] w-auto"
                    className="rounded-[7px] border border-black/[0.1] bg-white px-2 py-1.5 text-[11.5px]"
                  >
                    <option value="24">24 小时</option>
                    <option value="168">7 天有效</option>
                    <option value="720">30 天有效</option>
                    <option value="never">长期有效</option>
                  </StudioSelect>
                  <button
                    type="submit"
                    disabled={inviteBusy}
                    className="inline-flex shrink-0 items-center gap-1 rounded-[7px] border border-transparent bg-[#181715] px-2.5 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    生成邀请码
                  </button>
                </form>

                {invites.length > 0 && (
                  <div className="thin-scroll -mx-1 max-h-[150px] space-y-1.5 overflow-y-auto p-1">
                    {invites.map((inv) => {
                      const inactive = inv.isExpired || inv.isExhausted;
                      return (
                        <div
                          key={inv.id}
                          className={`flex items-center justify-between gap-2 rounded-[7px] border px-2.5 py-1.5 text-[11px] ${
                            inactive
                              ? 'border-black/[0.06] bg-white/60 text-[#8a8880]'
                              : 'border-black/[0.08] bg-white text-[#181715]'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <code className="font-mono text-[11.5px] font-medium">{inv.code}</code>
                              <span className="rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] whitespace-nowrap text-[#57554e]">
                                {getWorkspaceRoleLabel(inv.role, undefined, locale)}
                              </span>
                              {inv.isExpired && (
                                <span className="rounded bg-red-50 px-1 py-0.5 text-[10px] whitespace-nowrap text-red-700">
                                  已过期
                                </span>
                              )}
                              {!inv.isExpired && inv.isExhausted && (
                                <span className="rounded bg-amber-50 px-1 py-0.5 text-[10px] whitespace-nowrap text-amber-800">
                                  已用完
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 text-[10.5px] text-[#8a8880]">
                              {isEn
                                ? `Used ${inv.usesCount}${inv.maxUses ? ` / ${inv.maxUses}` : ''} · ${
                                    inv.expiresAt ? `Expires ${formatShortDate(inv.expiresAt, 'en')}` : 'Never expires'
                                  }`
                                : `已用 ${inv.usesCount}${inv.maxUses ? ` / ${inv.maxUses}` : ''} 次 · ${
                                    inv.expiresAt ? `截止 ${formatShortDate(inv.expiresAt)}` : '永久有效'
                                  }`}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {!inactive && (
                              <button
                                type="button"
                                onClick={() => {
                                  void copyTextToClipboard(inv.code);
                                  setCopiedCode(inv.code);
                                  setTimeout(() => setCopiedCode(null), 1600);
                                }}
                                className="inline-flex items-center gap-1 rounded border border-black/[0.1] px-2 py-0.5 text-[10.5px] hover:bg-[#f4f3ef]"
                              >
                                {copiedCode === inv.code ? (
                                  <>
                                    <Check className="h-3 w-3 text-emerald-700" />
                                    已复制
                                  </>
                                ) : (
                                  <>
                                    <Copy className="h-3 w-3" />
                                    复制
                                  </>
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={inviteBusy}
                              onClick={() => void handleRevokeInvite(inv.id)}
                              className="rounded p-1 text-[#8a8880] hover:bg-red-50 hover:text-red-600"
                              title="撤销邀请码"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 3: ACCOUNT & SECURITY */}
      {tab === 'account' && (
        <div className="space-y-3.5">
          {/* Profile Edit */}
          <form
            onSubmit={handleSaveProfile}
            className="space-y-2 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3"
          >
            <div className="font-medium text-[#181715]">个人资料</div>
            <input
              value={profileName}
              onChange={(e) => setProfileName(e.target.value)}
              maxLength={64}
              placeholder="姓名 / 昵称"
              className="w-full rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3]"
            />
            <div className="flex items-center gap-2">
              <input
                type="url"
                value={profileAvatarUrl}
                onChange={(e) => setProfileAvatarUrl(e.target.value)}
                maxLength={500}
                placeholder="头像图片链接（可选，仅支持 http/https）"
                className="flex-1 rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3]"
              />
              <button
                type="submit"
                disabled={
                  profileBusy ||
                  !profileName.trim() ||
                  (profileName.trim() === user.name &&
                    profileAvatarUrl.trim() === (user.avatarUrl || ''))
                }
                className="shrink-0 rounded-[7px] border border-transparent bg-[#181715] px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
              >
                {profileBusy ? '保存中...' : '保存资料'}
              </button>
            </div>
          </form>

          {/* Password Change */}
          <form
            onSubmit={handleChangePassword}
            className="space-y-2 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3"
          >
            <div className="flex items-center gap-1.5 font-medium text-[#181715]">
              <KeyRound className="h-3.5 w-3.5 text-[#57554e]" />
              <span>修改登录密码</span>
            </div>
            <input
              type="password"
              required
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              placeholder="当前密码"
              className="w-full rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3]"
            />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                type="password"
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="新密码（至少 6 位）"
                className="w-full rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3]"
              />
              <input
                type="password"
                required
                minLength={6}
                value={confirmNewPassword}
                onChange={(e) => setConfirmNewPassword(e.target.value)}
                placeholder="确认新密码"
                className="w-full rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3]"
              />
            </div>
            <div className="flex items-center justify-between pt-0.5">
              <span className="text-[11px] text-[#8a8880]">修改后将自动注销其他设备的登录会话</span>
              <button
                type="submit"
                disabled={passwordBusy || !currentPassword || !newPassword || !confirmNewPassword}
                className="rounded-[7px] bg-[#181715] px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
              >
                {passwordBusy ? '提交中...' : '更新密码'}
              </button>
            </div>
          </form>

          {/* Active Sessions */}
          <div className="space-y-2 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3">
            <div className="flex items-center justify-between">
              <span className="font-medium text-[#181715]">
                活跃登录会话 ({sessions.length})
              </span>
              {sessions.some((s) => !s.isCurrent) && (
                <button
                  type="button"
                  disabled={sessionsBusy}
                  onClick={() => void handleRevokeSession()}
                  className="text-[11px] text-red-600 hover:underline disabled:opacity-40"
                >
                  退出其他全部设备
                </button>
              )}
            </div>
            {sessionsLoading ? (
              <div className="py-2 text-[11px] text-[#8a8880]">读取会话中...</div>
            ) : (
              <div className="thin-scroll -mx-1 max-h-[140px] space-y-1.5 overflow-y-auto p-1">
                {sessions.map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-2 rounded-[6px] border border-black/[0.07] bg-white px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-[#181715]">
                          <RawText>{formatSystemWorkspaceDisplayName(s.workspaceName, locale)}</RawText>
                        </span>
                        {s.isCurrent && (
                          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-emerald-800">
                            当前设备
                          </span>
                        )}
                      </div>
                      <div className="text-[10.5px] text-[#8a8880]">
                        {isEn
                          ? `Signed in ${formatShortDate(s.createdAt, 'en')} · Expires ${formatShortDate(s.expiresAt, 'en')}`
                          : `登录于 ${formatShortDate(s.createdAt)} · 过期 ${formatShortDate(s.expiresAt)}`}
                      </div>
                    </div>
                    {!s.isCurrent && (
                      <button
                        type="button"
                        disabled={sessionsBusy}
                        onClick={() => void handleRevokeSession(s.id)}
                        className="shrink-0 rounded px-2 py-0.5 text-[10.5px] text-red-600 hover:bg-red-50"
                      >
                        下线
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Personal Access Tokens (Live MCP / API) */}
          <div
            data-hidesign-pats-section="true"
            className="space-y-2.5 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="font-medium text-[#181715]">
                  个人访问令牌 · MCP / API ({pats.filter((p) => !p.revokedAt).length})
                </div>
                <div className="text-[11px] text-[#8a8880]">
                  用于 Cursor、Claude Code 与 Windsurf 连接 /api/mcp 实时读取规范 Token 并写回原型
                </div>
              </div>
            </div>

            <form onSubmit={handleCreatePat} className="flex flex-wrap items-center gap-2">
              <input
                value={patNameDraft}
                onChange={(e) => setPatNameDraft(e.target.value)}
                maxLength={64}
                placeholder="令牌名称（如 Cursor MacBook）"
                className="min-w-[150px] flex-1 rounded-[7px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[11.5px] outline-none focus:border-black/[0.3]"
              />
              <StudioSelect
                size="sm"
                aria-label="令牌访问权限"
                value={canWriteCurrentWorkspace ? patScopeDraft : 'read'}
                disabled={!canWriteCurrentWorkspace}
                onChange={(e) => setPatScopeDraft(e.target.value as 'read' | 'write')}
                wrapperClassName="w-[112px]"
                className="rounded-[7px] border border-black/[0.1] bg-white px-2 py-1.5 text-[11.5px]"
              >
                {canWriteCurrentWorkspace && <option value="write">读写 (MCP)</option>}
                <option value="read">仅只读</option>
              </StudioSelect>
              <StudioSelect
                size="sm"
                aria-label="令牌有效期"
                value={patExpiryDaysDraft}
                onChange={(e) => setPatExpiryDaysDraft(e.target.value)}
                wrapperClassName="w-[108px]"
                className="rounded-[7px] border border-black/[0.1] bg-white px-2 py-1.5 text-[11.5px]"
              >
                <option value="30">30 天有效</option>
                <option value="90">90 天有效</option>
                <option value="never">长期有效</option>
              </StudioSelect>
              <button
                type="submit"
                disabled={patBusy || !patNameDraft.trim()}
                className="inline-flex shrink-0 items-center gap-1 rounded-[7px] border border-transparent bg-[#181715] px-2.5 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>生成令牌</span>
              </button>
            </form>

            {newlyCreatedPat && (
              <div className="rounded-[7px] border border-emerald-200 bg-emerald-50 p-2.5 text-[11px] text-emerald-950">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">请立即复制保存，关闭后将不再显示完整明文：</span>
                  <button
                    type="button"
                    onClick={() => {
                      void copyTextToClipboard(newlyCreatedPat);
                      setCopiedPat(true);
                      setTimeout(() => setCopiedPat(false), 1600);
                    }}
                    className="inline-flex items-center gap-1 rounded bg-emerald-800 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-emerald-900"
                  >
                    {copiedPat ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedPat ? '已复制' : '复制'}</span>
                  </button>
                </div>
                <code className="mt-1 block break-all font-mono text-[10.5px] text-emerald-900">
                  <RawText>{newlyCreatedPat}</RawText>
                </code>
              </div>
            )}

            {patsLoading ? (
              <div className="py-1.5 text-[11px] text-[#8a8880]">读取令牌列表中...</div>
            ) : (
              pats.filter((p) => !p.revokedAt).length > 0 && (
                <div className="thin-scroll -mx-1 max-h-[150px] space-y-1.5 overflow-y-auto p-1">
                  {pats
                    .filter((p) => !p.revokedAt)
                    .map((p) => (
                      <div
                        key={p.id}
                        className="flex items-center justify-between gap-2 rounded-[6px] border border-black/[0.07] bg-white px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-medium text-[#181715]">
                              <RawText>{p.name}</RawText>
                            </span>
                            <code className="font-mono text-[10px] text-[#68665f]">
                              <RawText>{p.tokenPrefix}</RawText>
                            </code>
                            <span className="rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-[#57554e]">
                              {p.scopes.includes('write') ? '读写' : '只读'}
                            </span>
                          </div>
                          <div className="text-[10px] text-[#8a8880]">
                            {isEn
                              ? `${p.expiresAt ? `Expires ${formatShortDate(p.expiresAt, 'en')}` : 'Never expires'}${
                                  p.lastUsedAt ? ` · Last used ${formatShortDate(p.lastUsedAt, 'en')}` : ''
                                }`
                              : `${p.expiresAt ? `截止 ${formatShortDate(p.expiresAt)}` : '长期有效'}${
                                  p.lastUsedAt ? ` · 最近使用 ${formatShortDate(p.lastUsedAt)}` : ''
                                }`}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={patBusy}
                          onClick={() => void handleRevokePat(p.id)}
                          className="shrink-0 rounded px-2 py-0.5 text-[10.5px] text-red-600 hover:bg-red-50"
                        >
                          {isEn ? 'Revoke' : '撤销'}
                        </button>
                      </div>
                    ))}
                </div>
              )
            )}
          </div>

          {/* Danger Zone: Delete Account */}
          <div className="rounded-[8px] border border-red-200/80 bg-red-50/40 p-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="font-medium text-red-900">注销账号</div>
                <div className="text-[11px] text-red-800/80">
                  永久删除账号与您独享的个人空间（共享空间需先转让所有权）
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowDeleteAccount((v) => !v);
                  setDeleteAccountPassword('');
                }}
                className="shrink-0 rounded-[6px] border border-red-200 bg-white px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-50"
              >
                {showDeleteAccount ? '收起' : '注销账号'}
              </button>
            </div>
            {showDeleteAccount && (
              <form onSubmit={handleDeleteAccount} className="mt-2.5 flex items-center gap-2">
                <input
                  type="password"
                  required
                  value={deleteAccountPassword}
                  onChange={(e) => setDeleteAccountPassword(e.target.value)}
                  placeholder="输入当前登录密码确认永久注销"
                  className="flex-1 rounded-[6px] border border-red-200 bg-white px-2.5 py-1.5 text-[12px] outline-none focus:border-red-500"
                />
                <button
                  type="submit"
                  disabled={deleteAccountBusy || !deleteAccountPassword}
                  className="shrink-0 rounded-[6px] border border-transparent bg-red-600 px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-red-700 disabled:opacity-40"
                >
                  {deleteAccountBusy ? '注销中...' : '确认注销'}
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
