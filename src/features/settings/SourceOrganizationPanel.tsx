import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { isMobile } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import { IChevronDown, IChevronUp, IGripVertical, IPlus, ISort } from "../../shared/ui/icons";
import { Button, Input, SegmentedControl, Surface, TextArea } from "../../shared/ui/ios/controls";
import { SourceGroupPicker, EMPTY_GROUP_SELECTION, applyGroupSelection, type GroupSelection, type GroupMode } from "./SourceGroupPicker";
import {
  deleteSourceGroup, groupIdsOf, moveSourceGroup, normalizeSourceAlias, organizationEntry,
  reorderSourceGroups, saveSourceGroup,
  SOURCE_ALIAS_LIMIT, SOURCE_GROUP_NAME_LIMIT, SOURCE_NOTE_LIMIT,
  updateOrganizationEntry, type SourceOrganization, type SourceOrganizationUpdate,
} from "./sourceOrganization";

type Commit = (update: SourceOrganizationUpdate) => string;
const FIELD = isMobile
  ? "w-full min-h-11 min-w-0 rounded-(--r-sm) bg-s3 px-3 text-[14px] text-on"
  : "w-full min-w-0 rounded-(--r-sm) bg-s3 px-3 text-[14px] text-on";
const BUTTON = isMobile ? "min-h-11 text-[13px] font-medium" : "min-h-[38px] text-[13px] font-medium";

export function SourceOrganizationFields({ sourceId, sourceName, organization, commit, onDone }: {
  sourceId: string; sourceName: string; organization: SourceOrganization; commit: Commit; onDone: () => void;
}) {
  const aliasId = useId(), noteId = useId();
  const [initial] = useState(() => organizationEntry(organization, sourceId));
  const [alias, setAlias] = useState(initial.alias);
  const [note, setNote] = useState(initial.note);
  const [groups, setGroups] = useState<GroupSelection>(() => ({ ids: groupIdsOf(initial), name: "" }));
  const [error, setError] = useState("");
  const normalizedAlias = normalizeSourceAlias(alias);
  return (
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault();
      const aliasChanged = normalizedAlias !== initial.alias;
      const updates = {
        ...(aliasChanged ? { alias: normalizedAlias } : {}),
        ...(note !== initial.note ? { note } : {}),
      };
      // Apply only the user's edits to the latest state, not the stale panel snapshot.
      const original = new Set(groupIdsOf(initial));
      const selected = new Set(groups.ids);
      const removed = [...original].filter(id => !selected.has(id));
      const added = groups.ids.filter(id => !original.has(id));
      const changed = !!groups.name.trim() || removed.length > 0 || added.length > 0;
      const result = aliasChanged || note !== initial.note || changed
        ? commit(state => {
          const next = updateOrganizationEntry(state, sourceId, updates);
          if (!changed) return next;
          const current = new Set(groupIdsOf(organizationEntry(next, sourceId)));
          const drop = { ids: removed.filter(id => current.has(id)), name: "" };
          const kept = applyGroupSelection(next, [sourceId], drop, "remove");
          return applyGroupSelection(kept, [sourceId], { ...groups, ids: added }, "add");
        }) : "";
      if (result) setError(result);
      else onDone();
    }}>
      <label htmlFor={aliasId} className="block space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[14px] font-medium text-on">{tr("settings.sourceAlias")}</span>
          {alias.trim() && (
            <button
              type="button"
              onClick={() => setAlias("")}
              className="text-[12px] font-medium text-primary hover:underline"
            >
              {tr("settings.sourceAliasClear")}
            </button>
          )}
        </div>
        <Input
          id={aliasId}
          value={alias}
          maxLength={SOURCE_ALIAS_LIMIT}
          placeholder={sourceName}
          className={FIELD}
          onChange={event => setAlias(event.target.value)}
        />
        <p className="text-[12px] text-mut">{tr("settings.sourceAliasHint")}</p>
      </label>
      <label htmlFor={noteId} className="block space-y-1.5">
        <span className="text-[14px] font-medium text-on">{tr("settings.personalNote")}</span>
        <TextArea id={noteId} value={note} maxLength={SOURCE_NOTE_LIMIT} rows={3}
          className={`${FIELD} py-2`} onChange={event => setNote(event.target.value)} />
      </label>
      <SourceGroupPicker inline value={groups} onChange={setGroups} />
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      <div className="flex justify-end gap-3">
        <Button type="button" variant="secondary" className={BUTTON} onClick={onDone}>{tr("common.cancel")}</Button>
        <Button type="submit" variant="primary" className={`${BUTTON} px-5`}>{tr("common.save")}</Button>
      </div>
    </form>
  );
}

