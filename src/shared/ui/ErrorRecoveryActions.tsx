import { useRef, type MouseEvent } from "react";
import { Button } from "./ios/controls";
import { hasBrowsableSourceOrigin } from "../api/api";
import { isSiteAccessError } from "../api/errorFormat";
import { isDemoOfflineSource } from "../lib/demoSource";
import { useAccountScope, useNavigation, useSourceState } from "../model/store";
import {
  openLinePicker,
  openProxySettings,
  openSiteAccess,
  openSourceSwitcher,
} from "../model/quickOverlays";
import { tr } from "../i18n";

export function ErrorRecoveryActions({
  variant = "surface",
  compact = false,
  disabled = false,
  error,
  needsSiteAccess,
  onRetry,
  onSiteAccessResolved,
  siteAccessOnly = false,
  hideNetworkActions = false,
  recoveryKey,
  className = "",
}: {
  variant?: "overlay" | "surface";
  compact?: boolean;
  disabled?: boolean;
  error?: unknown;
  needsSiteAccess?: boolean;
  onRetry?: () => void;
  onSiteAccessResolved?: () => void;
  siteAccessOnly?: boolean;
  hideNetworkActions?: boolean;
  recoveryKey?: string | number;
  className?: string;
}) {
  const source = useSourceState() as ReturnType<typeof useSourceState> | null;
  const account = useAccountScope();
  const navigation = useNavigation();
  const onResolved = onSiteAccessResolved ?? onRetry;
  const onResolvedRef = useRef(onResolved);
  onResolvedRef.current = onResolved;

  const activeSource = source?.activeSource ?? null;
  const siteAccessSourceId =
    activeSource && !isDemoOfflineSource(activeSource) && hasBrowsableSourceOrigin(activeSource.origins)
      ? activeSource.id
      : null;
  const scope = JSON.stringify([
    siteAccessSourceId, activeSource?.version, activeSource?.installedAt, source?.lineEpoch,
    account?.accountScope, account?.accountGeneration(), navigation?.tab,
    navigation?.stack[navigation.stack.length - 1]?.key, recoveryKey,
  ]);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  if (!source) return null;

  const { capabilities, sourceState, sourceStateStatus } = source;
  const canSwitchLines = capabilities.lines;
  const canSwitchSources =
    sourceStateStatus === "ready"
    && sourceState !== null
    && sourceState !== "unsupported"
    && sourceState.sources.length > 1;
  const siteAccessRecommended = Boolean(
    siteAccessSourceId && (needsSiteAccess || (error !== undefined && error !== null && isSiteAccessError(error))),
  );

  if (siteAccessOnly && !siteAccessRecommended) return null;

  const btnClass = variant === "overlay"
    ? compact
      ? "hg-recovery-btn is-overlay is-compact pressable"
      : "hg-recovery-btn is-overlay pressable"
    : compact
      ? "hg-recovery-btn is-surface is-compact pressable"
      : "hg-recovery-btn is-surface pressable";

  const primarySiteAccessClass = compact
    ? "hg-recovery-btn is-compact bg-primary text-on-primary border border-transparent pressable"
    : "hg-recovery-btn bg-primary text-on-primary border border-transparent pressable";

  const handleOpenSiteAccess = (event: MouseEvent<HTMLButtonElement>) => {
    if (!siteAccessSourceId) return;
    const trigger = event.currentTarget;
    const generation = account?.accountGeneration();
    openSiteAccess(siteAccessSourceId, onResolved ? () => {
      if (scopeRef.current !== scope || account?.accountGeneration() !== generation) return;
      if (!trigger.isConnected || trigger.closest('[inert], [aria-hidden="true"]')) return;
      onResolvedRef.current?.();
    } : undefined);
  };

  type RecoveryAction = {
    key: string;
    label: string;
    primary?: boolean;
    onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  };

  const siteAccessAction: RecoveryAction | null = siteAccessSourceId
    ? {
        key: "site-access",
        label: siteAccessRecommended ? tr("source.completeSiteVerification") : tr("source.siteAccess"),
        primary: siteAccessRecommended,
        onClick: handleOpenSiteAccess,
      }
    : null;

  const actions: RecoveryAction[] = [
    siteAccessRecommended ? siteAccessAction : null,
    !siteAccessOnly && !hideNetworkActions && canSwitchLines
      ? { key: "switch-line", label: tr("common.switchLine"), onClick: openLinePicker }
      : null,
    !siteAccessOnly && canSwitchSources
      ? { key: "switch-source", label: tr("common.switchSource"), onClick: openSourceSwitcher }
      : null,
    !siteAccessRecommended ? siteAccessAction : null,
    !siteAccessOnly && !hideNetworkActions
      ? { key: "proxy-settings", label: tr("app.proxySettings"), onClick: openProxySettings }
      : null,
  ].filter((item): item is RecoveryAction => item !== null);

  if (actions.length === 0) return null;

  // In a 3-item 2-column overlay grid, span exactly one edge button (first when
  // site verification is primary, otherwise last) so no row has an orphan half slot.
  const wideIndex = actions.length === 3 ? (siteAccessRecommended ? 0 : actions.length - 1) : -1;

  return (
    <div
      role="group"
      aria-label={tr("shared.quickRecoveryActions")}
      data-error-recovery-actions
      data-variant={variant}
      data-compact={compact ? "true" : undefined}
      data-count={actions.length}
      className={`hg-recovery-actions ${className}`.trim()}
    >
      {actions.map((item, index) => (
        <Button
          key={item.key}
          type="button"
          variant={item.primary ? "primary" : undefined}
          data-site-access-primary={item.primary ? "true" : undefined}
          data-recovery-wide={index === wideIndex ? "true" : undefined}
          disabled={disabled}
          className={item.primary ? primarySiteAccessClass : btnClass}
          onClick={item.onClick}
        >
          {item.label}
        </Button>
      ))}
    </div>
  );
}
