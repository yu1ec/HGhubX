import { useSyncExternalStore } from "react";

export type MobileSearchDockState = {
  query: string;
  submitted: string;
  placeholder: string;
};

export type MobileSearchDockActions = {
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  onClear: () => void;
};

const EMPTY_STATE: MobileSearchDockState = {
  query: "",
  submitted: "",
  placeholder: "",
};

let hosted = false;
let state: MobileSearchDockState = EMPTY_STATE;
let actions: MobileSearchDockActions | null = null;
let inputEl: HTMLInputElement | null = null;

const hostedListeners = new Set<() => void>();
const stateListeners = new Set<() => void>();

function emitHosted() {
  for (const listener of hostedListeners) listener();
}

function emitState() {
  for (const listener of stateListeners) listener();
}

function subscribeHosted(listener: () => void) {
  hostedListeners.add(listener);
  return () => { hostedListeners.delete(listener); };
}

function subscribeState(listener: () => void) {
  stateListeners.add(listener);
  return () => { stateListeners.delete(listener); };
}

const getHosted = () => hosted;
const getState = () => state;

export function setMobileSearchDockHosted(next: boolean) {
  if (hosted === next) return;
  hosted = next;
  if (!next) {
    inputEl = null;
  }
  emitHosted();
}

export function useMobileSearchDockHosted(): boolean {
  return useSyncExternalStore(subscribeHosted, getHosted, getHosted);
}

export function useMobileSearchDockState(): MobileSearchDockState {
  return useSyncExternalStore(subscribeState, getState, getState);
}

export function syncMobileSearchDock(
  nextState: MobileSearchDockState,
  nextActions: MobileSearchDockActions,
) {
  actions = nextActions;
  if (
    state.query === nextState.query
    && state.submitted === nextState.submitted
    && state.placeholder === nextState.placeholder
  ) {
    return;
  }
  state = nextState;
  emitState();
}

export function clearMobileSearchDockRegistration(ownerActions: MobileSearchDockActions) {
  if (actions !== ownerActions) return;
  actions = null;
  if (state !== EMPTY_STATE) {
    state = EMPTY_STATE;
    emitState();
  }
}

export function registerMobileSearchDockInput(el: HTMLInputElement | null) {
  inputEl = el;
}

export function focusMobileSearchDockInput() {
  if (!inputEl) return;
  try {
    inputEl.focus({ preventScroll: true });
  } catch {
    inputEl.focus();
  }
}

export function blurMobileSearchDockInput() {
  inputEl?.blur();
}

export function changeMobileSearchDock(value: string) {
  actions?.onChange(value);
}

export function submitMobileSearchDock(value: string) {
  actions?.onSubmit(value);
}

export function clearMobileSearchDock() {
  actions?.onClear();
}