const DRAG_ACTIVATION_PX = 4;
const AUTO_SCROLL_EDGE_PX = 48;
const AUTO_SCROLL_MAX_STEP_PX = 10;

type RowMetric = { id: string; top: number; bottom: number; height: number; midY: number };
type DragSession = {
  id: string;
  pointerId: number;
  startY: number;
  lastClientY: number;
  startIndex: number;
  currentIndex: number;
  active: boolean;
  stepY: number;
  minOffsetY: number;
  maxOffsetY: number;
  metrics: RowMetric[];
  orderedIds: string[];
  scroller: HTMLElement | null;
  startScrollTop: number;
  handleEl: HTMLButtonElement;
};
type DragVisual = {
  id: string;
  startIndex: number;
  currentIndex: number;
  offsetY: number;
  stepY: number;
};

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    const style = window.getComputedStyle(cur);
    if ((style.overflowY === "auto" || style.overflowY === "scroll") && cur.scrollHeight > cur.clientHeight + 1) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

export function SourceGroupsPanel({ organization, commit }: { organization: SourceOrganization; commit: Commit }) {
  const nameId = useId();
  const [edit, setEdit] = useState<{ id: string | null; name: string } | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [sorting, setSorting] = useState(false);
  const [error, setError] = useState("");
  const [dragVisual, setDragVisual] = useState<DragVisual | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const handleRefs = useRef(new Map<string, HTMLButtonElement>());
  const upBtnRefs = useRef(new Map<string, HTMLButtonElement>());
  const downBtnRefs = useRef(new Map<string, HTMLButtonElement>());
  const dragRef = useRef<DragSession | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const deleting = organization.groups.find(group => group.id === deleteId);
  const canReorder = organization.groups.length > 1;
  const isSorting = sorting && canReorder;
  const groupSignature = organization.groups.map(group => group.id).join("\0");

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  }, []);

  const clearDrag = useCallback(() => {
    stopAutoScroll();
    const session = dragRef.current;
    dragRef.current = null;
    if (session) {
      try {
        if (session.handleEl.hasPointerCapture(session.pointerId)) {
          session.handleEl.releasePointerCapture(session.pointerId);
        }
      } catch { /* ignore unsupported pointer capture */ }
    }
    setDragVisual(null);
  }, [stopAutoScroll]);

  useEffect(() => {
    clearDrag();
  }, [groupSignature, edit, deleteId, isSorting, clearDrag]);

  useEffect(() => {
    if (!canReorder) setSorting(false);
  }, [canReorder]);

  useEffect(() => () => {
    stopAutoScroll();
    dragRef.current = null;
  }, [stopAutoScroll]);

  useEffect(() => {
    if (!dragVisual) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      clearDrag();
    };
    const onBlur = () => { clearDrag(); };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [dragVisual, clearDrag]);

  const syncDragPosition = useCallback((session: DragSession, clientY: number) => {
    session.lastClientY = clientY;
    const scrollDelta = (session.scroller?.scrollTop ?? 0) - session.startScrollTop;
    const rawDelta = (clientY - session.startY) + scrollDelta;
    if (!session.active) {
      if (Math.abs(rawDelta) < DRAG_ACTIVATION_PX) return;
      session.active = true;
      triggerHaptic("tick");
    }
    const clampedOffsetY = Math.max(session.minOffsetY, Math.min(session.maxOffsetY, rawDelta));
    const draggedMetric = session.metrics[session.startIndex];
    let nextIndex = session.startIndex;
    if (clampedOffsetY < 0) {
      const draggedTop = draggedMetric.top + clampedOffsetY;
      for (let i = session.startIndex - 1; i >= 0; i -= 1) {
        if (draggedTop < session.metrics[i].midY) nextIndex = i;
        else break;
      }
    } else if (clampedOffsetY > 0) {
      const draggedBottom = draggedMetric.bottom + clampedOffsetY;
      for (let i = session.startIndex + 1; i < session.metrics.length; i += 1) {
        if (draggedBottom > session.metrics[i].midY) nextIndex = i;
        else break;
      }
    }
    if (nextIndex !== session.currentIndex) {
      session.currentIndex = nextIndex;
      triggerHaptic("tick");
    }
    setDragVisual({
      id: session.id,
      startIndex: session.startIndex,
      currentIndex: session.currentIndex,
      offsetY: clampedOffsetY,
      stepY: session.stepY,
    });
  }, []);

  const scheduleAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) return;
    const step = () => {
      autoScrollRafRef.current = null;
      const session = dragRef.current;
      if (!session || !session.active || !session.scroller) return;
      const rect = session.scroller.getBoundingClientRect();
      let delta = 0;
      if (session.lastClientY < rect.top + AUTO_SCROLL_EDGE_PX) {
        const ratio = Math.min(1, (rect.top + AUTO_SCROLL_EDGE_PX - session.lastClientY) / AUTO_SCROLL_EDGE_PX);
        delta = -Math.ceil(ratio * AUTO_SCROLL_MAX_STEP_PX);
      } else if (session.lastClientY > rect.bottom - AUTO_SCROLL_EDGE_PX) {
        const ratio = Math.min(1, (session.lastClientY - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX);
        delta = Math.ceil(ratio * AUTO_SCROLL_MAX_STEP_PX);
      }
      if (delta === 0) return;
      const prevTop = session.scroller.scrollTop;
      session.scroller.scrollTop += delta;
      if (session.scroller.scrollTop !== prevTop) {
        syncDragPosition(session, session.lastClientY);
        autoScrollRafRef.current = window.requestAnimationFrame(step);
      }
    };
    autoScrollRafRef.current = window.requestAnimationFrame(step);
  }, [syncDragPosition]);

  const handleMove = (id: string, index: number, delta: -1 | 1, focusTarget: "handle" | "button" | "none") => {
    const nextIndex = index + delta;
    const lastIndex = organization.groups.length - 1;
    if (nextIndex < 0 || nextIndex > lastIndex) return;
    clearDrag();
    const result = commit(state => moveSourceGroup(state, id, delta));
    setError(result);
    if (result) return;
    window.requestAnimationFrame(() => {
      rowRefs.current.get(id)?.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (focusTarget === "handle") {
        handleRefs.current.get(id)?.focus({ preventScroll: true });
      } else if (focusTarget === "button") {
        const hitBoundary = (delta === -1 && nextIndex === 0) || (delta === 1 && nextIndex === lastIndex);
        const preferred = hitBoundary
          ? (delta === -1 ? downBtnRefs.current.get(id) : upBtnRefs.current.get(id))
          : (delta === -1 ? upBtnRefs.current.get(id) : downBtnRefs.current.get(id));
        (preferred ?? handleRefs.current.get(id))?.focus({ preventScroll: true });
      }
    });
  };

  const handleHandleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string, index: number) => {
    if (!isSorting) return;
    let delta: -1 | 1 | 0 = 0;
    if (event.key === "ArrowUp" && index > 0) delta = -1;
    else if (event.key === "ArrowDown" && index < organization.groups.length - 1) delta = 1;
    if (!delta) return;
    event.preventDefault();
    triggerHaptic("tick");
    handleMove(id, index, delta, "handle");
  };

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>, id: string, index: number) => {
    if (!isSorting || !event.isPrimary) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const metrics: RowMetric[] = [];
    for (const group of organization.groups) {
      const el = rowRefs.current.get(group.id);
      if (!el) return;
      const rect = el.getBoundingClientRect();
      metrics.push({
        id: group.id,
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        midY: rect.top + rect.height / 2,
      });
    }
    if (metrics.length < 2 || index < 0 || index >= metrics.length) return;
    const gap = Math.max(0, metrics[1].top - metrics[0].bottom);
    const dragged = metrics[index];
    const first = metrics[0];
    const last = metrics[metrics.length - 1];
    const scroller = findScrollContainer(rowRefs.current.get(id) ?? null);
    const handleEl = event.currentTarget;
    try {
      handleEl.setPointerCapture(event.pointerId);
    } catch { /* ignore unsupported pointer capture */ }
    setError("");
    dragRef.current = {
      id,
      pointerId: event.pointerId,
      startY: event.clientY,
      lastClientY: event.clientY,
      startIndex: index,
      currentIndex: index,
      active: false,
      stepY: dragged.height + gap,
      minOffsetY: first.top - dragged.top - 8,
      maxOffsetY: last.bottom - dragged.bottom + 8,
      metrics,
      orderedIds: organization.groups.map(group => group.id),
      scroller,
      startScrollTop: scroller?.scrollTop ?? 0,
      handleEl,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    syncDragPosition(session, event.clientY);
    if (session.active && session.scroller) {
      scheduleAutoScroll();
    }
  };

  const handlePointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    const shouldCommit = session.active && session.currentIndex !== session.startIndex;
    const nextIds = shouldCommit ? [...session.orderedIds] : null;
    if (nextIds) {
      const [moved] = nextIds.splice(session.startIndex, 1);
      nextIds.splice(session.currentIndex, 0, moved);
    }
    clearDrag();
    if (nextIds) {
      const result = commit(state => reorderSourceGroups(state, nextIds));
      setError(result);
    }
  };

  const handlePointerCancel = (event: PointerEvent<HTMLButtonElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    clearDrag();
  };

  return (
    <div className="space-y-3">
      {edit ? (
        <form className="space-y-2" onSubmit={event => {
          event.preventDefault();
          const result = commit(state => saveSourceGroup(state, edit.id, edit.name));
          setError(result);
          if (!result) setEdit(null);
        }}>
          <label className="block space-y-1.5" htmlFor={nameId}>
            <span className="text-[14px] font-medium text-on">{tr("settings.groupName")}</span>
            <Input id={nameId} value={edit.name} autoFocus maxLength={SOURCE_GROUP_NAME_LIMIT}
              className={FIELD} onChange={event => { setEdit({ ...edit, name: event.target.value }); setError(""); }} />
          </label>
          <div className="flex justify-end gap-3">
            <Button type="button" variant="secondary" className={BUTTON} onClick={() => { setEdit(null); setError(""); }}>{tr("common.cancel")}</Button>
            <Button type="submit" variant="primary" className={`${BUTTON} px-5`} disabled={!edit.name.trim()}>{tr("common.save")}</Button>
          </div>
        </form>
      ) : deleting ? (
        <Surface className="rounded-(--r-md) bg-s2 p-3 space-y-2">
          <p className="text-[14px] text-on break-words">{tr("settings.deleteGroupItsVideoSourcesWill", deleting.name)}</p>
          <div className="flex justify-end gap-3">
            <Button variant="secondary" className={BUTTON} autoFocus onClick={() => { setDeleteId(null); setError(""); }}>{tr("common.cancel")}</Button>
            <Button variant="danger" className={`${BUTTON} px-5`} onClick={() => {
              const result = commit(state => deleteSourceGroup(state, deleting.id));
              setError(result);
              if (!result) setDeleteId(null);
            }}>{tr("common.delete")}</Button>
          </div>
        </Surface>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <Button
              variant="secondary"
              className={BUTTON}
              onClick={() => { setSorting(false); setEdit({ id: null, name: "" }); setError(""); }}
            >
              <IPlus size={15} />
              <span>{tr("settings.newGroup")}</span>
            </Button>
            {canReorder && (
              <Button
                variant={isSorting ? "primary" : "secondary"}
                className={isSorting ? `${BUTTON} px-5` : BUTTON}
                aria-pressed={isSorting}
                onClick={() => { setSorting(prev => !prev); setError(""); }}
              >
                {!isSorting && <ISort size={15} />}
                <span>{isSorting ? tr("common.done") : tr("shared.sort")}</span>
              </Button>
            )}
          </div>
          <div
            className="space-y-2.5"
            data-group-reordering={dragVisual ? "true" : undefined}
            data-overlay-popup={dragVisual ? "true" : undefined}
          >
            {organization.groups.map((group, index) => {
              const isDragging = dragVisual?.id === group.id;
              let shiftY = 0;
              if (dragVisual && !isDragging) {
                if (dragVisual.startIndex < dragVisual.currentIndex && index > dragVisual.startIndex && index <= dragVisual.currentIndex) {
                  shiftY = -dragVisual.stepY;
                } else if (dragVisual.startIndex > dragVisual.currentIndex && index >= dragVisual.currentIndex && index < dragVisual.startIndex) {
                  shiftY = dragVisual.stepY;
                }
              }
              const rowStyle: CSSProperties | undefined = isDragging
                ? { transform: `translate3d(0, ${dragVisual.offsetY}px, 0) scale(var(--drag-scale, 1.015))` }
                : dragVisual
                  ? { transform: `translate3d(0, ${shiftY}px, 0)` }
                  : undefined;
              return (
                <Surface
                  key={group.id}
                  ref={el => {
                    if (el) rowRefs.current.set(group.id, el);
                    else rowRefs.current.delete(group.id);
                  }}
                  style={rowStyle}
                  data-sort-mode={isSorting ? "true" : undefined}
                  data-dragging={isDragging ? "true" : undefined}
                  data-drag-sibling={dragVisual && !isDragging ? "true" : undefined}
                  className="source-group-row"
                >
                  {isSorting && (
                    <Button
                      ref={el => {
                        if (el) handleRefs.current.set(group.id, el);
                        else handleRefs.current.delete(group.id);
                      }}
                      type="button"
                      variant="ghost"
                      className="source-group-handle"
                      data-no-edge-back=""
                      data-tab-swipe-ignore="true"
                      data-no-haptic=""
                      aria-label={tr("settings.dragGroupHandle", group.name)}
                      title={tr("settings.dragGroupHandle", group.name)}
                      onKeyDown={event => handleHandleKeyDown(event, group.id, index)}
                      onPointerDown={event => handlePointerDown(event, group.id, index)}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerUp}
                      onPointerCancel={handlePointerCancel}
                      onLostPointerCapture={handlePointerCancel}
                    >
                      <IGripVertical size={16} />
                    </Button>
                  )}
                  <span className="source-group-name">{group.name}</span>
                  <div className="source-group-actions">
                    {isSorting ? (
                      <>
                        <Button
                          ref={el => {
                            if (el) upBtnRefs.current.set(group.id, el);
                            else upBtnRefs.current.delete(group.id);
                          }}
                          type="button"
                          variant="secondary"
                          className="source-group-order-btn"
                          aria-label={tr("settings.moveGroupUp", group.name)}
                          title={tr("settings.moveGroupUp", group.name)}
                          disabled={index === 0 || Boolean(dragVisual)}
                          onClick={event => handleMove(group.id, index, -1, document.activeElement === event.currentTarget ? "button" : "none")}
                        >
                          <IChevronUp size={15} />
                        </Button>
                        <Button
                          ref={el => {
                            if (el) downBtnRefs.current.set(group.id, el);
                            else downBtnRefs.current.delete(group.id);
                          }}
                          type="button"
                          variant="secondary"
                          className="source-group-order-btn"
                          aria-label={tr("settings.moveGroupDown", group.name)}
                          title={tr("settings.moveGroupDown", group.name)}
                          disabled={index === organization.groups.length - 1 || Boolean(dragVisual)}
                          onClick={event => handleMove(group.id, index, 1, document.activeElement === event.currentTarget ? "button" : "none")}
                        >
                          <IChevronDown size={15} />
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          variant="secondary"
                          className="source-group-action-btn"
                          aria-label={tr("settings.renameGroup", group.name)}
                          onClick={() => { setEdit(group); setError(""); }}
                        >
                          {tr("settings.rename")}
                        </Button>
                        <Button
                          variant="secondary"
                          className="source-group-action-btn"
                          aria-label={tr("settings.deleteGroup", group.name)}
                          onClick={() => { setDeleteId(group.id); setError(""); }}
                        >
                          {tr("common.delete")}
                        </Button>
                      </>
                    )}
                  </div>
                </Surface>
              );
            })}
          </div>
        </>
      )}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
    </div>
  );
}

