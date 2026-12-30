import { useLayoutEffect, useRef, type ReactNode } from "react";
import { IChevR } from "../../shared/ui/icons";
import { Button, Surface } from "../../shared/ui/ios/controls";
import { tr, type MessageKey } from "../../shared/i18n";

/** Lazily mount panel body on first reveal and keep it mounted so collapsing preserves drafts and async state. */
export default function SettingsSection({
  group,
  title,
  icon,
  summary,
  open,
  pane = false,
  active = false,
  clustered = false,
  directAction = false,
  eagerMount = false,
  onToggle,
  children,
}: {
  group: string;
  title: MessageKey;
  icon?: ReactNode;
  summary?: ReactNode;
  open: boolean;
  pane?: boolean;
  active?: boolean;
  clustered?: boolean;
  directAction?: boolean;
  eagerMount?: boolean;
  onToggle: () => void;
  children: ReactNode | (() => ReactNode);
}) {
  const panelId = `settings-panel-${group}`;
  const fieldsRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(eagerMount);
  const revealed = eagerMount || (!directAction && (pane ? active : open));
  if (revealed) mountedRef.current = true;
  const shouldMount = mountedRef.current;

  useLayoutEffect(() => {
    const fields = fieldsRef.current;
    if (!fields) return;
    const kids = fields.children;
    for (let i = 0; i < kids.length; i += 1) {
      const el = kids[i] as HTMLElement;
      const next = kids[i + 1] as HTMLElement | undefined;
      if (next && next.classList.contains("ios-settings-subhead")) {
        el.setAttribute("data-before-subhead", "true");
      } else if (el.hasAttribute("data-before-subhead")) {
        el.removeAttribute("data-before-subhead");
      }
    }
  });

  if (pane) {
    const headingId = `settings-pane-title-${group}`;
    return (
      <section
        id={`settings-${group}`}
        data-settings-group={group}
        data-open={active ? "true" : "false"}
        aria-label={tr("settings.settings", tr(title))}
        hidden={!active}
        className="ios-settings-section"
      >
        <Surface className="ios-setting-group ios-settings-frame" data-open={active}>
          <header className="ios-settings-pane-header">
            {icon && <span className="ios-setting-icon" aria-hidden="true">{icon}</span>}
            <div className="min-w-0 flex-1">
              <h2 id={headingId} className="ios-settings-pane-title">{tr(title)}</h2>
              {summary && <p className="ios-settings-pane-summary">{summary}</p>}
            </div>
          </header>
          <div id={panelId} className="ios-settings-panel">
            {shouldMount && (
              <div ref={fieldsRef} className="ios-settings-fields">
                {typeof children === "function" ? children() : children}
              </div>
            )}
          </div>
        </Surface>
      </section>
    );
  }

  const triggerId = `settings-title-${group}`;
  const titleId = `settings-heading-${group}`;
  const summaryId = `settings-summary-${group}`;
  const sectionClassName = clustered ? "ios-settings-section is-clustered" : "ios-settings-section";

  if (directAction) {
    return (
      <section
        id={`settings-${group}`}
        data-settings-group={group}
        aria-label={tr("settings.settings", tr(title))}
        className={sectionClassName}
      >
        <Surface
          className="ios-setting-group ios-settings-frame"
          data-open={false}
          data-clustered={clustered || undefined}
          data-direct-action="true"
        >
          <h2>
            <Button
              id={triggerId}
              aria-labelledby={titleId}
              aria-describedby={summary ? summaryId : undefined}
              data-direct-action="true"
              onClick={onToggle}
              className="ios-settings-trigger"
            >
              {icon && <span className="ios-setting-icon" aria-hidden="true">{icon}</span>}
              <span className="ios-settings-heading">
                <span id={titleId} className="ios-settings-title">{tr(title)}</span>
                {summary && <span id={summaryId} className="ios-settings-summary">{summary}</span>}
              </span>
              <IChevR size={18} aria-hidden="true" className="ios-settings-chevron" />
            </Button>
          </h2>
        </Surface>
      </section>
    );
  }

  return (
    <section
      id={`settings-${group}`}
      data-settings-group={group}
      data-open={open ? "true" : "false"}
      aria-label={tr("settings.settings", tr(title))}
      className={sectionClassName}
    >
      <Surface
        className="ios-setting-group ios-settings-frame"
        data-open={open}
        data-clustered={clustered || undefined}
      >
        <h2>
          <Button
            id={triggerId}
            aria-labelledby={titleId}
            aria-describedby={summary && !open ? summaryId : undefined}
            aria-expanded={open}
            aria-controls={panelId}
            onClick={onToggle}
            className="ios-settings-trigger"
          >
            {icon && <span className="ios-setting-icon" aria-hidden="true">{icon}</span>}
            <span className="ios-settings-heading">
              <span id={titleId} className="ios-settings-title">{tr(title)}</span>
              {summary && !open && <span id={summaryId} className="ios-settings-summary">{summary}</span>}
            </span>
            <IChevR size={18} aria-hidden="true" className="ios-settings-chevron" />
          </Button>
        </h2>
        <div id={panelId} hidden={!open} className="ios-settings-panel">
          {shouldMount && (
            <div ref={fieldsRef} className="ios-settings-fields">
              {typeof children === "function" ? children() : children}
            </div>
          )}
        </div>
      </Surface>
    </section>
  );
}
