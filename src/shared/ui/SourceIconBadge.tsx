import { useEffect, useState, type ReactNode } from "react";
import type { InstalledSourceSummary } from "../api/api";
import { useSourceIcon } from "../model/sourceIcons";

const SOURCE_BADGE_TONES = [
  "tone-coral",
  "tone-amber",
  "tone-emerald",
  "tone-sky",
  "tone-violet",
  "tone-rose",
] as const;

export function sourceMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "S";
  const first = Array.from(trimmed)[0] ?? "S";
  if (/[\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(first)) return first;
  const compact = trimmed.replace(/[^A-Za-z0-9]/g, "");
  return (compact.slice(0, 2) || trimmed.slice(0, 2)).toUpperCase();
}

export function sourceBadgeTone(id: string): (typeof SOURCE_BADGE_TONES)[number] {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return SOURCE_BADGE_TONES[hash % SOURCE_BADGE_TONES.length];
}

export function SourceIconBadge({
  source,
  displayName,
  active = false,
  size = "md",
  fallbackIcon,
  className = "",
}: {
  source: Pick<InstalledSourceSummary, "id" | "origins">;
  displayName: string;
  active?: boolean;
  size?: "xs" | "sm" | "md";
  fallbackIcon?: ReactNode;
  className?: string;
}) {
  const iconUri = useSourceIcon(source);
  const [failedUri, setFailedUri] = useState<string | null>(null);

  useEffect(() => {
    if (failedUri && iconUri !== failedUri) setFailedUri(null);
  }, [failedUri, iconUri]);

  const showImage = Boolean(iconUri && iconUri !== failedUri);

  if (size === "xs") {
    if (showImage && iconUri) {
      return (
        <span aria-hidden="true" className={`source-pill-favicon ${className}`.trim()}>
          <img
            src={iconUri}
            alt=""
            decoding="async"
            draggable={false}
            onError={() => setFailedUri(iconUri)}
          />
        </span>
      );
    }
    return <>{fallbackIcon ?? null}</>;
  }

  const sizeClass = size === "sm" ? "is-sm" : "";
  const stateClass = showImage
    ? `has-favicon${active ? " is-active" : ""}`
    : (active ? "is-active" : sourceBadgeTone(source.id));

  return (
    <span
      aria-hidden="true"
      className={`source-switch-badge ${sizeClass} ${stateClass} ${className}`.trim()}
    >
      {showImage && iconUri ? (
        <img
          src={iconUri}
          alt=""
          decoding="async"
          draggable={false}
          className="source-switch-badge-img"
          onError={() => setFailedUri(iconUri)}
        />
      ) : (
        sourceMonogram(displayName)
      )}
    </span>
  );
}