export function BatchGroupsPanel({ ids, hidden, commit, onCancel, onDone }: {
  ids: string[]; hidden: number; commit: Commit; onCancel: () => void; onDone: () => void;
}) {
  const [mode, setMode] = useState<GroupMode>("add");
  const [selection, setSelection] = useState(EMPTY_GROUP_SELECTION);
  const [error, setError] = useState("");
  const modes = [
    ["add", tr("source.groupsAdd")], ["remove", tr("source.groupsRemove")], ["replace", tr("source.groupsReplace")],
  ] as const;
  const empty = !selection.ids.length && !selection.name.trim();
  const clearing = mode === "replace" && empty;
  return <div className="space-y-3">
    <SegmentedControl activeIndex={modes.findIndex(([key]) => key === mode)} aria-label={tr("settings.group")}>
      {modes.map(([key, label]) => <Button key={key} aria-pressed={mode === key} className="min-h-11" onClick={() => {
        setMode(key);
        setError("");
        if (key === "remove") setSelection(prev => ({ ...prev, name: "" }));
      }}>{label}</Button>)}
    </SegmentedControl>
    {hidden > 0 && <p className="text-sm text-mut">{tr("source.ofThemAreHiddenByThe", hidden)}</p>}
    <SourceGroupPicker inline value={selection} onChange={setSelection} allowCreate={mode !== "remove"} />
    {mode === "replace" && <p className="text-[13px] text-danger">{clearing ? tr("source.groupsClearWarning") : tr("source.groupsReplaceWarning")}</p>}
    {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
    <div className="flex justify-end gap-2">
      <Button variant="secondary" className={BUTTON} onClick={onCancel}>{tr("common.cancel")}</Button>
      <Button variant={clearing ? "danger" : "primary"} className={BUTTON} disabled={!ids.length || (empty && !clearing)}
        onClick={() => {
          const result = commit(state => applyGroupSelection(state, ids, selection, mode));
          if (result) setError(result);
          else onDone();
        }}>{clearing ? tr("source.groupsClear", ids.length) : tr("source.groupsSave", ids.length)}</Button>
    </div>
  </div>;
}
